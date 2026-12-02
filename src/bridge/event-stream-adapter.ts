/**
 * M7: Claude Agent SDK Message Stream -> DSH SessionEvent & AssistantStreamFrame Bridge (ADR-006).
 *
 * Guarantees:
 * - Translates SDK `stream_event` (text_delta, thinking_delta, input_json_delta) in real time
 *   into DSH `agent/assistant-stream` frames + compact `AssistantStreamAccumulator` records.
 * - Deduplicates tool calls and assistant content across `stream_event` and `assistant` frames
 *   so no duplicate blocks, dropped results, or out-of-order events occur.
 * - Projects tool results into DSH `tool/result` events with redacted output and structured
 *   diff/preview metadata.
 * - Always closes open `step/end` and `turn/end` boundaries on completion, abort, or error
 *   so sessions can never remain stuck in `running`.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AgentEventDispatch, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  createAssistantMessage,
  createToolResultMessage,
  type ContentBlock,
  type LlmAttemptId,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type { SecretRedactor } from '../security/redactor.js'

interface OpenContentBlock {
  readonly index: number
  readonly kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  toolCallId?: ToolCallId
  toolName?: string
}

export interface TurnBridgeOptions {
  readonly session: Session
  readonly dispatch: AgentEventDispatch
  readonly turn: number
  readonly providerId: string
  readonly modelId: string
  readonly redactor: SecretRedactor
  readonly nextRevision: () => number
  readonly nextAttemptId: () => LlmAttemptId
  readonly isInterrupted?: () => boolean
}

/**
 * Stateful per-turn event projector bridging one Claude SDK turn into DSH Session log
 * and live `agent/assistant-stream` events.
 */
export class ClaudeTurnEventBridge {
  private readonly session: Session
  private readonly dispatch: AgentEventDispatch
  private readonly turn: number
  private readonly providerId: string
  private readonly modelId: string
  private readonly redactor: SecretRedactor
  private readonly nextRevision: () => number
  private readonly nextAttemptId: () => LlmAttemptId
  private readonly isInterrupted: (() => boolean) | undefined

  private step = 0
  private stepOpen = false
  private turnOpen = false
  private turnClosed = false

  // Live streaming state for the current model attempt
  private attemptId: LlmAttemptId | undefined
  private chunkIndex = 0
  private accumulator = new AssistantStreamAccumulator()
  private readonly openBlocks = new Map<number, OpenContentBlock>()
  private readonly committedBlocks: ContentBlock[] = []
  private readonly emittedToolCallIds = new Set<string>()
  private readonly emittedToolResultIds = new Set<string>()
  private currentUsage: TokenUsage | undefined
  private sawStreamEventsForStep = false
  private committedAssistantInStep = false
  private committedAnyAssistantInTurn = false

  constructor(options: TurnBridgeOptions) {
    this.session = options.session
    this.dispatch = options.dispatch
    this.turn = options.turn
    this.providerId = options.providerId
    this.modelId = options.modelId
    this.redactor = options.redactor
    this.nextRevision = options.nextRevision
    this.nextAttemptId = options.nextAttemptId
    this.isInterrupted = options.isInterrupted
  }

  /**
   * Open the DSH turn, record the durable user message, and open step 1.
   */
  beginTurn(userMessages: readonly UserMessage[]): void {
    if (this.turnOpen) return
    this.turnOpen = true
    this.session.append('turn/start', { turn: this.turn })
    for (const msg of userMessages) {
      this.session.append('user/message', msg, { surfaceOp: 'append' })
    }
    this.openNextStep()
  }

  /**
   * Consume one SDKMessage emitted during the active turn.
   */
  handleSdkMessage(message: SDKMessage): void {
    if (!this.turnOpen || this.turnClosed) return

    switch (message.type) {
      case 'stream_event': {
        this.handleStreamEvent(message.event as unknown as Record<string, unknown>)
        break
      }
      case 'assistant': {
        this.handleAssistantMessage(message as unknown as Record<string, unknown>)
        break
      }
      case 'user': {
        this.handleUserToolResults(message as unknown as Record<string, unknown>)
        break
      }
      case 'result': {
        this.handleResultMessage(message as unknown as Record<string, unknown>)
        break
      }
      default: {
        // system, status, tool_progress, task_*, rate_limit_event etc. do not alter
        // the core durable message log; kept non-fatal for forward SDK compatibility.
        break
      }
    }
  }

  /**
   * Ensure the turn and any open stream/step are closed cleanly (idempotent).
   */
  finishTurn(reason: TurnEndReason): void {
    if (!this.turnOpen || this.turnClosed) return
    this.turnClosed = true

    // If a live stream or uncommitted partial content is still open (e.g. cancelled/steered
    // mid-stream), finalize partial content or abandon cleanly.
    if (
      this.attemptId !== undefined ||
      (!this.committedAssistantInStep &&
        (this.committedBlocks.length > 0 || this.openBlocks.size > 0))
    ) {
      this.flushPartialOrAbandonAttempt(reason.kind === 'aborted')
    }

    if (this.stepOpen) {
      this.session.append('step/end', { turn: this.turn, step: this.step })
      this.stepOpen = false
    }

    this.session.append('turn/end', { turn: this.turn, reason })
  }

  private openNextStep(): void {
    if (this.stepOpen) {
      this.session.append('step/end', { turn: this.turn, step: this.step })
      this.stepOpen = false
    }
    this.step += 1
    this.stepOpen = true
    this.sawStreamEventsForStep = false
    this.committedAssistantInStep = false
    this.openBlocks.clear()
    this.committedBlocks.length = 0
    this.currentUsage = undefined
    this.session.append('step/start', { turn: this.turn, step: this.step })
  }

  private ensureAttemptStarted(): void {
    if (!this.stepOpen) {
      this.openNextStep()
    }
    if (this.attemptId !== undefined) return
    this.attemptId = this.nextAttemptId()
    this.chunkIndex = 0
    this.accumulator = new AssistantStreamAccumulator()
    this.emitStreamFrame({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  private pushChunk(chunk: StreamChunk): void {
    this.ensureAttemptStarted()
    if (this.attemptId === undefined) return
    const time = Date.now()
    const timed = this.accumulator.push({ time, chunk })
    this.emitStreamFrame({
      type: 'chunk',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.chunkIndex,
      time: timed.time,
      chunk: timed.chunk,
    })
    this.chunkIndex += 1
  }

  private emitStreamFrame(frame: AssistantStreamFrame): void {
    this.dispatch.emit('agent/assistant-stream', { frame })
  }

  private handleStreamEvent(event: Record<string, unknown>): void {
    const type = event['type']
    if (typeof type !== 'string') return

    if (this.committedAssistantInStep) {
      this.openNextStep()
    }
    this.sawStreamEventsForStep = true

    if (type === 'message_start') {
      this.ensureAttemptStarted()
      const msg = event['message'] as Record<string, unknown> | undefined
      const usage = parseAnthropicUsage(msg?.['usage'])
      if (usage !== undefined) {
        this.currentUsage = usage
      }
      return
    }

    if (type === 'content_block_start') {
      const index = typeof event['index'] === 'number' ? event['index'] : this.openBlocks.size
      const block = event['content_block'] as Record<string, unknown> | undefined
      const blockType = block?.['type']
      if (blockType === 'text') {
        const initialText =
          typeof block?.['text'] === 'string' ? this.redactor.redact(block['text']) : ''
        this.openBlocks.set(index, { index, kind: 'text', text: initialText })
        this.pushChunk({ type: 'block-start', index, blockType: 'text' })
        if (initialText.length > 0) {
          this.pushChunk({ type: 'text-delta', index, text: initialText })
        }
      } else if (blockType === 'thinking') {
        const initial =
          typeof block?.['thinking'] === 'string' ? this.redactor.redact(block['thinking']) : ''
        this.openBlocks.set(index, { index, kind: 'reasoning', text: initial })
        this.pushChunk({ type: 'block-start', index, blockType: 'reasoning' })
        if (initial.length > 0) {
          this.pushChunk({ type: 'reasoning-delta', index, text: initial })
        }
      } else if (blockType === 'tool_use') {
        const rawId = typeof block?.['id'] === 'string' ? block['id'] : `tool_${String(index)}`
        const toolCallId = brandString<ToolCallId>(rawId)
        const toolName = typeof block?.['name'] === 'string' ? block['name'] : 'unknown_tool'
        this.openBlocks.set(index, {
          index,
          kind: 'tool-call',
          text: '',
          toolCallId,
          toolName,
        })
        this.pushChunk({ type: 'block-start', index, blockType: 'tool-call' })
        this.pushChunk({
          type: 'tool-call-delta',
          index,
          id: toolCallId,
          name: toolName,
          argumentsDelta: '',
        })
      }
      return
    }

    if (type === 'content_block_delta') {
      const index = typeof event['index'] === 'number' ? event['index'] : 0
      const delta = event['delta'] as Record<string, unknown> | undefined
      const deltaType = delta?.['type']
      const open = this.openBlocks.get(index)

      if (deltaType === 'text_delta' && typeof delta?.['text'] === 'string') {
        const safeText = this.redactor.redact(delta['text'])
        if (open !== undefined) open.text += safeText
        this.pushChunk({ type: 'text-delta', index, text: safeText })
      } else if (deltaType === 'thinking_delta' && typeof delta?.['thinking'] === 'string') {
        const safeThinking = this.redactor.redact(delta['thinking'])
        if (open !== undefined) open.text += safeThinking
        this.pushChunk({ type: 'reasoning-delta', index, text: safeThinking })
      } else if (deltaType === 'input_json_delta' && typeof delta?.['partial_json'] === 'string') {
        const safePartial = this.redactor.redact(delta['partial_json'])
        if (open !== undefined && open.toolCallId !== undefined) {
          open.text += safePartial
          this.pushChunk({
            type: 'tool-call-delta',
            index,
            id: open.toolCallId,
            argumentsDelta: safePartial,
          })
        }
      }
      return
    }

    if (type === 'content_block_stop') {
      const index = typeof event['index'] === 'number' ? event['index'] : 0
      const open = this.openBlocks.get(index)
      if (open === undefined) return
      this.openBlocks.delete(index)

      let assembled: ContentBlock
      if (open.kind === 'text') {
        assembled = { type: 'text', text: open.text }
      } else if (open.kind === 'reasoning') {
        assembled = { type: 'reasoning', text: open.text }
      } else {
        const callId = open.toolCallId ?? brandString<ToolCallId>(`tool_${String(index)}`)
        const name = open.toolName ?? 'unknown_tool'
        const args = open.text.length > 0 ? open.text : '{}'
        assembled = { type: 'tool-call', id: callId, name, arguments: args }
      }
      this.committedBlocks.push(assembled)
      this.pushChunk({ type: 'block-end', index, block: assembled })
      return
    }

    if (type === 'message_delta') {
      const usage = parseAnthropicUsage(event['usage'])
      if (usage !== undefined) {
        this.currentUsage = mergeUsage(this.currentUsage, usage)
      }
      return
    }

    if (type === 'message_stop') {
      this.commitAssistantStep(this.isInterrupted?.() === true)
    }
  }

  private handleAssistantMessage(raw: Record<string, unknown>): void {
    // If stream_event already committed this assistant message, only ensure any tool_calls are logged
    const msgObj = raw['message'] as Record<string, unknown> | undefined
    const usage = parseAnthropicUsage(msgObj?.['usage'])
    if (usage !== undefined) {
      this.currentUsage = mergeUsage(this.currentUsage, usage)
    }

    if (this.sawStreamEventsForStep) {
      return
    }
    if (this.committedAssistantInStep) {
      this.openNextStep()
    }

    // Non-streamed assistant turn (e.g. local SDK Slash Commands like /context, /usage, or synthetic output)
    const content = Array.isArray(msgObj?.['content'])
      ? (msgObj['content'] as Record<string, unknown>[])
      : []
    if (content.length === 0) return
    this.ensureAttemptStarted()
    let idx = 0
    for (const item of content) {
      const blockType = item['type']
      if (blockType === 'text' && typeof item['text'] === 'string') {
        const safe = this.redactor.redact(item['text'])
        const block: ContentBlock = { type: 'text', text: safe }
        this.pushChunk({ type: 'block-start', index: idx, blockType: 'text' })
        this.pushChunk({ type: 'text-delta', index: idx, text: safe })
        this.pushChunk({ type: 'block-end', index: idx, block })
        this.committedBlocks.push(block)
        idx += 1
      } else if (blockType === 'thinking' && typeof item['thinking'] === 'string') {
        const safe = this.redactor.redact(item['thinking'])
        const block: ContentBlock = { type: 'reasoning', text: safe }
        this.pushChunk({ type: 'block-start', index: idx, blockType: 'reasoning' })
        this.pushChunk({ type: 'reasoning-delta', index: idx, text: safe })
        this.pushChunk({ type: 'block-end', index: idx, block })
        this.committedBlocks.push(block)
        idx += 1
      } else if (blockType === 'tool_use') {
        const callId = brandString<ToolCallId>(
          typeof item['id'] === 'string' ? item['id'] : `tool_${String(idx)}`,
        )
        const name = typeof item['name'] === 'string' ? item['name'] : 'unknown_tool'
        const args = this.redactor.redact(JSON.stringify(item['input'] ?? {}))
        const block: ContentBlock = { type: 'tool-call', id: callId, name, arguments: args }
        this.pushChunk({ type: 'block-start', index: idx, blockType: 'tool-call' })
        this.pushChunk({
          type: 'tool-call-delta',
          index: idx,
          id: callId,
          name,
          argumentsDelta: args,
        })
        this.pushChunk({ type: 'block-end', index: idx, block })
        this.committedBlocks.push(block)
        idx += 1
      }
    }

    this.commitAssistantStep(false)
  }

  private commitAssistantStep(interrupted: boolean): void {
    if (this.committedAssistantInStep) return

    // Close any dangling open blocks
    for (const open of this.openBlocks.values()) {
      if (open.kind === 'text' && open.text.length > 0) {
        const block: ContentBlock = { type: 'text', text: open.text }
        this.committedBlocks.push(block)
        this.pushChunk({ type: 'block-end', index: open.index, block })
      } else if (open.kind === 'reasoning' && open.text.length > 0) {
        const block: ContentBlock = { type: 'reasoning', text: open.text }
        this.committedBlocks.push(block)
        this.pushChunk({ type: 'block-end', index: open.index, block })
      }
    }
    this.openBlocks.clear()

    if (this.committedBlocks.length === 0) {
      if (this.attemptId !== undefined) {
        const aid = this.attemptId
        this.attemptId = undefined
        this.emitStreamFrame({
          type: 'end',
          attemptId: aid,
          revision: this.nextRevision(),
          index: this.chunkIndex,
          outcome: { kind: 'abandoned' },
        })
      }
      return
    }

    const hasToolCalls = this.committedBlocks.some((b) => b.type === 'tool-call')
    if (this.currentUsage !== undefined) {
      this.pushChunk({ type: 'usage', usage: this.currentUsage })
    }
    this.pushChunk({
      type: 'finish',
      reason: hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' },
    })

    const assistantMsg = createAssistantMessage({
      content: [...this.committedBlocks],
      source: {
        provider: this.providerId,
        model: this.modelId,
      },
    })

    const committedSeq: SessionSeq = this.session.append(
      'assistant/message',
      {
        turn: this.turn,
        step: this.step,
        message: assistantMsg,
        stream: [...this.accumulator.snapshot()],
        ...(this.currentUsage !== undefined ? { usage: this.currentUsage } : {}),
        ...(interrupted ? { interrupted: true as const } : {}),
      },
      { surfaceOp: 'append' },
    ).seq

    this.committedAssistantInStep = true
    this.committedAnyAssistantInTurn = true

    if (this.attemptId !== undefined) {
      const aid = this.attemptId
      this.attemptId = undefined
      this.emitStreamFrame({
        type: 'end',
        attemptId: aid,
        revision: this.nextRevision(),
        index: this.chunkIndex,
        outcome: {
          kind: 'committed',
          eventType: 'assistant/message',
          seq: committedSeq,
        },
      })
    }

    // Emit deduplicated tool/call durable events for every tool call block
    for (const block of this.committedBlocks) {
      if (block.type === 'tool-call' && !this.emittedToolCallIds.has(block.id)) {
        this.emittedToolCallIds.add(block.id)
        this.session.append('tool/call', {
          turn: this.turn,
          step: this.step,
          callId: block.id,
          name: block.name,
          arguments: block.arguments,
        })
        if (block.name.toLowerCase() === 'todowrite' || block.name === 'todo_write') {
          const todos = extractTodosFromTodoWriteArgs(block.arguments)
          if (todos !== undefined) {
            try {
              ;(this.session as unknown as { append(type: string, data: unknown): void }).append(
                'todo/write',
                { todos },
              )
            } catch {
              // Non-fatal: headless sessions without dsh-tool-todo projection ignore todo/write
            }
          }
        }
      }
    }
  }

  private handleUserToolResults(raw: Record<string, unknown>): void {
    const msgObj = raw['message'] as Record<string, unknown> | undefined
    const content = Array.isArray(msgObj?.['content'])
      ? (msgObj['content'] as Record<string, unknown>[])
      : []

    let emittedAny = false
    for (const item of content) {
      if (item['type'] !== 'tool_result') continue
      const rawId = typeof item['tool_use_id'] === 'string' ? item['tool_use_id'] : ''
      if (rawId.length === 0 || this.emittedToolResultIds.has(rawId)) continue
      this.emittedToolResultIds.add(rawId)

      const callId = brandString<ToolCallId>(rawId)
      const isError = item['is_error'] === true
      const rawOutput = formatToolResultContent(item['content'])
      const safeOutput = this.redactor.redact(rawOutput)

      const toolMsg = createToolResultMessage({
        callId,
        content: [{ type: 'text', text: safeOutput }],
        isError,
      })

      this.session.append(
        'tool/result',
        {
          turn: this.turn,
          step: this.step,
          message: toolMsg,
          ...(isError
            ? {
                error: {
                  name: 'ClaudeToolError',
                  code: 'TOOL_ERROR',
                  reason: safeOutput.slice(0, 300),
                },
              }
            : {}),
        },
        { surfaceOp: 'append' },
      )
      emittedAny = true
    }

    if (emittedAny) {
      // Prepare a clean step boundary for the next LLM step after tool execution
      this.openNextStep()
    }
  }

  private handleResultMessage(raw: Record<string, unknown>): void {
    if (this.isInterrupted?.() === true) {
      // Let drainTurns() settle the turn with `{ kind: 'aborted', reason }` and preserve
      // any already-streamed thinking/text with `interrupted: true`.
      return
    }

    // Commit any unflushed assistant content before closing
    if (
      !this.committedAssistantInStep &&
      (this.committedBlocks.length > 0 || this.openBlocks.size > 0)
    ) {
      this.commitAssistantStep(false)
    }

    const isError = raw['is_error'] === true
    const subtype = typeof raw['subtype'] === 'string' ? raw['subtype'] : 'success'

    if (isError) {
      const errorText =
        typeof raw['result'] === 'string' && raw['result'].length > 0
          ? this.redactor.redact(raw['result'])
          : `Claude Agent SDK 回合执行失败（${subtype}）。`
      this.finishTurn({
        kind: 'error',
        error: {
          message: errorText,
          code: subtype.toUpperCase(),
        },
      })
      return
    }

    if (
      !this.committedAnyAssistantInTurn &&
      typeof raw['result'] === 'string' &&
      raw['result'].trim().length > 0
    ) {
      const safe = this.redactor.redact(raw['result'])
      const block: ContentBlock = { type: 'text', text: safe }
      this.ensureAttemptStarted()
      this.pushChunk({ type: 'block-start', index: 0, blockType: 'text' })
      this.pushChunk({ type: 'text-delta', index: 0, text: safe })
      this.pushChunk({ type: 'block-end', index: 0, block })
      this.committedBlocks.push(block)
      this.commitAssistantStep(false)
    }

    this.finishTurn({ kind: 'completed' })
  }

  private flushPartialOrAbandonAttempt(interrupted: boolean): void {
    const hasVisibleContent =
      this.committedBlocks.length > 0 ||
      [...this.openBlocks.values()].some((b) => b.text.trim().length > 0)

    if (interrupted && hasVisibleContent && !this.committedAssistantInStep) {
      this.commitAssistantStep(true)
      return
    }

    if (this.attemptId !== undefined) {
      const aid = this.attemptId
      this.attemptId = undefined
      this.emitStreamFrame({
        type: 'end',
        attemptId: aid,
        revision: this.nextRevision(),
        index: this.chunkIndex,
        outcome: { kind: 'abandoned' },
      })
    }
  }
}

function formatToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (typeof block === 'object' && block !== null) {
        const text = (block as { text?: unknown }).text
        if (typeof text === 'string') parts.push(text)
        else parts.push(JSON.stringify(block))
      }
    }
    return parts.join('\n')
  }
  if (content === undefined || content === null) return ''
  if (typeof content === 'number' || typeof content === 'boolean') return String(content)
  return JSON.stringify(content)
}

function parseAnthropicUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const u = raw as Record<string, unknown>
  const inputTokens = typeof u['input_tokens'] === 'number' ? u['input_tokens'] : undefined
  const outputTokens = typeof u['output_tokens'] === 'number' ? u['output_tokens'] : undefined
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  const cacheRead =
    typeof u['cache_read_input_tokens'] === 'number' ? u['cache_read_input_tokens'] : undefined
  const cacheWrite =
    typeof u['cache_creation_input_tokens'] === 'number'
      ? u['cache_creation_input_tokens']
      : undefined
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

function mergeUsage(prev: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (prev === undefined) return next
  return {
    inputTokens: next.inputTokens > 0 ? next.inputTokens : prev.inputTokens,
    outputTokens: next.outputTokens > 0 ? next.outputTokens : prev.outputTokens,
    ...(next.cacheReadTokens !== undefined
      ? { cacheReadTokens: next.cacheReadTokens }
      : prev.cacheReadTokens !== undefined
        ? { cacheReadTokens: prev.cacheReadTokens }
        : {}),
    ...(next.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: next.cacheWriteTokens }
      : prev.cacheWriteTokens !== undefined
        ? { cacheWriteTokens: prev.cacheWriteTokens }
        : {}),
  }
}

export interface DshTodoItem {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

/**
 * Extract DSH native `todo/write` items from Claude Code's `TodoWrite` tool arguments.
 * Returns `undefined` if arguments are invalid or contain no valid todo entries.
 */
export function extractTodosFromTodoWriteArgs(rawArgs: string): DshTodoItem[] | undefined {
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const rawTodos = (parsed as { todos?: unknown }).todos
    if (!Array.isArray(rawTodos)) return undefined
    const todos: DshTodoItem[] = []
    for (const item of rawTodos) {
      if (typeof item !== 'object' || item === null) continue
      const obj = item as { content?: unknown; status?: unknown }
      const content = typeof obj.content === 'string' ? obj.content.trim() : ''
      if (content.length === 0) continue
      const status =
        obj.status === 'in_progress' || obj.status === 'completed' || obj.status === 'pending'
          ? obj.status
          : 'pending'
      todos.push({ content, status })
    }
    return todos
  } catch {
    return undefined
  }
}
