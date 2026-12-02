/**
 * M6: Full DSH `Agent` implementation and `ClaudeAgentDelegate` backed exclusively
 * by `@anthropic-ai/claude-agent-sdk` (ADR-001, ADR-002, ADR-006).
 *
 * Responsibilities:
 * - Implements the complete DSH `Agent` contract (`id`, `options`, `session`, `model`,
 *   `inbox`, `status`, `ctx`, `cancel`, `whenIdle`, `runMaintenance`, `send`, `followup`,
 *   `steer`, `inject`) without touching DSH `ctx.llm` or `ReactLoopAgent`.
 * - Persists an immutable creation-time configuration snapshot per Claude DSH Session:
 *   providerId, providerKind, baseUrl, real full claudeModelId, actualModelId,
 *   modelOverrides (never set for DeepSeek Official), manualMappings, enable1MContext,
 *   permissionMode, effort, thinkingMode, outputStyle, claudeSessionId.
 * - Restoring an existing session strictly replays its saved creation snapshot so later
 *   global provider edits never mutate existing sessions.
 * - Switching providers defaults to creating a new Claude Session rather than migrating
 *   an existing session across incompatible providers.
 * - Dynamically registers ALL Slash Commands returned by Claude Agent SDK (zero filtering,
 *   original command names & argument hints, natural Simplified Chinese descriptions) onto
 *   each Claude session's scoped `commands` registry and executes them natively via SDK.
 * - Exposes live visual status (`idle | running | waiting_input | interrupted`) and complete
 *   Claude Code capability discovery (Slash Commands, Skills, Subagents, MCP, Context Usage,
 *   Checkpoints/rewindFiles, Output Styles, Hooks, Plugins, CLAUDE.md, Memory, Tools).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import {
  AgentModel,
  agentEvents,
  modelSelectionProjectionDefinition,
  type Agent,
  type AgentCancelCause,
  type AgentEventDispatch,
  type AgentHandle,
  type AgentOptions,
  type AgentStatus,
  type CancelOptions,
  type CreateAgentOptions,
  type Inbox,
  type InboxState,
  type InboxTarget,
  type InboxWireState,
  type ModelSelectionProjectionState,
  type ResumeAgentOptions,
  type SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createUserMessage,
  type LlmAttemptId,
  type MessageId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import {
  SessionPreparation,
  interruptedTurnClosers,
  type Session,
  type SessionEvent,
  type SessionId,
  type TurnEndReason,
} from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { z } from 'zod'
import { ClaudeTurnEventBridge } from '../bridge/event-stream-adapter.js'
import { createClaudeCanUseToolBridge } from '../bridge/interaction-bridge.js'
import { resolveSessionMcpServers, type AllowedMcpServerDefinition } from '../bridge/mcp-bridge.js'
import type { DshCompatibilityAdapter } from '../compat/dsh-adapter.js'
import type { CredentialManager } from '../credentials/credential-manager.js'
import type { ClaudeAgentDelegate } from '../factory/composite-factory.js'
import {
  DEEPSEEK_PROVIDER_ID,
  OPENCODE_GO_PROVIDER_ID,
  resolveBindingModelDisplayNames,
  type ProviderManager,
} from '../providers/catalog.js'
import {
  DEFAULT_CLAUDE_MODEL_ID,
  assertValidFullClaudeModelId,
  buildModelOverridesMap,
  normalizeSdkAgents,
  resolveSubagentRouting,
  type ClaudeModelCatalogService,
} from '../providers/claude-models.js'
import type { RuntimeManager } from '../runtime/runtime-manager.js'
import {
  DEFAULT_ENABLED_SLASH_COMMANDS,
  FIXED_DSH_CORE_COMMANDS,
  normalizeSdkSlashCommands,
} from '../sdk/command-catalog.js'
import {
  validateProviderEffort,
  type ClaudeRuntimePool,
  type ClaudeRuntimeSession,
  type SdkTaskLifecycleEvent,
  type TurnContentPart,
} from '../sdk/runtime-session.js'
import type { SecretRedactor } from '../security/redactor.js'
import type { SsrfValidationOptions } from '../security/ssrf-validator.js'
import {
  CLAUDE_PRESET_ID,
  CLAUDE_SDK_PINNED_VERSION,
  type ActiveSubagentTaskInfo,
  type AgentTeamsStatusSummary,
  type ClaudeAgentVisualStatus,
  type ClaudeCapabilitiesSnapshot,
  type ClaudeCapabilityRow,
  type ConfiguredMcpServerSummary,
  type ContextUsageSummary,
  type EffortLevel,
  type ModelMappingEntry,
  type PermissionModeId,
  type SdkMcpServerInfo,
  type SdkSlashCommandInfo,
  type SdkSubagentInfo,
  type SessionCheckpointInfo,
  type SessionClaudeBinding,
  type SessionUsageStats,
  type ThinkingMode,
} from '../shared/types.js'
import type { PluginStateStore, StoredProviderRecord } from '../storage/domains.js'

const claudeInboxQueuesSchema = z
  .object({
    'next-turn': z.array(z.custom<UserMessage>()).readonly(),
    'next-step': z.array(z.custom<UserMessage>()).readonly(),
  })
  .readonly()

const claudeInboxClaimSchema = z
  .object({
    pending: z.array(z.custom<UserMessage>()).readonly(),
    interrupted: z.array(z.custom<UserMessage>()).readonly(),
  })
  .readonly()

interface ClaudeInboxProjectionState {
  readonly queues: InboxState
  readonly claim: {
    readonly pending: readonly UserMessage[]
    readonly interrupted: readonly UserMessage[]
  }
}

const claudeInboxStateSchema = z
  .object({
    queues: claudeInboxQueuesSchema,
    claim: claudeInboxClaimSchema,
  })
  .readonly()

/**
 * Identical `inbox` projection definition (`stateVersion: 3` in DSH v0.2.3-alpha.3)
 * so DSH `SessionProjectionRegistry` reference-counts cleanly whether or not native
 * `AgentLoop` is also mounted (e.g. in `dual-track` mode).
 */
const claudeInboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: claudeInboxStateSchema,
  init: (): ClaudeInboxProjectionState => ({
    queues: { 'next-turn': [], 'next-step': [] },
    claim: { pending: [], interrupted: [] },
  }),
  apply(state: ClaudeInboxProjectionState, event) {
    switch (event.type) {
      case 'agent/inbox/spliced': {
        const splice = event.data
        const inbox = state.queues[splice.target]
        const removedCount = splice.removedCount ?? 0
        const removed = inbox.slice(splice.start, splice.start + removedCount)
        const nextQueue = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
        const queues: InboxState =
          splice.target === 'next-turn'
            ? { 'next-turn': nextQueue, 'next-step': state.queues['next-step'] }
            : { 'next-turn': state.queues['next-turn'], 'next-step': nextQueue }
        if (removed.length === 0) {
          return { ...state, queues }
        }
        if (splice.outcome !== 'canceled') {
          return {
            queues,
            claim: {
              ...state.claim,
              pending: [...state.claim.pending, ...removed],
            },
          }
        }
        const discarded = new Set(removed.map((m) => m.id))
        for (const msg of splice.inserted) discarded.delete(msg.id)
        const keep = (m: UserMessage): boolean => !discarded.has(m.id)
        return {
          queues,
          claim: {
            pending: state.claim.pending.filter(keep),
            interrupted: state.claim.interrupted.filter(keep),
          },
        }
      }
      case 'step/start':
        if (state.claim.pending.length === 0) return state
        return { ...state, claim: { ...state.claim, pending: [] } }
      case 'turn/end': {
        const { pending, interrupted } = state.claim
        if (pending.length === 0 && interrupted.length === 0) return state
        return {
          ...state,
          claim: {
            pending: [],
            interrupted: event.data.reason.kind === 'interrupted' ? pending : [],
          },
        }
      }
      case 'session/end-seed': {
        const { pending, interrupted } = state.claim
        if (event.data.inherited !== true || (pending.length === 0 && interrupted.length === 0)) {
          return state
        }
        return { ...state, claim: { pending: [], interrupted: [] } }
      }
      default:
        return state
    }
  },
  wire: {
    viewSchema: claudeInboxQueuesSchema as unknown as z.ZodType<InboxWireState>,
    view: ({ queues }: ClaudeInboxProjectionState) => queues as unknown as InboxWireState,
  },
  stateVersion: 3,
} satisfies ProjectionDefinition<'inbox', ClaudeInboxProjectionState>

class DurableClaudeInbox implements Inbox {
  private readonly readState: () => ClaudeInboxProjectionState
  private readonly session: Session
  private readonly dispatch: AgentEventDispatch

  constructor(
    readState: () => ClaudeInboxProjectionState,
    session: Session,
    dispatch: AgentEventDispatch,
  ) {
    this.readState = readState
    this.session = session
    this.dispatch = dispatch
  }

  get nextTurn(): readonly UserMessage[] {
    return this.readState().queues['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.readState().queues['next-step']
  }

  get hasPending(): boolean {
    const q = this.readState().queues
    return q['next-turn'].length > 0 || q['next-step'].length > 0
  }

  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.readState().queues[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const loc = this.locate(messageId)
    if (loc === undefined) return false
    this.splice(loc.target, loc.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const loc = this.locate(messageId)
    if (loc === undefined) return false
    this.splice(loc.target, loc.index, 1, [])
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    }
    for (const message of claimed) {
      this.dispatch.emit('agent/inbox/claimed', { message, turn })
    }
    return claimed
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const q = this.readState().queues
    const stepIdx = q['next-step'].findIndex((m) => m.id === messageId)
    if (stepIdx >= 0) return { target: 'next-step', index: stepIdx }
    const turnIdx = q['next-turn'].findIndex((m) => m.id === messageId)
    if (turnIdx >= 0) return { target: 'next-turn', index: turnIdx }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    emitDiscarded: boolean,
  ): UserMessage[] {
    const current = this.readState().queues[target]
    const clampedStart = Math.max(0, Math.min(start, current.length))
    const clampedDelete = Math.max(0, Math.min(deleteCount, current.length - clampedStart))
    if (clampedDelete === 0 && inserted.length === 0) return []
    const removed = current.slice(clampedStart, clampedStart + clampedDelete)

    this.session.append('agent/inbox/spliced', {
      target,
      start: clampedStart,
      ...(clampedDelete > 0 ? { removedCount: clampedDelete } : {}),
      inserted,
      ...(emitDiscarded && clampedDelete > 0 && inserted.length === 0
        ? { outcome: 'canceled' as const }
        : {}),
    })

    for (const msg of inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message: msg })
    }
    if (emitDiscarded) {
      for (const msg of removed) {
        this.dispatch.emit('agent/inbox/discarded', { message: msg })
      }
    }
    return removed
  }
}

export interface ClaudeSessionUpdateInput {
  readonly providerId?: string
  /** Real full official Claude model ID (preferred field). */
  readonly claudeModelId?: string
  /** Backward-compatible alias for `claudeModelId`. */
  readonly modelId?: string
  /** Optional explicit actual provider model override for non-DeepSeek providers. */
  readonly actualModelId?: string
  readonly enable1MContext?: boolean
  readonly enableFileCheckpointing?: boolean
  readonly permissionMode?: PermissionModeId
  readonly effort?: EffortLevel | null
  readonly thinkingMode?: ThinkingMode | null
  readonly outputStyle?: string | null
  readonly agentTeamsEnabled?: boolean
}

export interface ClaudeAgentRuntimeDeps {
  readonly rootCtx: Context
  readonly adapter: DshCompatibilityAdapter
  readonly store: PluginStateStore
  readonly credentials: CredentialManager
  readonly providers: ProviderManager
  readonly claudeModels?: ClaudeModelCatalogService
  readonly runtimeManager: RuntimeManager
  readonly runtimePool: ClaudeRuntimePool
  readonly redactor: SecretRedactor
  readonly ssrfOptions?: SsrfValidationOptions
  readonly mcpServers?: readonly AllowedMcpServerDefinition[]
}

interface CommandRegistrationService {
  register(command: {
    definitionId: string
    name: string
    description: string
    input?: { hint?: string; attachments?: boolean }
    handler: (ctx: {
      agent: Agent
      rawInput: string
      attachments: readonly unknown[]
    }) =>
      | { kind: 'success' | 'error'; text: string }
      | Promise<{ kind: 'success' | 'error'; text: string }>
  }): () => void
}

export interface DshAttachmentStoreLike {
  readonly readImage?: (
    ref: unknown,
    signal?: AbortSignal,
  ) => Promise<{ readonly data: Uint8Array; readonly ref?: { readonly mediaType?: string } }>
  readonly imageHostPath?: (ref: unknown) => string | undefined
  readonly fileHostPath?: (ref: unknown) => string | undefined
}

const VALID_IMAGE_MEDIA_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

function isValidImageMediaType(
  value: unknown,
): value is 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' {
  return typeof value === 'string' && VALID_IMAGE_MEDIA_TYPES.has(value)
}

/**
 * Convert DSH `UserMessage[]` content blocks (text, durable `ctx.attachments` images & files,
 * plus legacy path-based image/file fixtures) into Claude Agent SDK `TurnContentPart[]`.
 */
export async function convertUserMessagesToSdkContent(
  messages: readonly UserMessage[],
  attachments?: DshAttachmentStoreLike,
): Promise<readonly TurnContentPart[]> {
  const parts: TurnContentPart[] = []
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        const rawBlock = block as {
          readonly attachment: Record<string, unknown>
          readonly offloaded?: boolean
        }
        const att = rawBlock.attachment
        const declaredName = typeof att['name'] === 'string' ? att['name'] : 'image'

        if (rawBlock.offloaded === true) {
          let hostPath: string | undefined
          try {
            hostPath = attachments?.imageHostPath?.(att)
          } catch {
            hostPath = undefined
          }
          parts.push({
            type: 'text',
            text:
              hostPath !== undefined
                ? `[图片附件 "${declaredName}" 已卸载至只读路径 "${hostPath}"，如需查看请使用 Read 工具读取。]`
                : `[图片附件 "${declaredName}" 已卸载。]`,
          })
          continue
        }

        const mediaTypeCandidate = att['mediaType'] ?? att['mimeType']
        let resolvedImagePart: TurnContentPart | undefined

        // 1. Primary path: DSH v0.2.3-alpha.3 durable `ctx.attachments.readImage(ref)`
        if (
          attachments?.readImage !== undefined &&
          typeof att['attachmentId'] === 'string' &&
          isValidImageMediaType(mediaTypeCandidate)
        ) {
          try {
            const stored = await attachments.readImage(att)
            const resolvedType = isValidImageMediaType(stored.ref?.mediaType)
              ? stored.ref.mediaType
              : mediaTypeCandidate
            const base64 = Buffer.from(stored.data).toString('base64')
            resolvedImagePart = {
              type: 'image',
              source: {
                type: 'base64',
                media_type: resolvedType,
                data: base64,
              },
            }
          } catch {
            resolvedImagePart = undefined
          }
        }

        // 2. Secondary path: DSH `ctx.attachments.imageHostPath(ref)` or legacy `attachment.path`
        if (resolvedImagePart === undefined && isValidImageMediaType(mediaTypeCandidate)) {
          let hostPath: string | undefined
          if (typeof att['path'] === 'string' && att['path'].length > 0) {
            hostPath = att['path']
          } else if (attachments?.imageHostPath !== undefined) {
            try {
              hostPath = attachments.imageHostPath(att)
            } catch {
              hostPath = undefined
            }
          }
          if (hostPath !== undefined && existsSync(hostPath)) {
            const data = readFileSync(hostPath).toString('base64')
            resolvedImagePart = {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mediaTypeCandidate,
                data,
              },
            }
          }
        }

        if (resolvedImagePart !== undefined) {
          parts.push(resolvedImagePart)
        } else {
          parts.push({ type: 'text', text: `[图片附件 "${declaredName}" 不可读取]` })
        }
      } else if (block.type === 'file') {
        const att = block.attachment as Record<string, unknown>
        const label =
          typeof att['name'] === 'string' && att['name'].length > 0 ? att['name'] : 'file'
        const bytes = typeof att['bytes'] === 'number' ? att['bytes'] : undefined
        let hostPath: string | undefined
        if (typeof att['path'] === 'string' && att['path'].length > 0) {
          hostPath = att['path']
        } else if (attachments?.fileHostPath !== undefined) {
          try {
            hostPath = attachments.fileHostPath(att)
          } catch {
            hostPath = undefined
          }
        }
        const sizeLabel = bytes !== undefined ? ` (${String(bytes)} bytes)` : ''
        if (hostPath !== undefined) {
          parts.push({
            type: 'text',
            text: `[附加文件 "${label}"${sizeLabel}: 只读副本位于 "${hostPath}"。如需查看内容请使用 Read 工具读取该路径；如需修改请先复制到工作区。]`,
          })
        } else {
          parts.push({
            type: 'text',
            text: `[附加文件 "${label}"${sizeLabel}: 当前运行环境无法访问宿主机只读路径。]`,
          })
        }
      }
    }
  }
  return parts.length > 0 ? parts : [{ type: 'text', text: '' }]
}

function summarizeUserMessagesPreview(messages: readonly UserMessage[]): string {
  const chunks: string[] = []
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        chunks.push(block.text.trim())
      } else if (block.type === 'image') {
        chunks.push('[图片]')
      } else if (block.type === 'file') {
        const name = (block.attachment as { name?: unknown }).name
        chunks.push(`[文件:${typeof name === 'string' ? name : 'file'}]`)
      }
    }
  }
  const combined = chunks.join(' ').replace(/\s+/g, ' ').trim()
  if (combined.length === 0) return '（空消息）'
  return combined.length > 48 ? `${combined.slice(0, 48)}…` : combined
}

/**
 * Construct an immutable creation-time `SessionClaudeBinding` snapshot from a Provider record.
 * - DeepSeek Official: stores real full Claude model ID; `actualModelId === claudeModelId`; NO `modelOverrides`.
 * - OpenCode Go / Custom: stores real full Claude model ID + user-saved manual `modelMappings` & `modelOverrides`.
 */
export function createSessionSnapshotFromProvider(
  dshSessionId: string,
  provider: StoredProviderRecord,
  overrides?: {
    readonly claudeModelId?: string
    readonly actualModelId?: string
    readonly subagentModel?: string
    readonly enable1MContext?: boolean
    readonly enableFileCheckpointing?: boolean
    readonly permissionMode?: PermissionModeId
    readonly effort?: EffortLevel
    readonly thinkingMode?: ThinkingMode
    readonly outputStyle?: string
    readonly agentTeamsEnabled?: boolean
  },
): SessionClaudeBinding {
  const now = new Date().toISOString()
  const resolvedSubagentModel =
    overrides?.subagentModel?.trim() || provider.subagentModel?.trim() || undefined

  if (provider.kind === 'deepseek') {
    const rawClaudeId =
      overrides?.claudeModelId ??
      provider.selectedClaudeModelId ??
      (/^claude-/i.test(provider.defaultModel) ? provider.defaultModel : DEFAULT_CLAUDE_MODEL_ID)
    const claudeModelId = assertValidFullClaudeModelId(rawClaudeId)
    if (overrides?.effort !== undefined) {
      validateProviderEffort('deepseek', overrides.effort)
    }
    return {
      dshSessionId,
      providerId: provider.id,
      providerKind: provider.kind,
      baseUrl: provider.baseUrl,
      modelId: claudeModelId,
      claudeModelId,
      actualModelId: claudeModelId,
      ...(resolvedSubagentModel !== undefined ? { subagentModel: resolvedSubagentModel } : {}),
      enable1MContext: overrides?.enable1MContext ?? provider.enable1MContext === true,
      enableFileCheckpointing: overrides?.enableFileCheckpointing !== false,
      permissionMode: overrides?.permissionMode ?? 'default',
      ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
      ...(overrides?.thinkingMode !== undefined ? { thinkingMode: overrides.thinkingMode } : {}),
      ...(overrides?.outputStyle !== undefined ? { outputStyle: overrides.outputStyle } : {}),
      ...(overrides?.agentTeamsEnabled !== undefined
        ? { agentTeamsEnabled: overrides.agentTeamsEnabled }
        : {}),
      updatedAt: now,
    }
  }

  // OpenCode Go or Custom Provider: preserve real full Claude model identity + manual modelOverrides
  const rawClaudeId =
    overrides?.claudeModelId ?? provider.selectedClaudeModelId ?? DEFAULT_CLAUDE_MODEL_ID
  const claudeModelId = assertValidFullClaudeModelId(rawClaudeId)
  const mappings: ModelMappingEntry[] = (provider.modelMappings ?? []).map((m) => ({ ...m }))
  const mappedTarget = mappings.find((m) => m.claudeModelId === claudeModelId)?.providerModelId
  const actualModelId =
    overrides?.actualModelId?.trim() || mappedTarget || provider.defaultModel.trim() || undefined

  const modelOverrides = buildModelOverridesMap(mappings, claudeModelId, actualModelId)

  return {
    dshSessionId,
    providerId: provider.id,
    providerKind: provider.kind,
    baseUrl: provider.baseUrl,
    modelId: claudeModelId,
    claudeModelId,
    ...(actualModelId !== undefined ? { actualModelId } : {}),
    ...(resolvedSubagentModel !== undefined ? { subagentModel: resolvedSubagentModel } : {}),
    ...(Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
    ...(mappings.length > 0 ? { manualMappings: mappings } : {}),
    enable1MContext: overrides?.enable1MContext ?? provider.enable1MContext === true,
    enableFileCheckpointing: overrides?.enableFileCheckpointing !== false,
    permissionMode: overrides?.permissionMode ?? 'default',
    ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
    ...(overrides?.thinkingMode !== undefined ? { thinkingMode: overrides.thinkingMode } : {}),
    ...(overrides?.outputStyle !== undefined ? { outputStyle: overrides.outputStyle } : {}),
    ...(overrides?.agentTeamsEnabled !== undefined
      ? { agentTeamsEnabled: overrides.agentTeamsEnabled }
      : {}),
    updatedAt: now,
  }
}

/**
 * Build the honest, comprehensive Claude Code capability matrix for UI discovery.
 */
function buildCapabilityRows(params: {
  readonly slashCommandsCount: number
  readonly skillsCount: number
  readonly subagentsCount: number
  readonly mcpServersCount: number
  readonly toolsCount: number
  readonly checkpointsEnabled: boolean
  readonly outputStyle: string | undefined
  readonly activeClaudeModelId: string | undefined
  readonly enable1MContext: boolean | undefined
  readonly hasLiveSession: boolean
}): ClaudeCapabilityRow[] {
  return [
    {
      id: 'slash-commands',
      category: 'commands',
      name: 'Slash Commands（全部内置与扩展命令）',
      description:
        '动态同步 Claude Agent SDK 返回的全部 Slash Commands，原命令名保留、中文说明并原生执行',
      status: params.slashCommandsCount > 0 ? 'available' : 'limited',
      statusLabel:
        params.slashCommandsCount > 0
          ? `已同步 ${String(params.slashCommandsCount)} 条`
          : '等待初始化',
      howToUse: '在输入框输入 `/` 唤起命令菜单，或在右侧功能发现面板中搜索并点击执行',
      count: params.slashCommandsCount,
    },
    {
      id: 'skills',
      category: 'skills',
      name: 'Skills（技能工作流）',
      description:
        '支持内置及工作区 `.claude/skills/` 技能（如 /code-review、/simplify、/verify、/deep-research）',
      status: params.skillsCount > 0 ? 'available' : 'limited',
      statusLabel:
        params.skillsCount > 0 ? `已发现 ${String(params.skillsCount)} 项` : '启动会话后动态加载',
      howToUse: '通过 `/<skill-name>` 调用或在此面板 Skills 页签直接触发',
      count: params.skillsCount,
    },
    {
      id: 'subagents',
      category: 'subagents',
      name: 'Subagents（子代理）',
      description: '内置 Explore、Plan、general-purpose 等子代理，支持任务委派与只读探索',
      status: params.subagentsCount > 0 ? 'available' : 'limited',
      statusLabel:
        params.subagentsCount > 0 ? `已就绪 ${String(params.subagentsCount)} 个` : '等待初始化',
      howToUse: 'Claude 在复杂任务中自动委派，或使用 `/agents`、`/list-agents` 查看管理',
      count: params.subagentsCount,
    },
    {
      id: 'plan-mode',
      category: 'plan',
      name: 'Plan Mode（原生规划模式）',
      description: '与 Claude SDK 原生 Plan Mode 6 步闭环打通，通过 ExitPlanMode 提交计划审阅',
      status: 'available',
      statusLabel: '完整支持',
      howToUse:
        '点击输入框 Plan 按钮或输入 `/plan [任务]` 进入，审阅面板批准后自动执行，拒绝后按反馈修改',
    },
    {
      id: 'model-routing',
      category: 'model',
      name: '模型身份与 1M Context',
      description:
        '保留真实完整 Claude 模型身份；DeepSeek 官方服务端透传，OpenCode Go / 自定义通过手动 modelOverrides 路由',
      status: 'available',
      statusLabel: params.activeClaudeModelId
        ? `${params.activeClaudeModelId}${params.enable1MContext ? ' · 1M' : ''}`
        : '已就绪',
      howToUse: '在设置页配置 Provider 与手动映射，或在输入框模型栏快速切换',
    },
    {
      id: 'thinking-effort',
      category: 'thinking',
      name: 'Thinking 与 Effort 思考强度',
      description:
        '支持自适应/开启/关闭 Thinking 及多档 Effort（DeepSeek 严格保护仅支持 low/high/max）',
      status: 'available',
      statusLabel: '完整支持',
      howToUse: '在输入框模型面板调整思考模式与强度，或使用 `/effort` 命令',
    },
    {
      id: 'mcp-servers',
      category: 'mcp',
      name: 'MCP 服务器管理',
      description:
        '自动桥接 DSH「连接器 → 自定义 MCP」、项目 `.mcp.json` 与插件配置，并支持在线重连或启停',
      status: params.mcpServersCount > 0 ? 'configured' : 'available',
      statusLabel:
        params.mcpServersCount > 0 ? `${String(params.mcpServersCount)} 个服务` : '未配置外部 MCP',
      howToUse:
        '在 DSH「插件 → 连接器 → 自定义 MCP 服务器」或项目 `.mcp.json` 添加后自动生效，可在此重连或启停，或执行 `/mcp`',
      count: params.mcpServersCount,
    },
    {
      id: 'checkpoints',
      category: 'checkpoints',
      name: '文件检查点与回退（Checkpoints / rewindFiles）',
      description:
        '通过 SDK `enableFileCheckpointing` 追踪文件改动并支持按用户消息 ID 预览或回退文件',
      status: params.checkpointsEnabled ? 'available' : 'unavailable',
      statusLabel: params.checkpointsEnabled ? '已启用' : '未启用',
      howToUse: '在右侧面板“上下文与检查点”页签输入检查点消息 ID 执行预览（dry-run）或回退',
    },
    {
      id: 'context-usage',
      category: 'sessions',
      name: '上下文窗口与会话管理（Context / Compact / Resume）',
      description: '实时查看 Context Token 占用明细、执行 `/compact` 压缩、跨重启自动恢复会话快照',
      status: 'available',
      statusLabel: params.hasLiveSession ? '实时可查' : '启动会话后可查',
      howToUse: '点击“刷新上下文用量”查看明细，或运行 `/context`、`/compact`、`/usage`、`/clear`',
    },
    {
      id: 'output-styles',
      category: 'commands',
      name: 'Output Styles（输出风格）',
      description:
        '动态切换 Claude Code 原生输出风格（default / Concise / Explanatory / Learning / Proactive）',
      status: 'available',
      statusLabel: params.outputStyle ?? 'default',
      howToUse: '在右侧面板直接切换输出风格，或运行 `/output-style`',
    },
    {
      id: 'permissions',
      category: 'permissions',
      name: '权限控制与审批桥接（Permissions & AskUserQuestion）',
      description: '工具审批与多选问答原生桥接到 DSH 交互对话框，敏感凭据目录硬拦截',
      status: 'available',
      statusLabel: '完整支持',
      howToUse:
        '在输入框模型面板切换权限模式（default / acceptEdits / plan / dontAsk），敏感操作自动弹窗确认',
    },
    {
      id: 'builtin-tools',
      category: 'tools',
      name: 'Claude Code 内置工具集',
      description:
        'Bash、Read、Edit、Write、Glob、Grep、WebFetch、WebSearch、Agent、TodoWrite 等完整原生工具',
      status: params.toolsCount > 0 ? 'available' : 'limited',
      statusLabel: params.toolsCount > 0 ? `${String(params.toolsCount)} 个工具` : '启动会话后可见',
      howToUse: '由 Claude Agent SDK 原生自动调度执行，工具调用与结果实时投影到 DSH 对话流',
      count: params.toolsCount,
    },
    {
      id: 'claude-md-memory',
      category: 'memory',
      name: 'CLAUDE.md 与项目记忆',
      description: '支持使用 `/init` 生成项目 `CLAUDE.md`；出于隔离安全默认关闭宿主全局自动记忆',
      status: 'limited',
      statusLabel: '支持 CLAUDE.md / 隔离记忆',
      howToUse: '运行 `/init` 生成工作区 `CLAUDE.md`；会话配置隔离在独立 `CLAUDE_CONFIG_DIR`',
      limitation:
        '为防止多会话污染与凭据泄漏，默认禁用跨会话宿主全局自动记忆与宿主 `settingSources`',
    },
    {
      id: 'hooks-plugins',
      category: 'hooks',
      name: 'Hooks 与 Claude Code Plugins',
      description:
        '可通过 `/update-config`、`/plugin-authoring`、`/reload-plugins` 在项目配置中管理',
      status: 'limited',
      statusLabel: '按项目配置受控启用',
      howToUse: '运行 `/update-config` 或在工作区 `.claude/settings.json` 维护项目级规则',
      limitation:
        '仅在开启工作区项目配置时按 `settingSources: ["project"]` 受控加载项目内 `.claude/`，绝不加载宿主全局 `~/.claude` 插件，避免越权',
    },
    {
      id: 'worktree-tasks',
      category: 'worktree',
      name: 'Worktree 并行改造与后台任务',
      description: '支持通过 `/batch` 启动多 worktree 并行子代理，以及 `/loop` 定时轮询任务',
      status: 'available',
      statusLabel: 'SDK 原生支持',
      howToUse: '使用 `/batch <任务>` 或 `/loop <间隔> <命令>` 执行，可在会话中随时中止',
    },
    {
      id: 'terminal-only-features',
      category: 'commands',
      name: '本地 CLI 终端专属特性（/color、/focus、交互式 TUI）',
      description: '依赖本地 TTY 终端界面的视觉命令（如终端配色、终端简洁视图）',
      status: 'terminal-only',
      statusLabel: '仅限本地终端',
      howToUse: '已在命令列表中诚实标注“终端特性受限”，如需终端外观调节请在本地 Claude CLI 中使用',
      limitation: 'DSH 为 Web / 桌面宿主前端，不伪装支持仅限终端 TTY 的 UI 渲染命令',
    },
  ]
}

/**
 * Map DSH native permission preset names (`conversation.input.permission` / `/permission`)
 * directly to Claude Agent SDK native `permissionMode` values.
 */
export function mapDshPermissionPresetToClaudeMode(preset: string): PermissionModeId | undefined {
  switch (preset.trim()) {
    case 'read-only':
      return 'plan'
    case 'workspace-write':
      return 'default'
    case 'auto':
    case 'auto-review':
      return 'acceptEdits'
    case 'danger-full-access':
      return 'bypassPermissions'
    default:
      return undefined
  }
}

/**
 * Claude-owned `AgentModel` facade.
 *
 * Claude Code sessions execute directly through `@anthropic-ai/claude-agent-sdk` and never
 * route through DSH's host `ctx.llm` (`pi-ai` / direct DeepSeek) adapters. Returning
 * `undefined` from `current()` prevents DSH host controllers — most notably
 * `dsh-api-session-controller`'s prompt image-admission check (`ctx.llm.resolveModelInfo`)
 * as well as `dsh-timeline` and `dsh-tool-web` — from looking up Claude/third-party model
 * routes (e.g. `opencode-go / claude-opus-5-5`) inside `pi-ai` and rejecting pasted or
 * uploaded images.
 *
 * `select()` remains inherited so `model/selection` events still populate DSH client
 * `modelSelection` projections (e.g. `ui-agent-team` and `conversation.input`).
 */
class ClaudeAgentModel extends AgentModel {
  override current(): undefined {
    return undefined
  }
}

/**
 * Concrete DSH `Agent` driven 100% by `@anthropic-ai/claude-agent-sdk`.
 */
export class ClaudeSdkAgent implements Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly model: AgentModel
  readonly inbox: DurableClaudeInbox
  readonly scope: Scope
  readonly ctx: Context

  private readonly deps: ClaudeAgentRuntimeDeps
  private readonly dispatch: AgentEventDispatch

  private currentStatus: AgentStatus = 'idle'
  private waitingForUserInput = false
  private compacting = false
  private lastTurnInterrupted = false
  private inMaintenance = false
  private lastTurn: number
  private activeAbort: AbortController | undefined
  private activeCancelCause: AgentCancelCause | undefined
  private steerInterruptPending = false
  private wakeAfterCancel = false
  private activeRuntime: ClaudeRuntimeSession | undefined
  private activityPromise: Promise<void> = Promise.resolve()
  private streamRevision = 0
  private attemptCounter = 0
  private disposed = false
  private prePlanPermissionMode: Exclude<PermissionModeId, 'plan'> = 'default'
  private lastLoggedPlanActive: boolean | undefined
  private commandInjectionHandle: { dispose?: () => unknown } | (() => unknown) | undefined
  private disposePermissionSync: (() => void) | undefined
  private sessionSlashCommands: readonly SdkSlashCommandInfo[] = []
  private sessionSubagents: readonly SdkSubagentInfo[] = []
  private readonly sessionCheckpoints: SessionCheckpointInfo[] = []
  private readonly sessionCheckpointIds = new Set<string>()
  private lastUserTurnPreview = ''
  private readonly activeTasks = new Map<string, ActiveSubagentTaskInfo>()
  private sessionAvailableOutputStyles: readonly string[] = [
    'default',
    'Proactive',
    'Concise',
    'Explanatory',
    'Learning',
  ]
  private usageTurns = 0
  private usageInputTokens = 0
  private usageOutputTokens = 0
  private usageCacheReadTokens: number | undefined
  private usageCacheWriteTokens: number | undefined

  constructor(
    deps: ClaudeAgentRuntimeDeps,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    projections: {
      readonly modelSelection: () => ModelSelectionProjectionState
      readonly inbox: () => ClaudeInboxProjectionState
    },
    lastTurn: number,
  ) {
    this.deps = deps
    this.id = id
    this.options = options
    this.session = session
    this.lastTurn = lastTurn
    this.dispatch = agentEvents(deps.rootCtx, this)
    this.scope = createScope(deps.rootCtx, this)
    this.ctx = this.scope.ctx
    this.model = new ClaudeAgentModel(projections.modelSelection, session, options)
    this.inbox = new DurableClaudeInbox(projections.inbox, session, this.dispatch)

    // Bind per-agent scoped `commands` service via Cordis `inject(['commands'])`
    // so SDK Slash Commands register in THIS agent's scope, legally shadow global
    // commands (e.g. /compact, /clear, /goal), and appear directly in DSH `/` menu.
    const injectable = this.ctx as unknown as {
      inject?: (
        deps: readonly string[],
        cb: (child: Context) => void,
      ) => { dispose?: () => unknown } | (() => unknown)
    }
    if (typeof injectable.inject === 'function') {
      this.commandInjectionHandle = injectable.inject(['commands'], (commandCtx) => {
        const svc = (commandCtx as unknown as { get(k: string): unknown }).get('commands') as
          | CommandRegistrationService
          | undefined
        if (svc !== undefined && typeof svc.register === 'function') {
          const disposers: Array<() => void> = []
          // Register `/plan`, `/goal`, and `/compact` in THIS Claude session's isolated command
          // scope using DSH's official first-party `definitionId`s (`@deepseek-ai/dsh-commands/builtin`).
          // This gives Claude sessions native DSH icons, localized titles (`计划`/`目标`/`压缩`),
          // and Chinese command aliases (`/计划`/`/目标`/`/压缩`) while shadowing native DSH
          // handlers exclusively inside Claude sessions without affecting native DSH Agent sessions.
          try {
            disposers.push(
              svc.register({
                definitionId: '@deepseek-ai/dsh-plan-mode',
                name: 'plan',
                description: '进入或退出计划模式',
                input: { hint: '[off|任务描述]', attachments: true },
                handler: async ({ agent, rawInput, attachments }) => {
                  const message = rawInput.trim()
                  if (message === 'off' && attachments.length > 0) {
                    return { kind: 'error', text: '/plan off 不能附带附件。' }
                  }
                  const target = agent instanceof ClaudeSdkAgent ? agent : this
                  if (message === 'off') {
                    await target.exitPlanMode()
                    return { kind: 'success', text: '已退出计划模式。' }
                  }
                  await target.enterPlanMode()
                  if (message.length > 0 || attachments.length > 0) {
                    target.steer(
                      createUserMessage({
                        content: [
                          ...(attachments as readonly never[]),
                          ...(message.length > 0 ? [{ type: 'text' as const, text: message }] : []),
                        ],
                        source: { kind: 'user' },
                      }),
                    )
                  }
                  return {
                    kind: 'success',
                    text: '已进入计划模式（输入 /plan off 可退出）。',
                  }
                },
              }),
            )
          } catch {
            // Ignore if already registered on this exact agent scope
          }

          try {
            disposers.push(
              svc.register({
                definitionId: '@deepseek-ai/dsh-command-goal',
                name: 'goal',
                description: '设置或查看长期任务目标',
                input: { hint: '[目标条件|clear]', attachments: true },
                handler: ({ agent, rawInput, attachments }) => {
                  const target = agent instanceof ClaudeSdkAgent ? agent : this
                  const trimmed = rawInput.trim()
                  const commandText = trimmed.length > 0 ? `/goal ${trimmed}` : '/goal'
                  target.steer(
                    createUserMessage({
                      content: [
                        ...(attachments as readonly never[]),
                        { type: 'text' as const, text: commandText },
                      ],
                      source: { kind: 'user' },
                    }),
                  )
                  return {
                    kind: 'success',
                    text: `已提交目标指令 ${commandText}`,
                  }
                },
              }),
            )
          } catch {
            // Ignore if already registered on this exact agent scope
          }

          try {
            disposers.push(
              svc.register({
                definitionId: '@deepseek-ai/dsh-command-compact',
                name: 'compact',
                description: '压缩以上对话内容',
                handler: ({ agent, rawInput }) => {
                  const target = agent instanceof ClaudeSdkAgent ? agent : this
                  const trimmed = rawInput.trim()
                  const commandText = trimmed.length > 0 ? `/compact ${trimmed}` : '/compact'
                  target.steer(
                    createUserMessage({
                      content: [{ type: 'text' as const, text: commandText }],
                      source: { kind: 'user' },
                    }),
                  )
                  return {
                    kind: 'success',
                    text: '已开始压缩以上对话内容。',
                  }
                },
              }),
            )
          } catch {
            // Ignore if already registered on this exact agent scope
          }

          commandCtx.effect(() => () => {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {
                // Ignore already-disposed command registration
              }
            }
          })
        }
      })
    }

    // Synchronize DSH native left-side permission preset selector (`permission/preset`,
    // `sandbox/mode`, `approval/policy`), DSH native Plan Mode (`plan/mode`), DSH Agent Teams
    // toggle (`team/mode`), and real assistant/message token usage metrics from live session events.
    this.disposePermissionSync = deps.rootCtx.on(
      'session/event',
      (sess, event) => {
        if (this.disposed || sess.id !== this.id) return
        if (event.type === 'assistant/message') {
          this.recordUsageFromEvent(event)
          return
        }
        const rawEvent = event as { readonly type: string; readonly data?: unknown }
        if (rawEvent.type === 'permission/preset') {
          const preset = (rawEvent.data as { preset?: unknown } | undefined)?.preset
          if (typeof preset === 'string') {
            const mapped = mapDshPermissionPresetToClaudeMode(preset)
            if (mapped !== undefined) {
              void this.updateBinding({ permissionMode: mapped }).catch(() => undefined)
            }
          }
          return
        }
        if (rawEvent.type === 'sandbox/mode') {
          const mode = (rawEvent.data as { mode?: unknown } | undefined)?.mode
          if (typeof mode === 'string') {
            const mapped = mapDshPermissionPresetToClaudeMode(mode)
            if (mapped !== undefined) {
              void this.updateBinding({ permissionMode: mapped }).catch(() => undefined)
            }
          }
          return
        }
        if (rawEvent.type === 'plan/mode') {
          const active = (rawEvent.data as { active?: unknown } | undefined)?.active
          if (typeof active === 'boolean') {
            this.lastLoggedPlanActive = active
            const currentBinding = this.deps.store.getSessionBinding(this.id)
            const alreadyPlan = currentBinding?.permissionMode === 'plan'
            if (active && !alreadyPlan) {
              void this.enterPlanMode().catch(() => undefined)
            } else if (!active && alreadyPlan) {
              void this.exitPlanMode().catch(() => undefined)
            }
          }
          return
        }
        if (rawEvent.type === 'team/mode') {
          const enabled = (rawEvent.data as { enabled?: unknown } | undefined)?.enabled
          if (typeof enabled === 'boolean') {
            void this.updateBinding({ agentTeamsEnabled: enabled }).catch(() => undefined)
          }
        }
      },
      { global: true },
    )
  }

  recordUsageFromEvent(event: SessionEvent): void {
    if (event.type !== 'assistant/message') return
    const usage = event.data.usage
    if (usage === undefined) return
    this.usageTurns += 1
    this.usageInputTokens += usage.inputTokens
    this.usageOutputTokens += usage.outputTokens
    if (usage.cacheReadTokens !== undefined) {
      this.usageCacheReadTokens = (this.usageCacheReadTokens ?? 0) + usage.cacheReadTokens
    }
    if (usage.cacheWriteTokens !== undefined) {
      this.usageCacheWriteTokens = (this.usageCacheWriteTokens ?? 0) + usage.cacheWriteTokens
    }
  }

  private recordCheckpointUuid(userMessageId: string): void {
    if (userMessageId.length === 0 || this.sessionCheckpointIds.has(userMessageId)) return
    this.sessionCheckpointIds.add(userMessageId)
    this.sessionCheckpoints.push({
      userMessageId,
      preview: this.lastUserTurnPreview || `第 ${String(Math.max(1, this.lastTurn))} 轮消息`,
      turn: Math.max(1, this.lastTurn),
      timestamp: new Date().toISOString(),
    })
    if (this.sessionCheckpoints.length > 40) {
      const removed = this.sessionCheckpoints.shift()
      if (removed !== undefined) {
        this.sessionCheckpointIds.delete(removed.userMessageId)
      }
    }
  }

  private recordTaskEvent(event: SdkTaskLifecycleEvent): void {
    const now = new Date().toISOString()
    const existing = this.activeTasks.get(event.taskId)
    const nextDescription =
      event.description ?? existing?.description ?? event.subagentType ?? event.taskId
    const nextSubagentType = event.subagentType ?? existing?.subagentType
    const nextStatus = event.status ?? existing?.status ?? 'running'
    const nextToolUses = event.toolUses ?? existing?.toolUses
    const nextTotalTokens = event.totalTokens ?? existing?.totalTokens
    const nextDurationMs = event.durationMs ?? existing?.durationMs
    const nextSummary = event.summary ?? existing?.summary

    this.activeTasks.set(event.taskId, {
      taskId: event.taskId,
      description: nextDescription,
      ...(nextSubagentType !== undefined ? { subagentType: nextSubagentType } : {}),
      status: nextStatus,
      ...(nextToolUses !== undefined ? { toolUses: nextToolUses } : {}),
      ...(nextTotalTokens !== undefined ? { totalTokens: nextTotalTokens } : {}),
      ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
      ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    })

    if (this.activeTasks.size > 30) {
      const oldestKey = this.activeTasks.keys().next().value
      if (oldestKey !== undefined && oldestKey !== event.taskId) {
        this.activeTasks.delete(oldestKey)
      }
    }
  }

  private getAggregatedUsageStats(): SessionUsageStats | undefined {
    if (this.usageTurns <= 0) return undefined
    return {
      turnsWithUsage: this.usageTurns,
      inputTokens: this.usageInputTokens,
      outputTokens: this.usageOutputTokens,
      ...(this.usageCacheReadTokens !== undefined
        ? { cacheReadInputTokens: this.usageCacheReadTokens }
        : {}),
      ...(this.usageCacheWriteTokens !== undefined
        ? { cacheCreationInputTokens: this.usageCacheWriteTokens }
        : {}),
    }
  }

  get status(): AgentStatus {
    return this.currentStatus
  }

  /**
   * Fine-grained visual status for Claude Code mode indicator in DSH UI:
   * - `waiting_input`: waiting for approval / ExitPlanMode review / AskUserQuestion
   * - `compacting`: actively running `/compact` context compaction
   * - `running`: actively streaming or executing tools
   * - `interrupted`: last turn ended due to user interruption
   * - `idle`: ready for next instruction
   */
  getVisualStatus(): ClaudeAgentVisualStatus {
    if (this.waitingForUserInput) return 'waiting_input'
    if (this.compacting) return 'compacting'
    if (this.currentStatus === 'running') return 'running'
    if (this.lastTurnInterrupted) return 'interrupted'
    return 'idle'
  }

  private getActiveCancelCause(): AgentCancelCause | undefined {
    return this.activeCancelCause
  }

  private setStatus(next: AgentStatus): void {
    if (this.currentStatus === next) return
    this.currentStatus = next
    this.dispatch.emit('agent/status', { status: next })
  }

  cancel(cause: AgentCancelCause, options?: CancelOptions): void {
    this.steerInterruptPending = false
    this.wakeAfterCancel = false
    if (options?.keepInbox !== true) {
      this.inbox.clear()
    }
    if (this.activeAbort !== undefined) {
      this.activeCancelCause = cause
      this.lastTurnInterrupted = true
      if (!this.activeAbort.signal.aborted) {
        this.activeAbort.abort(cause)
      }
      void this.activeRuntime?.interrupt()
    }
  }

  async whenIdle(): Promise<void> {
    await this.activityPromise
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.currentStatus === 'running' || this.inMaintenance) {
      throw new Error(`ClaudeSdkAgent "${this.id}" 正在忙碌，无法开始维护任务。`)
    }
    this.inMaintenance = true
    const abort = new AbortController()
    this.activeAbort = abort

    const resultPromise = Promise.resolve().then(() => task(abort.signal))
    const settled = resultPromise.then(
      () => undefined,
      () => undefined,
    )
    this.activityPromise = settled.finally(() => {
      this.inMaintenance = false
      if (this.activeAbort === abort) {
        this.activeAbort = undefined
        this.activeCancelCause = undefined
      }
      if (!this.disposed && this.inbox.hasPending) {
        this.wakeDriver()
      }
    })
    return resultPromise
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.lastTurnInterrupted = false
    this.inbox.append(target, message)
    if (!wakeup) return

    if (this.currentStatus === 'running' && !this.disposed && !this.inMaintenance) {
      if (this.activeCancelCause !== undefined) {
        // A Stop-button cancel is settling; resume immediately once the aborted turn closes.
        this.wakeAfterCancel = true
      } else if (target === 'next-step') {
        // Option A: active `steer()` immediately interrupts ongoing thinking/execution so the
        // steered message takes over in the very next turn while preserving session context.
        this.interruptForSteer()
      }
      return
    }

    this.wakeDriver()
  }

  private interruptForSteer(): void {
    this.steerInterruptPending = true
    if (this.activeAbort !== undefined && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort({ kind: 'user' })
    }
    void this.activeRuntime?.interrupt()
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  steer(message: UserMessage): void {
    this.send(message, 'next-step', true)
  }

  inject(message: UserMessage): void {
    this.send(message, 'next-step', false)
  }

  /**
   * Execute any Claude Code Slash Command or Skill natively via the Claude Agent SDK
   * (never rewritten into a plain prompt).
   */
  async executeSlashCommand(commandLine: string): Promise<void> {
    const trimmed = commandLine.trim()
    if (trimmed.length === 0) {
      throw new Error('命令内容不能为空。')
    }
    const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`

    // Handle `/plan` via our native Plan Mode bridge so DSH `plan/mode` stays synchronized
    if (/^\/plan(?:\s|$)/i.test(normalized)) {
      const arg = normalized.slice('/plan'.length).trim()
      if (arg === 'off') {
        await this.exitPlanMode()
        return
      }
      await this.enterPlanMode()
      if (arg.length > 0) {
        this.steer(
          createUserMessage({
            content: [{ type: 'text', text: arg }],
            source: { kind: 'user' },
          }),
        )
      }
      return
    }

    this.steer(
      createUserMessage({
        content: [{ type: 'text', text: normalized }],
        source: { kind: 'user' },
      }),
    )
  }

  /**
   * Store all live Slash Commands discovered from Claude Agent SDK for capability introspection
   * and Settings toggles. Core DSH-faced commands (`/plan`, `/goal`, `/compact`) are registered
   * directly on this session's scoped `commands` service at agent creation; extended Claude
   * commands (`simplify`, `code-review`, `verify`, `init`, etc.) are served in the client via
   * `ctx.inputTriggers` with official DSH linear icons so there are no iconless duplicates.
   */
  syncDynamicSlashCommands(commands: readonly SdkSlashCommandInfo[]): void {
    this.sessionSlashCommands = commands
  }

  /**
   * Re-sync cached SDK slash commands after Settings preference updates.
   */
  refreshDynamicSlashCommands(): void {
    const cached =
      this.sessionSlashCommands.length > 0
        ? this.sessionSlashCommands
        : (this.deps.claudeModels?.getCachedInitSnapshot()?.commands ?? [])
    this.syncDynamicSlashCommands(cached)
  }

  private getEnabledSlashCommandSet(): ReadonlySet<string> {
    const configured = this.deps.store.getPreferences().enabledSlashCommands
    return new Set(configured ?? DEFAULT_ENABLED_SLASH_COMMANDS)
  }

  /**
   * Synchronize Claude SDK's active plan-mode state to DSH's `plan/mode` session log
   * so DSH UI controls (composer Plan chip & placeholder) reflect reality without
   * injecting any DSH native plan prompts or DSH exit_plan_mode tool.
   */
  private syncPlanModeToSessionLog(active: boolean): void {
    if (this.lastLoggedPlanActive === active) return
    this.lastLoggedPlanActive = active
    try {
      ;(this.session as unknown as { append(type: string, data: unknown): void }).append(
        'plan/mode',
        { active },
      )
    } catch {
      // Ignore if session is already sealed or read-only
    }
  }

  /**
   * Enter Claude Agent SDK's native Plan Mode (`permissionMode: 'plan'`).
   * Remembers the prior non-plan execution mode so approval or `/plan off` restores it.
   */
  async enterPlanMode(): Promise<SessionClaudeBinding> {
    const current = await this.getOrCreateBinding()
    if (current.permissionMode !== 'plan') {
      this.prePlanPermissionMode = current.permissionMode
    }
    const updated = await this.updateBinding({ permissionMode: 'plan' })
    this.syncPlanModeToSessionLog(true)
    return updated
  }

  /**
   * Leave Claude Agent SDK's native Plan Mode and restore the prior execution mode.
   */
  async exitPlanMode(
    targetMode?: Exclude<PermissionModeId, 'plan'>,
  ): Promise<SessionClaudeBinding> {
    const nextMode = targetMode ?? this.prePlanPermissionMode
    const updated = await this.updateBinding({ permissionMode: nextMode })
    this.syncPlanModeToSessionLog(false)
    return updated
  }

  /**
   * Persist a permissionMode transition that already happened inside Claude SDK
   * (e.g. via ExitPlanMode `updatedPermissions` or SDK `system/status` notification).
   */
  private async recordObservedPermissionMode(mode: PermissionModeId): Promise<void> {
    const current = await this.getOrCreateBinding()
    if (mode === 'plan' && current.permissionMode !== 'plan') {
      this.prePlanPermissionMode = current.permissionMode
    } else if (mode !== 'plan') {
      this.prePlanPermissionMode = mode
    }
    if (current.permissionMode !== mode) {
      await this.deps.store.upsertSessionBinding({
        ...current,
        permissionMode: mode,
        updatedAt: new Date().toISOString(),
      })
    }
    this.syncPlanModeToSessionLog(mode === 'plan')
  }

  /**
   * Read the durable creation-time session snapshot, or initialize a fresh snapshot on first creation.
   * Existing sessions NEVER mutate when global provider settings change later.
   */
  async getOrCreateBinding(): Promise<SessionClaudeBinding> {
    const existing = this.deps.store.getSessionBinding(this.id)
    if (existing !== undefined) {
      if (existing.permissionMode !== 'plan') {
        this.prePlanPermissionMode = existing.permissionMode
      }
      // Strict Resume snapshot replay: existing sessions NEVER inherit later global default changes.
      return {
        dshSessionId: existing.dshSessionId,
        providerId: existing.providerId,
        modelId: existing.modelId,
        permissionMode: existing.permissionMode,
        updatedAt: existing.updatedAt,
        ...(existing.claudeSessionId !== undefined
          ? { claudeSessionId: existing.claudeSessionId }
          : {}),
        ...(existing.providerKind !== undefined ? { providerKind: existing.providerKind } : {}),
        ...(existing.baseUrl !== undefined ? { baseUrl: existing.baseUrl } : {}),
        ...(existing.claudeModelId !== undefined ? { claudeModelId: existing.claudeModelId } : {}),
        ...(existing.actualModelId !== undefined ? { actualModelId: existing.actualModelId } : {}),
        ...(existing.subagentModel !== undefined ? { subagentModel: existing.subagentModel } : {}),
        ...(existing.modelOverrides !== undefined
          ? { modelOverrides: existing.modelOverrides }
          : {}),
        ...(existing.manualMappings !== undefined
          ? { manualMappings: existing.manualMappings }
          : {}),
        ...(existing.enable1MContext !== undefined
          ? { enable1MContext: existing.enable1MContext }
          : {}),
        ...(existing.enableFileCheckpointing !== undefined
          ? { enableFileCheckpointing: existing.enableFileCheckpointing }
          : {}),
        ...(existing.effort !== undefined ? { effort: existing.effort } : {}),
        ...(existing.thinkingMode !== undefined ? { thinkingMode: existing.thinkingMode } : {}),
        ...(existing.outputStyle !== undefined ? { outputStyle: existing.outputStyle } : {}),
        ...(existing.agentTeamsEnabled !== undefined
          ? { agentTeamsEnabled: existing.agentTeamsEnabled }
          : {}),
      }
    }

    // Brand-new session: read Global New Session Defaults and freeze an independent immutable snapshot.
    const prefs = this.deps.store.getPreferences()
    const providers = this.deps.store.listProviders()
    const enabledProviders = providers.filter((p) => p.enabled)
    const configuredIds = new Set<string>()
    for (const p of enabledProviders) {
      const cred = await this.deps.credentials.describeProviderCredential(p.id)
      if (cred.configured) configuredIds.add(p.id)
    }

    let preferred: StoredProviderRecord | undefined
    if (prefs.defaultProviderId !== undefined) {
      preferred = enabledProviders.find((p) => p.id === prefs.defaultProviderId)
    }
    if (preferred === undefined) {
      const pickOrder = [
        DEEPSEEK_PROVIDER_ID,
        OPENCODE_GO_PROVIDER_ID,
        ...enabledProviders
          .filter((p) => p.id !== DEEPSEEK_PROVIDER_ID && p.id !== OPENCODE_GO_PROVIDER_ID)
          .map((p) => p.id),
      ]
      for (const id of pickOrder) {
        const found = enabledProviders.find((p) => p.id === id && configuredIds.has(p.id))
        if (found !== undefined) {
          preferred = found
          break
        }
      }
    }
    preferred ??=
      enabledProviders.find((p) => p.id === DEEPSEEK_PROVIDER_ID) ??
      enabledProviders.find((p) => p.id === OPENCODE_GO_PROVIDER_ID) ??
      enabledProviders[0] ??
      providers[0]

    // Replay any initial DSH native permission preset, Plan Mode, or Agent Teams state already pinned in the session log
    let pinnedPermissionMode: PermissionModeId | undefined
    let pinnedPlanActive: boolean | undefined
    let pinnedAgentTeamsEnabled: boolean | undefined
    try {
      const rawEvents = (
        this.session as unknown as {
          readonly events?: readonly { readonly type: string; readonly data?: unknown }[]
        }
      ).events
      if (Array.isArray(rawEvents)) {
        for (const ev of rawEvents as readonly {
          readonly type: string
          readonly data?: unknown
        }[]) {
          if (ev.type === 'permission/preset') {
            const preset = (ev.data as { preset?: unknown } | undefined)?.preset
            if (typeof preset === 'string') {
              const mapped = mapDshPermissionPresetToClaudeMode(preset)
              if (mapped !== undefined) pinnedPermissionMode = mapped
            }
          } else if (ev.type === 'sandbox/mode') {
            const mode = (ev.data as { mode?: unknown } | undefined)?.mode
            if (typeof mode === 'string') {
              const mapped = mapDshPermissionPresetToClaudeMode(mode)
              if (mapped !== undefined) pinnedPermissionMode = mapped
            }
          } else if (ev.type === 'plan/mode') {
            const active = (ev.data as { active?: unknown } | undefined)?.active
            if (typeof active === 'boolean') pinnedPlanActive = active
          } else if (ev.type === 'team/mode') {
            const enabled = (ev.data as { enabled?: unknown } | undefined)?.enabled
            if (typeof enabled === 'boolean') pinnedAgentTeamsEnabled = enabled
          }
        }
      }
    } catch {
      // Ignore if session log cannot be inspected yet
    }

    const basePermissionMode: PermissionModeId =
      pinnedPermissionMode ?? prefs.defaultPermissionMode ?? 'default'
    if (basePermissionMode !== 'plan') {
      this.prePlanPermissionMode = basePermissionMode
    }
    if (pinnedPlanActive !== undefined) {
      this.lastLoggedPlanActive = pinnedPlanActive
    }
    const initialPermissionMode: PermissionModeId =
      pinnedPlanActive === true ? 'plan' : basePermissionMode
    const initialAgentTeamsEnabled: boolean | undefined =
      pinnedAgentTeamsEnabled ?? prefs.defaultAgentTeamsEnabled
    const initialEnableFileCheckpointing = prefs.defaultEnableFileCheckpointing !== false

    // Apply global default model ONLY when it belongs to the chosen provider (never mix across providers)
    const providerMatchesGlobalDefault =
      preferred !== undefined &&
      (prefs.defaultProviderId === undefined || preferred.id === prefs.defaultProviderId)
    const preferredClaudeModelId =
      providerMatchesGlobalDefault && prefs.defaultClaudeModelId !== undefined
        ? prefs.defaultClaudeModelId
        : undefined
    const preferredActualModelId =
      providerMatchesGlobalDefault &&
      preferred?.kind !== 'deepseek' &&
      prefs.defaultActualModelId !== undefined
        ? prefs.defaultActualModelId
        : undefined

    const baseBinding: SessionClaudeBinding =
      preferred !== undefined
        ? createSessionSnapshotFromProvider(this.id, preferred, {
            ...(preferredClaudeModelId !== undefined
              ? { claudeModelId: preferredClaudeModelId }
              : {}),
            ...(preferredActualModelId !== undefined
              ? { actualModelId: preferredActualModelId }
              : {}),
            ...(prefs.defaultEnable1MContext !== undefined
              ? { enable1MContext: prefs.defaultEnable1MContext }
              : {}),
            enableFileCheckpointing: initialEnableFileCheckpointing,
            permissionMode: initialPermissionMode,
            ...(prefs.defaultOutputStyle !== undefined
              ? { outputStyle: prefs.defaultOutputStyle }
              : {}),
            ...(initialAgentTeamsEnabled !== undefined
              ? { agentTeamsEnabled: initialAgentTeamsEnabled }
              : {}),
          })
        : {
            dshSessionId: this.id,
            providerId: DEEPSEEK_PROVIDER_ID,
            providerKind: 'deepseek',
            baseUrl: 'https://api.deepseek.com/anthropic',
            modelId: DEFAULT_CLAUDE_MODEL_ID,
            claudeModelId: DEFAULT_CLAUDE_MODEL_ID,
            actualModelId: DEFAULT_CLAUDE_MODEL_ID,
            enable1MContext: prefs.defaultEnable1MContext === true,
            enableFileCheckpointing: initialEnableFileCheckpointing,
            permissionMode: initialPermissionMode,
            ...(prefs.defaultOutputStyle !== undefined
              ? { outputStyle: prefs.defaultOutputStyle }
              : {}),
            ...(initialAgentTeamsEnabled !== undefined
              ? { agentTeamsEnabled: initialAgentTeamsEnabled }
              : {}),
            updatedAt: new Date().toISOString(),
          }

    // Apply user's preferred thinking/effort defaults (guarded for DeepSeek compatibility)
    const initialThinkingMode = prefs.defaultThinkingMode ?? baseBinding.thinkingMode
    let initialEffort =
      prefs.defaultEffort === null ? undefined : (prefs.defaultEffort ?? baseBinding.effort)
    if (baseBinding.providerKind === 'deepseek' && initialEffort !== undefined) {
      if (initialEffort === 'medium' || initialEffort === 'xhigh') {
        initialEffort = 'high'
      }
    }

    const binding: SessionClaudeBinding = {
      ...baseBinding,
      permissionMode: initialPermissionMode,
      ...(initialThinkingMode !== undefined ? { thinkingMode: initialThinkingMode } : {}),
      ...(initialEffort !== undefined ? { effort: initialEffort } : {}),
      ...(initialAgentTeamsEnabled !== undefined
        ? { agentTeamsEnabled: initialAgentTeamsEnabled }
        : {}),
    }

    await this.deps.store.upsertSessionBinding(binding)
    this.syncModelSelectionProjection(binding)
    return binding
  }

  /**
   * Mirror the active Claude binding into DSH's official `modelSelection` session projection
   * so built-in UI plugins (such as `ui-agent-team`) observe a valid model selection state.
   */
  private syncModelSelectionProjection(binding: SessionClaudeBinding): void {
    try {
      type SelectionArg = Parameters<AgentModel['select']>[0]
      const selection: SelectionArg =
        binding.effort !== undefined
          ? {
              provider: binding.providerId,
              model: binding.claudeModelId ?? binding.modelId,
              reasoningEffort: binding.effort as NonNullable<SelectionArg['reasoningEffort']>,
            }
          : {
              provider: binding.providerId,
              model: binding.claudeModelId ?? binding.modelId,
            }
      this.model.select(selection)
    } catch {
      // Ignore if session is already sealed or read-only
    }
  }

  /**
   * Apply a runtime update to this session's configuration snapshot.
   * - Same provider: updates live SDK via `setModel()` / `setPermissionMode()` / `setOutputStyle()`
   *   when possible, or restarts the subprocess with `resume` when 1M/modelOverrides/thinking/effort change.
   * - Note: Switching providers in UI defaults to creating a NEW Claude Session (`POST /sessions/new`);
   *   explicit `providerId` updates here still work safely for backward compatibility.
   */
  async updateBinding(patch: ClaudeSessionUpdateInput): Promise<SessionClaudeBinding> {
    const current = await this.getOrCreateBinding()
    const nextProviderId = patch.providerId ?? current.providerId
    const providerChanged = nextProviderId !== current.providerId
    const targetProvider = this.deps.providers.getProviderRecord(nextProviderId)
    const nextProviderKind = targetProvider?.kind ?? current.providerKind ?? 'deepseek'
    const nextBaseUrl = providerChanged
      ? (targetProvider?.baseUrl ?? current.baseUrl)
      : (current.baseUrl ?? targetProvider?.baseUrl)

    const nextPerm = patch.permissionMode ?? current.permissionMode
    const nextEffort = patch.effort === null ? undefined : (patch.effort ?? current.effort)
    const nextThinking =
      patch.thinkingMode === null ? undefined : (patch.thinkingMode ?? current.thinkingMode)
    const nextOutputStyle =
      patch.outputStyle === null ? undefined : (patch.outputStyle ?? current.outputStyle)
    const nextEnable1M = patch.enable1MContext ?? current.enable1MContext ?? false
    const nextEnableFileCheckpointing =
      patch.enableFileCheckpointing ?? current.enableFileCheckpointing ?? true
    const nextAgentTeamsEnabled = patch.agentTeamsEnabled ?? current.agentTeamsEnabled

    // When switching to DeepSeek Official, drop/normalize any DeepSeek-incompatible effort
    // (such as `medium` or `xhigh` from another provider) so in-place switching never fails.
    const normalizedEffort =
      providerChanged &&
      nextProviderKind === 'deepseek' &&
      (nextEffort === 'medium' || nextEffort === 'xhigh')
        ? 'high'
        : nextEffort

    validateProviderEffort(nextProviderKind, normalizedEffort)

    const rawRequestedClaudeId =
      patch.claudeModelId ??
      (patch.modelId !== undefined && /^claude-/i.test(patch.modelId) ? patch.modelId : undefined)
    let nextClaudeModelId =
      rawRequestedClaudeId !== undefined
        ? assertValidFullClaudeModelId(rawRequestedClaudeId)
        : providerChanged
          ? assertValidFullClaudeModelId(
              targetProvider?.selectedClaudeModelId ?? DEFAULT_CLAUDE_MODEL_ID,
            )
          : (current.claudeModelId ??
            (/^claude-/i.test(current.modelId) ? current.modelId : DEFAULT_CLAUDE_MODEL_ID))

    let nextActualModelId: string | undefined
    let nextModelOverrides: Record<string, string> | undefined
    let nextManualMappings: readonly ModelMappingEntry[] | undefined

    if (nextProviderKind === 'deepseek') {
      // DeepSeek Official: always pass full official Claude ID verbatim, NO modelOverrides
      nextClaudeModelId = assertValidFullClaudeModelId(nextClaudeModelId)
      nextActualModelId = nextClaudeModelId
      nextModelOverrides = undefined
      nextManualMappings = undefined
    } else {
      // OpenCode Go & Custom: preserve snapshot manual mappings (or pull target provider's if switching provider)
      const baseMappings = providerChanged
        ? (targetProvider?.modelMappings ?? [])
        : (current.manualMappings ?? targetProvider?.modelMappings ?? [])
      const mappedEntries: ModelMappingEntry[] = baseMappings.map((m) => ({ ...m }))
      nextManualMappings = mappedEntries

      const mappedTarget = mappedEntries.find(
        (m) => m.claudeModelId === nextClaudeModelId,
      )?.providerModelId
      const nonClaudePatchModel =
        patch.actualModelId ??
        (patch.modelId !== undefined && !/^claude-/i.test(patch.modelId)
          ? patch.modelId
          : undefined)

      nextActualModelId =
        nonClaudePatchModel?.trim() ||
        mappedTarget ||
        (providerChanged ? targetProvider?.defaultModel.trim() : current.actualModelId) ||
        undefined

      const overridesMap = buildModelOverridesMap(
        mappedEntries,
        nextClaudeModelId,
        nextActualModelId,
      )
      nextModelOverrides = Object.keys(overridesMap).length > 0 ? overridesMap : undefined
    }

    if (nextPerm === 'plan' && current.permissionMode !== 'plan') {
      this.prePlanPermissionMode = current.permissionMode
    } else if (nextPerm !== 'plan') {
      this.prePlanPermissionMode = nextPerm
    }

    const nextSubagentModel = providerChanged
      ? targetProvider?.subagentModel?.trim() || undefined
      : current.subagentModel

    const updated: SessionClaudeBinding = {
      dshSessionId: this.id,
      ...(current.claudeSessionId !== undefined
        ? { claudeSessionId: current.claudeSessionId }
        : {}),
      providerId: nextProviderId,
      providerKind: nextProviderKind,
      ...(nextBaseUrl !== undefined ? { baseUrl: nextBaseUrl } : {}),
      modelId: nextClaudeModelId,
      claudeModelId: nextClaudeModelId,
      ...(nextActualModelId !== undefined ? { actualModelId: nextActualModelId } : {}),
      ...(nextSubagentModel !== undefined ? { subagentModel: nextSubagentModel } : {}),
      ...(nextModelOverrides !== undefined ? { modelOverrides: nextModelOverrides } : {}),
      ...(nextManualMappings !== undefined && nextManualMappings.length > 0
        ? { manualMappings: nextManualMappings }
        : {}),
      enable1MContext: nextEnable1M,
      enableFileCheckpointing: nextEnableFileCheckpointing,
      permissionMode: nextPerm,
      ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
      ...(nextThinking !== undefined ? { thinkingMode: nextThinking } : {}),
      ...(nextOutputStyle !== undefined ? { outputStyle: nextOutputStyle } : {}),
      ...(nextAgentTeamsEnabled !== undefined ? { agentTeamsEnabled: nextAgentTeamsEnabled } : {}),
      updatedAt: new Date().toISOString(),
    }

    await this.deps.store.upsertSessionBinding(updated)
    this.syncModelSelectionProjection(updated)

    const checkpointsChanged =
      (current.enableFileCheckpointing !== false) !== (updated.enableFileCheckpointing !== false)
    const overridesChanged =
      JSON.stringify(current.modelOverrides ?? {}) !== JSON.stringify(updated.modelOverrides ?? {})
    const context1MChanged =
      (current.enable1MContext === true) !== (updated.enable1MContext === true)
    const thinkingOrEffortChanged =
      normalizedEffort !== current.effort || nextThinking !== current.thinkingMode
    const agentTeamsChanged =
      (current.agentTeamsEnabled === true) !== (updated.agentTeamsEnabled === true)
    const mainModelChanged =
      nextClaudeModelId !== (current.claudeModelId ?? current.modelId) ||
      nextActualModelId !== current.actualModelId
    // When subagents follow the main model (or subagentModel itself changed), reload the SDK
    // subprocess with `resume` so `CLAUDE_CODE_SUBAGENT_MODEL` and runtime `modelOverrides`
    // stay 100% aligned with the newly selected third-party model.
    const subagentRoutingChanged =
      nextSubagentModel !== current.subagentModel ||
      (mainModelChanged && nextSubagentModel === undefined)

    const live = this.deps.runtimePool.get(this.id)
    if (live !== undefined) {
      if (
        checkpointsChanged ||
        providerChanged ||
        thinkingOrEffortChanged ||
        overridesChanged ||
        context1MChanged ||
        agentTeamsChanged ||
        subagentRoutingChanged
      ) {
        await this.deps.runtimePool.closeSession(this.id)
        this.activeRuntime = undefined
      } else {
        if (nextClaudeModelId !== (current.claudeModelId ?? current.modelId)) {
          await live.setModel(nextClaudeModelId)
        }
        let runtimeClosed = false
        if (nextPerm !== current.permissionMode || live.permissionMode !== nextPerm) {
          try {
            await live.setPermissionMode(nextPerm)
          } catch {
            // If the live subprocess rejects a permission mode transition (e.g. mid-session
            // bypassPermissions refusal), close the runtime so the next turn resumes cleanly
            // with the persisted `permissionMode` instead of silently desyncing UI vs subprocess.
            await this.deps.runtimePool.closeSession(this.id)
            this.activeRuntime = undefined
            runtimeClosed = true
          }
        }
        if (
          !runtimeClosed &&
          nextOutputStyle !== current.outputStyle &&
          nextOutputStyle !== undefined
        ) {
          await live.setOutputStyle(nextOutputStyle)
        }
      }
    }

    if (patch.permissionMode !== undefined) {
      this.syncPlanModeToSessionLog(nextPerm === 'plan')
    }

    return updated
  }

  /**
   * Build live Claude Code capability discovery snapshot for this session.
   */
  async getCapabilitiesSnapshot(): Promise<ClaudeCapabilitiesSnapshot> {
    const binding = this.deps.store.getSessionBinding(this.id)
    const live = this.deps.runtimePool.get(this.id) ?? this.activeRuntime
    const probeInit = this.deps.claudeModels?.getCachedInitSnapshot()

    let slashCommands =
      this.sessionSlashCommands.length > 0 ? this.sessionSlashCommands : (probeInit?.commands ?? [])
    let subagents =
      this.sessionSubagents.length > 0 ? this.sessionSubagents : (probeInit?.subagents ?? [])
    let availableOutputStyles =
      this.sessionAvailableOutputStyles.length > 0
        ? this.sessionAvailableOutputStyles
        : (probeInit?.availableOutputStyles ?? [
            'default',
            'Proactive',
            'Concise',
            'Explanatory',
            'Learning',
          ])
    let outputStyle =
      live?.outputStyle ?? binding?.outputStyle ?? probeInit?.outputStyle ?? 'default'
    let tools: readonly string[] = []
    let claudeCodeVersion: string | undefined
    try {
      claudeCodeVersion = this.deps.runtimeManager.loadSdkManifest().manifest.version
    } catch {
      claudeCodeVersion = undefined
    }
    let mcpServers: SdkMcpServerInfo[] = []
    let contextUsage: ContextUsageSummary | undefined
    let skillsNames = new Set<string>()
    const runtimeActive = live !== undefined && !live.isClosed

    if (live !== undefined && !live.isClosed) {
      const initResult = await live.getInitializationResult()
      const meta = live.getObservedInitMeta()
      if (meta !== undefined) {
        if (meta.claudeCodeVersion !== undefined) {
          claudeCodeVersion = meta.claudeCodeVersion
        }
        tools = meta.tools
        skillsNames = new Set(meta.skills)
        if (meta.outputStyle !== undefined) outputStyle = meta.outputStyle
      }
      if (initResult !== undefined) {
        slashCommands = normalizeSdkSlashCommands(initResult.commands, meta?.terminalSlashCommands)
        subagents = normalizeSdkAgents(initResult.agents)
        availableOutputStyles = [...initResult.available_output_styles]
        if (initResult.output_style) outputStyle = initResult.output_style
      }

      const rawMcps = await live.getMcpServerStatuses()
      mcpServers = rawMcps.map((s) => ({
        name: s.name,
        status: s.status,
        ...(s.error !== undefined ? { error: s.error } : {}),
        ...(s.tools !== undefined ? { toolCount: s.tools.length } : {}),
        ...(s.serverInfo?.version !== undefined ? { serverVersion: s.serverInfo.version } : {}),
      }))

      const rawCtx = await live.getContextUsage('summary')
      if (rawCtx !== undefined) {
        if (binding !== undefined) {
          this.syncNativeRequestContext(binding, rawCtx.maxTokens)
        }
        contextUsage = {
          totalTokens: rawCtx.totalTokens,
          maxTokens: rawCtx.maxTokens,
          rawMaxTokens: rawCtx.rawMaxTokens,
          percentage: rawCtx.percentage,
          model: rawCtx.model,
          categories: rawCtx.categories.map((c) => ({
            ...(c.id !== undefined ? { id: c.id } : {}),
            name: c.name,
            tokens: c.tokens,
            kind: c.isDeferred
              ? 'deferred'
              : c.name.toLowerCase().includes('free')
                ? 'free'
                : c.name.toLowerCase().includes('buffer')
                  ? 'buffer'
                  : 'used',
          })),
        }
      }
    }

    const resolvedMcp = await resolveSessionMcpServers({
      cwd: this.session.header.cwd ?? process.cwd(),
      ...(this.deps.mcpServers !== undefined ? { pluginMcpServers: this.deps.mcpServers } : {}),
      rootCtx: this.deps.rootCtx,
      ...(this.deps.ssrfOptions !== undefined ? { ssrfOptions: this.deps.ssrfOptions } : {}),
      redactor: this.deps.redactor,
    })
    const configuredMcpServers = resolvedMcp.summaries
    const effectiveMcpCount =
      mcpServers.length > 0
        ? mcpServers.length
        : configuredMcpServers.filter((m) => m.forwarded).length

    const enabledSet = this.getEnabledSlashCommandSet()
    const annotatedSlashCommands = slashCommands.map((cmd) => ({
      ...cmd,
      enabledInSlashMenu: FIXED_DSH_CORE_COMMANDS.includes(cmd.name)
        ? true
        : cmd.registeredInDshSlashMenu && enabledSet.has(cmd.name),
    }))
    const skills = annotatedSlashCommands.filter(
      (c) => skillsNames.has(c.name) || c.builtin !== true,
    )

    // Read strictly real token usage accumulated from persisted/live `assistant/message` events.
    // Never fabricate zero or fallback values when no usage was reported.
    const usageStats = this.getAggregatedUsageStats()

    const providerDisplayName =
      binding !== undefined ? this.deps.store.getProvider(binding.providerId)?.name : undefined
    const teamToolSet = new Set(['TeamCreate', 'TeamDelete', 'SendMessage'])
    const teamToolsObserved = tools.filter((name) => teamToolSet.has(name))
    const agentTeamsEnabled = binding?.agentTeamsEnabled === true
    const agentTeams: AgentTeamsStatusSummary = {
      enabled: agentTeamsEnabled,
      ...(agentTeamsEnabled ? { teammateMode: 'in-process' as const } : {}),
      teamToolsObserved,
      nativeSubagentAvailable:
        tools.length === 0 || tools.includes('Agent') || tools.includes('Task'),
    }
    const activeClaudeModelId = binding?.claudeModelId ?? binding?.modelId
    const displayNames =
      binding !== undefined ? resolveBindingModelDisplayNames(this.deps.store, binding) : {}

    return {
      sdkVersion: CLAUDE_SDK_PINNED_VERSION,
      ...(claudeCodeVersion !== undefined ? { claudeCodeVersion } : {}),
      runtimeActive,
      source:
        live !== undefined ? 'live-session' : probeInit !== undefined ? 'sdk-probe' : 'unavailable',
      sessionId: this.id,
      visualStatus: this.getVisualStatus(),
      ...(binding !== undefined ? { sessionSnapshot: binding } : {}),
      ...(providerDisplayName !== undefined ? { providerDisplayName } : {}),
      ...(activeClaudeModelId !== undefined ? { activeClaudeModelId } : {}),
      ...(binding?.actualModelId !== undefined
        ? { activeActualModelId: binding.actualModelId }
        : {}),
      ...(displayNames.actualModelDisplayName !== undefined
        ? { actualModelDisplayName: displayNames.actualModelDisplayName }
        : {}),
      ...(displayNames.subagentModelDisplayName !== undefined
        ? { subagentModelDisplayName: displayNames.subagentModelDisplayName }
        : {}),
      ...(binding !== undefined ? { enable1MContext: binding.enable1MContext === true } : {}),
      outputStyle,
      availableOutputStyles,
      slashCommands: annotatedSlashCommands,
      skills,
      subagents,
      mcpServers,
      configuredMcpServers,
      tools,
      ...(contextUsage !== undefined ? { contextUsage } : {}),
      ...(usageStats !== undefined ? { usageStats } : {}),
      agentTeams,
      checkpointsEnabled: live?.checkpointsEnabled ?? binding?.enableFileCheckpointing !== false,
      checkpoints: [...this.sessionCheckpoints].reverse(),
      activeTasks: [...this.activeTasks.values()].reverse(),
      capabilities: buildCapabilityRows({
        slashCommandsCount: slashCommands.length,
        skillsCount: skills.length,
        subagentsCount: subagents.length,
        mcpServersCount: effectiveMcpCount,
        toolsCount: tools.length,
        checkpointsEnabled: live?.checkpointsEnabled ?? binding?.enableFileCheckpointing !== false,
        outputStyle,
        activeClaudeModelId,
        enable1MContext: binding?.enable1MContext === true,
        hasLiveSession: runtimeActive,
      }),
    }
  }

  async reconnectMcpServer(serverName: string): Promise<void> {
    const live = this.deps.runtimePool.get(this.id) ?? this.activeRuntime
    if (live === undefined || live.isClosed) {
      throw new Error('当前会话尚未启动活跃 Claude Runtime，请先发送一条消息后再操作 MCP。')
    }
    await live.reconnectMcpServer(serverName)
  }

  async toggleMcpServer(serverName: string, enabled: boolean): Promise<void> {
    const live = this.deps.runtimePool.get(this.id) ?? this.activeRuntime
    if (live === undefined || live.isClosed) {
      throw new Error('当前会话尚未启动活跃 Claude Runtime，请先发送一条消息后再操作 MCP。')
    }
    await live.toggleMcpServer(serverName, enabled)
  }

  async rewindFiles(userMessageId: string, dryRun = false) {
    const live = this.deps.runtimePool.get(this.id) ?? this.activeRuntime
    if (live === undefined || live.isClosed) {
      throw new Error('当前会话尚未启动活跃 Claude Runtime，无法执行文件检查点回退。')
    }
    return live.rewindFiles(userMessageId, { dryRun })
  }

  async stopTask(taskId: string): Promise<void> {
    const live = this.deps.runtimePool.get(this.id) ?? this.activeRuntime
    if (live === undefined || live.isClosed) {
      throw new Error('当前会话尚未启动活跃 Claude Runtime，无法停止后台任务。')
    }
    await live.stopTask(taskId)
    const existing = this.activeTasks.get(taskId)
    if (existing !== undefined) {
      this.activeTasks.set(taskId, {
        ...existing,
        status: 'stopped',
        updatedAt: new Date().toISOString(),
      })
    }
  }

  async disposeRuntime(): Promise<void> {
    this.disposed = true
    this.disposePermissionSync?.()
    this.disposePermissionSync = undefined
    const handle = this.commandInjectionHandle
    this.commandInjectionHandle = undefined
    if (typeof handle === 'function') {
      handle()
    } else if (handle !== undefined && typeof handle.dispose === 'function') {
      handle.dispose()
    }
    this.cancel({ kind: 'disposed' }, { keepInbox: true })
    await this.whenIdle()
    await this.deps.runtimePool.closeSession(this.id)
    this.activeRuntime = undefined
  }

  private wakeDriver(): void {
    if (this.disposed || this.currentStatus === 'running' || this.inMaintenance) return
    if (!this.inbox.hasPending) return

    this.setStatus('running')
    this.activityPromise = this.drainTurns().finally(() => {
      this.waitingForUserInput = false
      this.compacting = false
      this.steerInterruptPending = false
      const shouldRewake = this.wakeAfterCancel
      this.wakeAfterCancel = false
      this.setStatus('idle')
      if (shouldRewake && !this.disposed && this.inbox.hasPending) {
        this.wakeDriver()
      }
    })
  }

  private async drainTurns(): Promise<void> {
    while (!this.disposed && this.inbox.hasPending) {
      const turnNumber = this.lastTurn + 1
      this.lastTurn = turnNumber
      const abort = new AbortController()
      this.activeAbort = abort
      this.activeCancelCause = undefined
      this.steerInterruptPending = false
      this.wakeAfterCancel = false
      this.lastTurnInterrupted = false

      // Steered (`next-step`) messages take priority without swallowing ordinary queued
      // (`next-turn`) messages so QueueDock entries stay intact until it is their turn.
      const claimTarget: InboxTarget = this.inbox.nextStep.length > 0 ? 'next-step' : 'next-turn'
      const claimed = this.inbox.claim(claimTarget, turnNumber)
      if (claimed.length === 0) continue

      this.lastUserTurnPreview = summarizeUserMessagesPreview(claimed)

      const binding = await this.getOrCreateBinding()
      const isTurnInterrupted = (): boolean =>
        this.steerInterruptPending || this.activeCancelCause !== undefined || abort.signal.aborted
      const bridge = new ClaudeTurnEventBridge({
        session: this.session,
        dispatch: this.dispatch,
        turn: turnNumber,
        providerId: binding.providerId,
        modelId: binding.claudeModelId ?? binding.modelId,
        redactor: this.deps.redactor,
        nextRevision: () => {
          this.streamRevision += 1
          return this.streamRevision
        },
        nextAttemptId: () => {
          this.attemptCounter += 1
          return brandString<LlmAttemptId>(
            `claude-attempt-${this.id}-${String(this.attemptCounter)}`,
          )
        },
        isInterrupted: isTurnInterrupted,
      })

      bridge.beginTurn(claimed)

      let shouldStopAfterCancel = false
      try {
        const runtime = await this.ensureLiveRuntime(binding)
        this.activeRuntime = runtime
        this.syncNativeRequestContext(binding)

        const attachments = (this.deps.rootCtx as unknown as { get(k: string): unknown }).get(
          'attachments',
        ) as DshAttachmentStoreLike | undefined
        const contentParts = await convertUserMessagesToSdkContent(claimed, attachments)
        const result = await runtime.runTurn(contentParts, {
          onMessage: (sdkMessage) => {
            bridge.handleSdkMessage(sdkMessage)
          },
          signal: abort.signal,
        })

        const interrupted = result.interrupted || isTurnInterrupted()

        // Refresh DSH native ContextMeter denominator on non-interrupted turns
        // (skip on interrupted turns so steered follow-up turns start without extra RPC latency).
        if (!interrupted) {
          const postTurnCtx = await runtime.getContextUsage('summary').catch(() => undefined)
          if (postTurnCtx !== undefined) {
            this.syncNativeRequestContext(binding, postTurnCtx.maxTokens)
          }
        }

        // Persist discovered Claude SDK session ID immediately without clobbering
        // permissionMode transitions or immutable creation snapshot fields.
        if (result.claudeSessionId !== undefined) {
          const latest = await this.getOrCreateBinding()
          if (result.claudeSessionId !== latest.claudeSessionId) {
            await this.deps.store.upsertSessionBinding({
              ...latest,
              claudeSessionId: result.claudeSessionId,
              updatedAt: new Date().toISOString(),
            })
          }
        }

        const cancelCause = this.getActiveCancelCause()
        shouldStopAfterCancel = cancelCause !== undefined && !this.wakeAfterCancel
        if (interrupted) {
          this.lastTurnInterrupted = true
          const reason: TurnEndReason = {
            kind: 'aborted',
            reason: cancelCause ?? { kind: 'user' },
          }
          bridge.finishTurn(reason)
        } else if (result.isError) {
          bridge.finishTurn({
            kind: 'error',
            error: {
              message: `Claude Agent 回合执行失败（${result.terminalSubtype ?? 'error'}）。`,
              code: 'CLAUDE_SDK_TURN_ERROR',
            },
          })
        } else {
          bridge.finishTurn({ kind: 'completed' })
        }
      } catch (error) {
        if (
          this.activeRuntime?.isClosed === true ||
          this.deps.runtimePool.get(this.id)?.isClosed === true
        ) {
          await this.deps.runtimePool.closeSession(this.id).catch(() => undefined)
          this.activeRuntime = undefined
        }
        const safeErr = this.deps.redactor.redactError(error)
        const cancelCause = this.getActiveCancelCause()
        const interrupted = cancelCause !== undefined || isTurnInterrupted()
        shouldStopAfterCancel = cancelCause !== undefined && !this.wakeAfterCancel
        if (!interrupted) {
          this.dispatch.emit('agent/error', {
            turn: turnNumber,
            step: 1,
            error: safeErr,
          })
        }
        if (interrupted) {
          this.lastTurnInterrupted = true
          bridge.finishTurn({ kind: 'aborted', reason: cancelCause ?? { kind: 'user' } })
        } else {
          bridge.finishTurn({
            kind: 'error',
            error: {
              message: safeErr.message,
              code: 'CLAUDE_SDK_RUNTIME_ERROR',
            },
          })
        }
      } finally {
        this.waitingForUserInput = false
        this.steerInterruptPending = false
        if (this.activeAbort === abort) {
          this.activeAbort = undefined
          this.activeCancelCause = undefined
        }
      }

      if (shouldStopAfterCancel) {
        break
      }
    }
  }

  /**
   * Append official DSH `request/context` event when a verified positive `contextWindow`
   * is known (Strategy A: prefer live SDK `getContextUsage('summary').maxTokens`, or
   * explicit provider catalog `contextWindow` metadata; never fabricate a 200K guess).
   * Enables DSH's native `ContextMeter` ring directly in the composer footer.
   */
  private syncNativeRequestContext(
    binding: SessionClaudeBinding,
    observedMaxTokens?: number,
  ): void {
    const effectiveModel = binding.actualModelId ?? binding.claudeModelId ?? binding.modelId
    let contextWindow: number | undefined
    if (
      typeof observedMaxTokens === 'number' &&
      Number.isInteger(observedMaxTokens) &&
      observedMaxTokens > 0
    ) {
      contextWindow = observedMaxTokens
    } else {
      const cached = this.deps.store.getCatalogCache(binding.providerId)
      const matched = cached?.models.find(
        (m) => m.id === effectiveModel || m.id === binding.actualModelId,
      )
      if (
        matched?.maxContextTokens !== undefined &&
        Number.isInteger(matched.maxContextTokens) &&
        matched.maxContextTokens > 0
      ) {
        contextWindow = matched.maxContextTokens
      }
    }

    if (contextWindow === undefined) return
    const previous = this.session.requestContext()
    if (
      previous?.provider === binding.providerId &&
      previous.model === effectiveModel &&
      previous.contextWindow === contextWindow
    ) {
      return
    }
    try {
      this.session.append('request/context', {
        provider: binding.providerId,
        model: effectiveModel,
        contextWindow,
      })
    } catch {
      // Non-fatal: session may already be closing or read-only
    }
  }

  private async ensureLiveRuntime(binding: SessionClaudeBinding): Promise<ClaudeRuntimeSession> {
    const existing = this.deps.runtimePool.get(this.id)
    if (existing !== undefined && existing.providerId === binding.providerId) {
      return existing
    }

    const provider = this.deps.providers.getProviderRecord(binding.providerId)
    if (provider === undefined) {
      throw new Error(
        `当前会话绑定的供应商 "${binding.providerId}" 不存在或已被删除，无法静默切换到其他供应商。请在「设置 → Claude Code」恢复该供应商或新建会话。`,
      )
    }
    if (!provider.enabled) {
      throw new Error(
        `当前会话绑定的供应商 "${provider.name}"（${provider.id}）已被禁用，无法静默切换到其他供应商。请在「设置 → Claude Code」重新启用该供应商或新建会话。`,
      )
    }
    if (provider.apiProtocol !== undefined && provider.apiProtocol !== 'anthropic-messages') {
      throw new Error(
        `当前供应商 "${provider.name}"（${provider.id}）配置的协议类型为 "${provider.apiProtocol}"，而 Claude Agent SDK 仅原生支持 Anthropic Messages API（anthropic-messages）。本插件不模拟或伪装 OpenAI 协议直连，请更换支持 Anthropic Messages 协议的端点或选择其他供应商。`,
      )
    }

    // Strict session snapshot replay: use the snapshot's own baseUrl, providerKind,
    // claudeModelId, modelOverrides, and enable1MContext rather than reading later global edits.
    const effectiveBaseUrl = binding.baseUrl?.trim() || provider.baseUrl.trim()
    if (effectiveBaseUrl.length === 0) {
      throw new Error(
        `供应商 "${provider.name}" 尚未配置有效的 API Base URL，请先在 Claude 插件设置中完善配置。`,
      )
    }

    const effectiveKind = binding.providerKind ?? provider.kind
    const effectiveClaudeModelId = assertValidFullClaudeModelId(
      binding.claudeModelId ?? binding.modelId,
    )

    // For non-DeepSeek providers, require an explicit user-configured actual target model
    const effectiveModelOverrides =
      effectiveKind === 'deepseek' ? undefined : binding.modelOverrides
    if (
      effectiveKind !== 'deepseek' &&
      (effectiveModelOverrides === undefined ||
        effectiveModelOverrides[effectiveClaudeModelId] === undefined)
    ) {
      throw new Error(
        `供应商 "${provider.name}" 尚未为模型身份 "${effectiveClaudeModelId}" 配置手动映射（modelOverrides）。请在 Claude 插件设置中手动选择实际模型并保存后再新建会话。`,
      )
    }

    const apiKey = await this.deps.credentials.resolveProviderSecret(provider.id)
    if (apiKey === undefined) {
      throw new Error(
        `供应商 "${provider.name}"（${provider.id}）尚未配置 API Key。请在设置 -> Claude Code 中填写 API Key。`,
      )
    }

    const verifiedRuntime = await this.deps.runtimeManager.ensureVerifiedRuntime()
    const claudeConfigDir = this.deps.runtimeManager.ensureSessionConfigDir(this.id)
    const cwd = this.session.header.cwd ?? process.cwd()

    const agents = this.deps.adapter.getAgents()
    if (agents === undefined) {
      throw new Error('DSH AgentRegistry 不可用。')
    }

    const userQuestions = this.deps.adapter.getUserQuestions()
    const approval = (this.deps.rootCtx as unknown as { get(k: string): unknown }).get(
      'approval',
    ) as ApprovalService | undefined

    const rawCanUseTool = createClaudeCanUseToolBridge({
      agent: this,
      agents,
      ...(userQuestions !== undefined ? { userQuestions } : {}),
      ...(approval !== undefined ? { approval } : {}),
      redactor: this.deps.redactor,
      claudeConfigDir,
      getResumeExecutionMode: () => this.prePlanPermissionMode,
      onPlanApproved: async (nextMode) => {
        await this.recordObservedPermissionMode(nextMode)
      },
      onPlanModeEntered: async () => {
        await this.recordObservedPermissionMode('plan')
      },
    })

    const canUseTool: typeof rawCanUseTool = async (toolName, input, options) => {
      this.waitingForUserInput = true
      const turnSignal = this.activeAbort?.signal
      const combinedSignal =
        turnSignal !== undefined ? AbortSignal.any([options.signal, turnSignal]) : options.signal
      try {
        return await rawCanUseTool(toolName, input, {
          ...options,
          signal: combinedSignal,
        })
      } finally {
        this.waitingForUserInput = false
      }
    }

    const resolvedMcp = await resolveSessionMcpServers({
      cwd,
      ...(this.deps.mcpServers !== undefined ? { pluginMcpServers: this.deps.mcpServers } : {}),
      rootCtx: this.deps.rootCtx,
      ...(this.deps.ssrfOptions !== undefined ? { ssrfOptions: this.deps.ssrfOptions } : {}),
      redactor: this.deps.redactor,
    })
    const mcpServers =
      Object.keys(resolvedMcp.sdkMcpServers).length > 0 ? resolvedMcp.sdkMcpServers : undefined

    const knownClaudeModelIds = this.deps.claudeModels?.getCachedSnapshot().models.map((m) => m.id)
    const subagentRouting = resolveSubagentRouting({
      providerKind: effectiveKind,
      mainClaudeModelId: effectiveClaudeModelId,
      ...(binding.actualModelId !== undefined ? { mainActualModelId: binding.actualModelId } : {}),
      ...(binding.subagentModel !== undefined ? { subagentModel: binding.subagentModel } : {}),
      ...(effectiveModelOverrides !== undefined
        ? { baseModelOverrides: effectiveModelOverrides }
        : {}),
      ...(knownClaudeModelIds !== undefined ? { knownClaudeModelIds } : {}),
    })

    return this.deps.runtimePool.openSession({
      dshSessionId: this.id,
      providerId: provider.id,
      providerKind: effectiveKind,
      baseUrl: effectiveBaseUrl,
      apiKey,
      authHeaderMode: provider.authHeaderMode,
      modelId: effectiveClaudeModelId,
      subagentModelId: subagentRouting.subagentClaudeModelId,
      ...(subagentRouting.runtimeModelOverrides !== undefined
        ? { modelOverrides: subagentRouting.runtimeModelOverrides }
        : {}),
      enable1MContext: binding.enable1MContext === true,
      enableFileCheckpointing: binding.enableFileCheckpointing !== false,
      ...(binding.outputStyle !== undefined ? { outputStyle: binding.outputStyle } : {}),
      cwd,
      claudeConfigDir,
      executablePath: verifiedRuntime.binaryPath,
      permissionMode: binding.permissionMode,
      ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
      ...(binding.thinkingMode !== undefined ? { thinkingMode: binding.thinkingMode } : {}),
      ...(provider.disableAdaptiveThinking !== undefined
        ? { disableAdaptiveThinking: provider.disableAdaptiveThinking }
        : {}),
      ...(binding.agentTeamsEnabled !== undefined
        ? { agentTeamsEnabled: binding.agentTeamsEnabled }
        : {}),
      preferChineseThinking: this.deps.store.getPreferences().preferChineseThinking !== false,
      enableFileReferencePrompt: true,
      loadProjectClaudeSettings:
        this.deps.store.getPreferences().loadProjectClaudeSettings !== false,
      allowAutoMemory: this.deps.store.getPreferences().allowAutoMemory === true,
      ...(provider.extraHeaders !== undefined ? { extraHeaders: provider.extraHeaders } : {}),
      ...(binding.claudeSessionId !== undefined
        ? { resumeClaudeSessionId: binding.claudeSessionId }
        : {}),
      canUseTool,
      ...(mcpServers !== undefined && Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
      redactor: this.deps.redactor,
      onSessionIdDiscovered: (discoveredId) => {
        void this.getOrCreateBinding()
          .then((latest) =>
            this.deps.store.upsertSessionBinding({
              ...latest,
              claudeSessionId: discoveredId,
              updatedAt: new Date().toISOString(),
            }),
          )
          .catch(() => undefined)
      },
      onPermissionModeObserved: (observedMode) => {
        void this.recordObservedPermissionMode(observedMode).catch(() => undefined)
      },
      onCompactingChanged: (isCompacting) => {
        this.compacting = isCompacting
      },
      onTaskEvent: (taskEvent) => {
        this.recordTaskEvent(taskEvent)
      },
      onUserMessageUuidObserved: (uuid) => {
        this.recordCheckpointUuid(uuid)
      },
      onInitObserved: (initResult, meta) => {
        if (initResult !== undefined) {
          this.deps.claudeModels?.ingestLiveInitialization(initResult, meta.terminalSlashCommands)
          const normalizedCmds = normalizeSdkSlashCommands(
            initResult.commands,
            meta.terminalSlashCommands,
          )
          this.sessionSubagents = normalizeSdkAgents(initResult.agents)
          this.sessionAvailableOutputStyles = [...initResult.available_output_styles]
          this.syncDynamicSlashCommands(normalizedCmds)
        }
      },
    })
  }
}

const fallbackPlanProjectionSchema = z.object({
  active: z.boolean(),
  pending: z.boolean(),
})

/**
 * Minimal fallback `plan` projection registered ONLY when the host has not
 * already registered one (e.g. minimal/headless tests). On full DSH web-app,
 * built-in presets already register the official `plan` projection and this
 * fallback is skipped so there is zero version collision between 0.2.2 and 0.2.3.
 */
const claudeFallbackPlanProjection = {
  key: 'plan',
  stateVersion: 1,
  stateSchema: z.object({ active: z.boolean() }),
  init: () => ({ active: false }),
  apply(state: { active: boolean }, event: { type: string; data: unknown }) {
    if (event.type === 'plan/mode') {
      const active = (event.data as { active?: unknown }).active
      if (typeof active === 'boolean') return { active }
    }
    return state
  },
  wire: {
    viewSchema: fallbackPlanProjectionSchema,
    view: (state: { active: boolean }) => ({ active: state.active, pending: false }),
  },
}

/**
 * Concrete `ClaudeAgentDelegate` plugged into `CompositeAgentFactory`.
 * Owns projection handles, persistence open/repair, publication transactions,
 * `/plan` + full dynamic SDK Slash Command registration, new-session creation for
 * provider switching, and live `ClaudeSdkAgent` tracking.
 */
export class ClaudeSdkAgentDelegate implements ClaudeAgentDelegate {
  private readonly deps: ClaudeAgentRuntimeDeps
  private modelProjectionHandle: ProjectionHandle<ModelSelectionProjectionState> | undefined
  private inboxProjectionHandle: ProjectionHandle<ClaudeInboxProjectionState> | undefined
  private fallbackPlanProjectionHandle: ProjectionHandle<{ active: boolean }> | undefined
  private unregisterPlanCommand: (() => void) | undefined
  private unsubscribeInitCatalog: (() => void) | undefined
  private readonly liveAgents = new Map<
    SessionId,
    { agent: ClaudeSdkAgent; dispose: () => Promise<void> }
  >()

  constructor(deps: ClaudeAgentRuntimeDeps) {
    this.deps = deps
  }

  async init(): Promise<void> {
    const projections = this.deps.adapter.getSessionProjections()
    if (projections === undefined) {
      throw new Error('SessionProjectionRegistry 不可用。')
    }
    this.modelProjectionHandle = await projections.register(modelSelectionProjectionDefinition)
    this.inboxProjectionHandle = await projections.register(claudeInboxProjectionDefinition)

    // Register fallback `plan` projection only if host hasn't already registered `plan`.
    try {
      const existing = (projections as unknown as { has?(key: string): boolean }).has?.('plan')
      if (existing !== true) {
        this.fallbackPlanProjectionHandle = await (
          projections as unknown as {
            register(def: unknown): Promise<ProjectionHandle<{ active: boolean }>>
          }
        ).register(claudeFallbackPlanProjection)
      }
    } catch {
      this.fallbackPlanProjectionHandle = undefined
    }

    // Bridge DSH `/plan` command (and composer `+ -> Plan` / Plan chip `/plan off`)
    // directly to Claude Agent SDK's native Plan Mode without injecting DSH plan prompts.
    this.registerClaudePlanCommand()

    // Whenever the SDK initialization probe or any session discovers live Slash Commands,
    // push the full unfiltered command set into all active Claude sessions.
    if (this.deps.claudeModels !== undefined) {
      this.unsubscribeInitCatalog = this.deps.claudeModels.onInitSnapshotUpdated((snapshot) => {
        for (const entry of this.liveAgents.values()) {
          entry.agent.syncDynamicSlashCommands(snapshot.commands)
        }
      })
    }
  }

  private registerClaudePlanCommand(): void {
    const rootCtx = this.deps.rootCtx
    const attach = (commands: CommandRegistrationService): (() => void) =>
      commands.register({
        definitionId: '@deepseek-ai/dsh-plan-mode',
        name: 'plan',
        description: '进入或退出计划模式',
        input: { hint: '[off|任务描述]', attachments: true },
        handler: async ({ agent, rawInput, attachments }) => {
          const message = rawInput.trim()
          if (message === 'off' && attachments.length > 0) {
            return { kind: 'error', text: '/plan off 不能附带附件。' }
          }

          if (agent instanceof ClaudeSdkAgent) {
            if (message === 'off') {
              await agent.exitPlanMode()
              return { kind: 'success', text: '已退出 Claude Code 原生 Plan Mode。' }
            }
            await agent.enterPlanMode()
            if (message.length > 0 || attachments.length > 0) {
              agent.steer(
                createUserMessage({
                  content: [
                    ...(attachments as readonly never[]),
                    ...(message.length > 0 ? [{ type: 'text' as const, text: message }] : []),
                  ],
                  source: { kind: 'user' },
                }),
              )
            }
            return {
              kind: 'success',
              text: '已进入 Claude Code 原生 Plan Mode（输入 /plan off 可退出）。',
            }
          }

          // Dual-track fallback: delegate non-Claude agents to host planMode if mounted.
          const nativePlanMode = (rootCtx as unknown as { get(k: string): unknown }).get(
            'planMode',
          ) as { set?(target: Agent, active: boolean): string } | undefined
          if (nativePlanMode?.set !== undefined) {
            if (message === 'off') {
              nativePlanMode.set(agent, false)
              return { kind: 'success', text: '已关闭规划模式。' }
            }
            nativePlanMode.set(agent, true)
            if (message.length > 0 || attachments.length > 0) {
              agent.steer(
                createUserMessage({
                  content: [
                    ...(attachments as readonly never[]),
                    ...(message.length > 0 ? [{ type: 'text' as const, text: message }] : []),
                  ],
                  source: { kind: 'user' },
                }),
              )
            }
            return { kind: 'success', text: '已开启规划模式（输入 /plan off 可退出）。' }
          }

          return { kind: 'error', text: '当前会话不可用 Plan Mode。' }
        },
      })

    const immediate = (rootCtx as unknown as { get(k: string): unknown }).get('commands') as
      | CommandRegistrationService
      | undefined
    if (immediate !== undefined && typeof immediate.register === 'function') {
      try {
        this.unregisterPlanCommand = attach(immediate)
      } catch {
        // Ignore if a command with the same name is already registered on this scope.
      }
      return
    }

    const injectable = rootCtx as unknown as {
      inject?: (deps: readonly string[], cb: (child: Context) => void) => () => void
    }
    if (typeof injectable.inject === 'function') {
      const disposeInject = injectable.inject(['commands'], (commandCtx) => {
        const svc = (commandCtx as unknown as { get(k: string): unknown }).get('commands') as
          | CommandRegistrationService
          | undefined
        if (svc !== undefined && typeof svc.register === 'function') {
          try {
            const disposeCmd = attach(svc)
            commandCtx.effect(() => disposeCmd)
          } catch {
            // Ignore duplicate registration on same scope.
          }
        }
      })
      this.unregisterPlanCommand = disposeInject
    }
  }

  getLiveClaudeAgent(sessionId: string): ClaudeSdkAgent | undefined {
    return this.liveAgents.get(sessionId as SessionId)?.agent
  }

  /**
   * Create a brand-new Claude Session bound to the selected provider's creation snapshot.
   * Used as the default path when switching Providers (rather than migrating old sessions).
   */
  async createNewSessionForProvider(options: {
    readonly providerId: string
    readonly claudeModelId?: string
    readonly actualModelId?: string
    readonly enable1MContext?: boolean
    readonly enableFileCheckpointing?: boolean
    readonly effort?: EffortLevel
    readonly thinkingMode?: ThinkingMode
    readonly permissionMode?: PermissionModeId
    readonly outputStyle?: string
    readonly agentTeamsEnabled?: boolean
    readonly cwd?: string
  }): Promise<{ readonly sessionId: string; readonly binding: SessionClaudeBinding }> {
    const provider = this.deps.providers.getProviderRecord(options.providerId)
    if (provider === undefined) {
      throw new Error(`未找到供应商 "${options.providerId}"。`)
    }
    const agents = this.deps.adapter.getAgents()
    if (agents === undefined) {
      throw new Error('DSH AgentRegistry 不可用，无法创建新会话。')
    }

    const prefs = this.deps.store.getPreferences()
    const effectivePermissionMode = options.permissionMode ?? prefs.defaultPermissionMode
    const effectiveOutputStyle = options.outputStyle ?? prefs.defaultOutputStyle
    const effectiveEnable1M = options.enable1MContext ?? prefs.defaultEnable1MContext
    const effectiveCheckpoints =
      options.enableFileCheckpointing ?? prefs.defaultEnableFileCheckpointing
    const effectiveAgentTeams = options.agentTeamsEnabled ?? prefs.defaultAgentTeamsEnabled

    const sessionId = brandString<SessionId>(randomUUID())
    const snapshot = createSessionSnapshotFromProvider(sessionId, provider, {
      ...(options.claudeModelId !== undefined ? { claudeModelId: options.claudeModelId } : {}),
      ...(options.actualModelId !== undefined ? { actualModelId: options.actualModelId } : {}),
      ...(effectiveEnable1M !== undefined ? { enable1MContext: effectiveEnable1M } : {}),
      ...(effectiveCheckpoints !== undefined
        ? { enableFileCheckpointing: effectiveCheckpoints }
        : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      ...(options.thinkingMode !== undefined ? { thinkingMode: options.thinkingMode } : {}),
      ...(effectivePermissionMode !== undefined ? { permissionMode: effectivePermissionMode } : {}),
      ...(effectiveOutputStyle !== undefined ? { outputStyle: effectiveOutputStyle } : {}),
      ...(effectiveAgentTeams !== undefined ? { agentTeamsEnabled: effectiveAgentTeams } : {}),
    })
    await this.deps.store.upsertSessionBinding(snapshot)

    await agents.create({
      sessionId,
      meta: {
        agentPreset: CLAUDE_PRESET_ID,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
    } as CreateAgentOptions)

    return { sessionId, binding: snapshot }
  }

  /**
   * Re-apply the user's `enabledSlashCommands` toggle list across all live Claude sessions immediately.
   */
  refreshSlashCommandsForAllSessions(): void {
    for (const entry of this.liveAgents.values()) {
      entry.agent.refreshDynamicSlashCommands()
    }
  }

  /**
   * Resolve discovered MCP server summaries across DSH Connectors, workspace `.mcp.json`,
   * and plugin configuration (used for inactive session snapshots and global status).
   */
  async resolveConfiguredMcpServers(cwd?: string): Promise<readonly ConfiguredMcpServerSummary[]> {
    const resolved = await resolveSessionMcpServers({
      ...(cwd !== undefined ? { cwd } : {}),
      ...(this.deps.mcpServers !== undefined ? { pluginMcpServers: this.deps.mcpServers } : {}),
      rootCtx: this.deps.rootCtx,
      ...(this.deps.ssrfOptions !== undefined ? { ssrfOptions: this.deps.ssrfOptions } : {}),
      redactor: this.deps.redactor,
    })
    return resolved.summaries
  }

  /**
   * Build global Claude Code capability discovery snapshot (before a specific session is selected).
   */
  getGlobalCapabilitiesSnapshot(): ClaudeCapabilitiesSnapshot {
    const probeInit = this.deps.claudeModels?.getCachedInitSnapshot()
    let bundledCliVersion: string | undefined
    try {
      bundledCliVersion = this.deps.runtimeManager.loadSdkManifest().manifest.version
    } catch {
      bundledCliVersion = undefined
    }
    const enabledSet = new Set(
      this.deps.store.getPreferences().enabledSlashCommands ?? DEFAULT_ENABLED_SLASH_COMMANDS,
    )
    const slashCommands = (probeInit?.commands ?? []).map((cmd) => ({
      ...cmd,
      enabledInSlashMenu: FIXED_DSH_CORE_COMMANDS.includes(cmd.name)
        ? true
        : cmd.registeredInDshSlashMenu && enabledSet.has(cmd.name),
    }))
    const subagents = probeInit?.subagents ?? []
    const availableOutputStyles = probeInit?.availableOutputStyles ?? [
      'default',
      'Proactive',
      'Concise',
      'Explanatory',
      'Learning',
    ]
    const outputStyle = probeInit?.outputStyle ?? 'default'

    return {
      sdkVersion: CLAUDE_SDK_PINNED_VERSION,
      ...(bundledCliVersion !== undefined ? { claudeCodeVersion: bundledCliVersion } : {}),
      runtimeActive: false,
      source: probeInit !== undefined ? 'sdk-probe' : 'unavailable',
      visualStatus: 'idle',
      outputStyle,
      availableOutputStyles,
      slashCommands,
      skills: slashCommands.filter((c) => c.builtin !== true),
      subagents,
      mcpServers: [],
      tools: [],
      checkpointsEnabled: true,
      capabilities: buildCapabilityRows({
        slashCommandsCount: slashCommands.length,
        skillsCount: slashCommands.filter((c) => c.builtin !== true).length,
        subagentsCount: subagents.length,
        mcpServersCount: 0,
        toolsCount: 0,
        checkpointsEnabled: true,
        outputStyle,
        activeClaudeModelId: undefined,
        enable1MContext: undefined,
        hasLiveSession: false,
      }),
    }
  }

  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const sessions = this.deps.adapter.getSessions()
    if (sessions === undefined) {
      throw new Error('SessionStore 不可用。')
    }

    const preparation = SessionPreparation.create(
      sessions.prepare(options.sessionId, {
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.meta !== undefined ? { meta: options.meta } : {}),
        ...(options.inheritedEventCount !== undefined
          ? { inheritedEventCount: options.inheritedEventCount }
          : {}),
      }),
    )

    try {
      const persistence = this.deps.adapter.getSessionPersistence()
      let handle: SessionHandle | undefined
      if (persistence !== undefined) {
        handle = await persistence.create(preparation.session.header, {
          inheritedEventCount: preparation.session.inheritedEventCount,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })
      }
      return await this.initializeClaudeAgent(ownerCtx, {
        session: preparation.session,
        storedHandle: handle,
        agentOptions: options.agentOptions ?? {},
        source: 'startup',
        ...(options.setup !== undefined ? { setup: options.setup } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
    } finally {
      preparation[Symbol.dispose]()
    }
  }

  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessions = this.deps.adapter.getSessions()
    const persistence = this.deps.adapter.getSessionPersistence()
    if (sessions === undefined || persistence === undefined) {
      throw new Error(`无法恢复 Claude 会话 "${options.resumeSessionId}"：未配置会话持久化服务。`)
    }

    const handle = await persistence.open(options.resumeSessionId, 'write', {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    let ownedByAgent = false
    try {
      const coldRead = await handle.read(0, undefined, {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
      const persisted = coldRead.events
      const closers = interruptedTurnClosers(persisted)
      if (closers.length > 0) {
        await handle.append(closers)
      }
      const preparation = SessionPreparation.create(
        sessions.prepare(options.resumeSessionId, {
          seed: [...persisted, ...closers],
          meta: structuredClone(handle.header),
          inheritedEventCount: handle.inheritedEventCount,
          eventState: coldRead.eventState,
        }),
      )
      try {
        ownedByAgent = true
        return await this.initializeClaudeAgent(ownerCtx, {
          session: preparation.session,
          storedHandle: handle,
          agentOptions: options.agentOptions ?? {},
          source: 'resume',
          initialEvents: persisted,
          ...(options.setup !== undefined ? { setup: options.setup } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })
      } finally {
        preparation[Symbol.dispose]()
      }
    } finally {
      if (!ownedByAgent) {
        await handle.close().catch(() => undefined)
      }
    }
  }

  async dispose(): Promise<void> {
    this.unsubscribeInitCatalog?.()
    this.unsubscribeInitCatalog = undefined
    this.unregisterPlanCommand?.()
    this.unregisterPlanCommand = undefined
    const entries = [...this.liveAgents.values()]
    this.liveAgents.clear()
    await Promise.allSettled(entries.map((entry) => entry.dispose()))
    await this.deps.runtimePool.disposeAll()
    await this.fallbackPlanProjectionHandle?.dispose()
    await this.modelProjectionHandle?.dispose()
    await this.inboxProjectionHandle?.dispose()
    this.fallbackPlanProjectionHandle = undefined
    this.modelProjectionHandle = undefined
    this.inboxProjectionHandle = undefined
  }

  private async initializeClaudeAgent(
    ownerCtx: Context,
    init: {
      readonly session: Session
      readonly storedHandle?: SessionHandle | undefined
      readonly agentOptions: AgentOptions
      readonly source: SessionStartSource
      readonly initialEvents?: readonly SessionEvent[]
      readonly setup?: CreateAgentOptions['setup']
      readonly signal?: AbortSignal
    },
  ): Promise<AgentHandle> {
    const agents = this.deps.adapter.getAgents()
    const sessions = this.deps.adapter.getSessions()
    if (agents === undefined || sessions === undefined) {
      throw new Error('DSH 核心注册表不可用。')
    }
    if (this.modelProjectionHandle === undefined || this.inboxProjectionHandle === undefined) {
      await this.init()
    }
    if (this.modelProjectionHandle === undefined || this.inboxProjectionHandle === undefined) {
      throw new Error('Projection handles 初始化失败。')
    }

    const lastTurn = agents.turnBoundaryOf(init.session).lastTurn
    const agent = new ClaudeSdkAgent(
      this.deps,
      init.session.id,
      init.agentOptions,
      init.session,
      {
        modelSelection: this.modelProjectionHandle.readerFor(init.session),
        inbox: this.inboxProjectionHandle.readerFor(init.session),
      },
      lastTurn,
    )

    if (init.initialEvents !== undefined) {
      for (const ev of init.initialEvents) {
        agent.recordUsageFromEvent(ev)
      }
    }

    // Pre-register all cached SDK Slash Commands immediately on this session's scoped registry
    const cachedInit = this.deps.claudeModels?.getCachedInitSnapshot()
    if (cachedInit !== undefined) {
      agent.syncDynamicSlashCommands(cachedInit.commands)
    }

    // Ensure a creation snapshot exists immediately for newly created sessions
    if (init.source === 'startup') {
      await agent.getOrCreateBinding().catch(() => undefined)
    }

    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposed = false

    const dispose = async (): Promise<void> => {
      if (disposed) return
      disposed = true
      this.liveAgents.delete(agent.id)
      await agent.disposeRuntime()
      await agent.scope.dispose()
      await init.storedHandle?.close().catch(() => undefined)
      detachAgent?.()
      detachSession?.()
    }

    const unfollowOwner = ownerCtx.effect(() => () => {
      void dispose()
    })

    try {
      return await agent.runMaintenance(async () => {
        detachSession = sessions.enter(init.session)
        sessions.announce(init.session)

        const setupCommit = await init.setup?.(agent.ctx, agent)
        setupCommit?.commit()

        detachAgent = agents.enter(agent)
        await agents.announce(agent, init.source, init.signal)

        const fullDispose = async (): Promise<void> => {
          try {
            await dispose()
          } finally {
            await unfollowOwner()
          }
        }
        this.liveAgents.set(agent.id, { agent, dispose: fullDispose })
        return { agent, dispose: fullDispose }
      })
    } catch (error) {
      await dispose().catch(() => undefined)
      await unfollowOwner()
      throw error
    }
  }
}

export function createTransientAttemptId(): LlmAttemptId {
  return brandString<LlmAttemptId>(`claude-${randomUUID()}`)
}
