/**
 * Claude Agent SDK Runtime Engine (`ClaudeRuntimeSession` & `ClaudeRuntimePool`).
 *
 * Architectural invariants:
 * - `@anthropic-ai/claude-agent-sdk` `query()` is the SOLE Agent Runtime for Claude sessions.
 * - Never invokes DSH `ctx.llm`, never reimplements Agent Loop or tool scheduling,
 *   never falls back to global CLI, never mutates global `process.env`.
 * - Preserves real full official Claude model identity inside Claude Code:
 *   - DeepSeek Official: passes the exact full Claude model ID verbatim (NEVER sets `modelOverrides`).
 *   - OpenCode Go & Custom: passes user-saved fixed `modelOverrides` via `options.settings.modelOverrides`.
 * - Supports 1M Context (`${claudeModelId}[1m]` + explicit budget env vars) while keeping Claude identity.
 * - Enforces DeepSeek Thinking/Effort compatibility: never maps Claude `xhigh` to DeepSeek `max`,
 *   never sends invalid `budget_tokens`.
 * - Exposes live SDK capabilities: `initializationResult()`, `getContextUsage()`, `mcpServerStatus()`,
 *   `reconnectMcpServer()`, `toggleMcpServer()`, `rewindFiles()`, `applyFlagSettings()`, `stopTask()`.
 */
import {
  query,
  type CanUseTool,
  type McpServerConfig,
  type McpServerStatus,
  type Options,
  type PermissionMode,
  type Query,
  type RewindFilesResult,
  type SDKMessage,
  type SDKUserMessage,
  type Settings,
  type ThinkingConfig,
} from '@anthropic-ai/claude-agent-sdk'

export type SdkInitResult = Awaited<ReturnType<Query['initializationResult']>>
export type SdkContextUsage = Awaited<ReturnType<Query['getContextUsage']>>
import { stripContextSuffix } from '../providers/claude-models.js'
import { buildIsolatedSessionEnv, isOpenCodeEndpoint } from '../security/env-builder.js'
import type { SecretRedactor } from '../security/redactor.js'
import type {
  AuthHeaderMode,
  EffortLevel,
  PermissionModeId,
  ThinkingMode,
} from '../shared/types.js'
import { ManagedProcessSpawner } from './process-spawner.js'

export interface TextContentPart {
  readonly type: 'text'
  readonly text: string
}

export interface ImageContentPart {
  readonly type: 'image'
  readonly source: {
    readonly type: 'base64'
    readonly media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
    readonly data: string
  }
}

export type TurnContentPart = TextContentPart | ImageContentPart

/**
 * Unbounded async FIFO queue feeding multi-turn `SDKUserMessage` inputs into `query()`.
 */
class AsyncUserMessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly buffered: SDKUserMessage[] = []
  private readonly waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = []
  private closed = false

  push(message: SDKUserMessage): void {
    if (this.closed) {
      throw new Error('无法向已关闭的 Claude Agent SDK 输入流推送消息。')
    }
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter({ value: message, done: false })
      return
    }
    this.buffered.push(message)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        const queued = this.buffered.shift()
        if (queued !== undefined) {
          return Promise.resolve({ value: queued, done: false })
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<SDKUserMessage>>((resolveNext) => {
          this.waiters.push(resolveNext)
        })
      },
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

export interface ObservedSdkInitMeta {
  readonly claudeCodeVersion?: string
  readonly model?: string
  readonly outputStyle?: string
  readonly tools: readonly string[]
  readonly slashCommands: readonly string[]
  readonly terminalSlashCommands: readonly string[]
  readonly skills: readonly string[]
  readonly agents: readonly string[]
  readonly mcpServers: readonly { readonly name: string; readonly status: string }[]
}

export interface SdkTaskLifecycleEvent {
  readonly kind: 'started' | 'progress' | 'notification'
  readonly taskId: string
  readonly description?: string
  readonly subagentType?: string
  readonly status?: 'running' | 'completed' | 'failed' | 'stopped'
  readonly toolUses?: number
  readonly totalTokens?: number
  readonly durationMs?: number
  readonly summary?: string
}

export interface ClaudeRuntimeSessionConfig {
  readonly dshSessionId: string
  readonly providerId: string
  readonly providerKind: 'opencode-go' | 'deepseek' | 'generic-anthropic'
  readonly baseUrl: string
  readonly apiKey: string
  readonly authHeaderMode: AuthHeaderMode
  /** Real full official Claude model ID preserved inside Claude Code (e.g. `claude-sonnet-5-5`). */
  readonly modelId: string
  /** Optional canonical full official Claude model ID injected into `CLAUDE_CODE_SUBAGENT_MODEL`. */
  readonly subagentModelId?: string
  /** Optional official `settings.modelOverrides` table (STRICTLY omitted for DeepSeek Official). */
  readonly modelOverrides?: Readonly<Record<string, string>>
  /** Independent `Enable 1M Context` flag for this session snapshot. */
  readonly enable1MContext?: boolean
  /** Enable Claude Code file checkpointing so `rewindFiles()` is available (default true). */
  readonly enableFileCheckpointing?: boolean
  /** Optional output style (e.g. `default`, `Concise`, `Explanatory`, `Learning`, `Proactive`). */
  readonly outputStyle?: string
  readonly cwd: string
  readonly claudeConfigDir: string
  readonly executablePath: string
  readonly permissionMode: PermissionModeId
  readonly effort?: EffortLevel
  readonly thinkingMode?: ThinkingMode
  readonly disableAdaptiveThinking?: boolean
  readonly agentTeamsEnabled?: boolean
  /** Prefer Simplified Chinese for thinking and responses via official SDK `settings.language` + `systemPrompt` preset append. */
  readonly preferChineseThinking?: boolean
  /** Append DSH `@file` path-reference guidance to the Claude Code system prompt preset. */
  readonly enableFileReferencePrompt?: boolean
  /** Load workspace-scoped `.claude/` project settings, CLAUDE.md, skills, and commands (`settingSources: ['project']`; NEVER loads host `~/.claude`). */
  readonly loadProjectClaudeSettings?: boolean
  /** Allow per-session isolated Claude Code auto-memory inside `claudeConfigDir` (default false). */
  readonly allowAutoMemory?: boolean
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly resumeClaudeSessionId?: string
  readonly canUseTool?: CanUseTool
  readonly mcpServers?: Record<string, McpServerConfig>
  readonly redactor?: SecretRedactor
  readonly spawner?: ManagedProcessSpawner
  readonly onSessionIdDiscovered?: (claudeSessionId: string) => void
  readonly onPermissionModeObserved?: (mode: PermissionModeId) => void
  readonly onCompactingChanged?: (compacting: boolean) => void
  readonly onTaskEvent?: (event: SdkTaskLifecycleEvent) => void
  readonly onUserMessageUuidObserved?: (uuid: string) => void
  readonly onInitObserved?: (
    initResult: SdkInitResult | undefined,
    meta: ObservedSdkInitMeta,
  ) => void
  readonly onStderr?: (line: string) => void
  readonly onCloseCleanup?: () => void
}

export const CHINESE_THINKING_PROMPT_APPEND = [
  '# Language & Thinking Preference',
  'Always write both your internal thinking/reasoning AND all user-facing responses in Simplified Chinese (简体中文). Do NOT switch to English in your thinking block for Chinese or general requests, even though system prompts and tool schemas are in English.',
  '',
  '- 思考与回复：思考过程（thinking / reasoning）、分析、规划（Plan）、任务清单与最终回复均请直接使用简体中文（采用中国大陆通用技术术语）。',
  '- 内容保真：代码、标识符、文件路径、CLI 命令、工具参数、正则、配置键名、URL、原始报错与日志必须原样保留；不得仅因中文偏好擅自翻译既有注释、测试、快照或 i18n 资源。',
  '- 检索与覆盖：技术检索与子 Agent 内部协作可使用英文关键词；用户明确指定其他语言（或要求翻译）时，遵循当前任务要求。',
  '',
  'Reminder: Start and complete your thinking block in Simplified Chinese (简体中文).',
].join('\n')

export const DSH_FILE_REFERENCE_PROMPT_APPEND =
  '当用户消息中出现以 `@` 开头的路径引用（例如 `@src/app.ts` 或 `@"path with spaces"`）时，将其视为工作区相对路径或宿主机绝对路径；末尾带 `/` 表示目录，其余表示文件。需要其内容时请先使用 Read/Glob 工具读取，未读取前不得臆测文件内容。'

export interface TurnExecutionCallbacks {
  readonly onMessage: (message: SDKMessage) => void
  readonly onError?: (error: Error) => void
  readonly signal?: AbortSignal
}

export interface TurnExecutionResult {
  readonly claudeSessionId?: string
  readonly terminalSubtype?: string
  readonly isError: boolean
  readonly interrupted: boolean
}

/**
 * Validate and map Thinking configuration without sending invalid `budget_tokens`.
 * - DeepSeek Official supports `thinking: { type: 'enabled' }` (no `budget_tokens`) and `disabled`.
 */
function mapThinkingConfig(
  mode: ThinkingMode | undefined,
  disableAdaptive: boolean | undefined,
): ThinkingConfig | undefined {
  if (mode === 'disabled') {
    return { type: 'disabled' }
  }
  if (mode === 'enabled') {
    return { type: 'enabled' }
  }
  if (mode === 'adaptive') {
    return disableAdaptive === true ? { type: 'enabled' } : { type: 'adaptive' }
  }
  if (disableAdaptive === true) {
    return { type: 'disabled' }
  }
  return undefined
}

/**
 * Enforce DeepSeek Official effort compatibility:
 * DeepSeek supports `low | high | max` and does NOT accept Claude's `xhigh`.
 * NEVER silently remap `xhigh` to `max` — reject explicitly so semantics stay honest.
 */
export function validateProviderEffort(
  providerKind: 'opencode-go' | 'deepseek' | 'generic-anthropic',
  effort: EffortLevel | undefined,
): EffortLevel | undefined {
  if (effort === undefined) return undefined
  if (providerKind === 'deepseek' && effort === 'xhigh') {
    throw new Error(
      'DeepSeek 官方不支持 effort="xhigh"（且禁止将 xhigh 误映射为 max）。请选择 low、high 或 max。',
    )
  }
  return effort
}

/**
 * Format the model string passed to Claude Agent SDK `options.model` / `setModel()`.
 * When `enable1MContext` is true, appends `[1m]` to the canonical full Claude model ID;
 * SDK v0.3.332 preserves Claude identity, enables the 1M context window, and automatically
 * strips `[1m]` from the wire HTTP `body.model` sent to the API endpoint.
 */
export function formatSdkModelArg(claudeModelId: string, enable1MContext: boolean): string {
  const clean = stripContextSuffix(claudeModelId)
  return enable1MContext ? `${clean}[1m]` : clean
}

/**
 * Build the Claude Agent SDK `options.settings` object for one session:
 * - Official `settings.modelOverrides` is strictly ONLY injected for non-DeepSeek providers.
 * - `settings.outputStyle` is forwarded when explicitly configured.
 * - `settings.teammateMode = 'in-process'` is injected whenever DSH Agent Teams is enabled,
 *   ensuring Claude Code runs teammates in-process inside headless/web DSH containers.
 */
export function buildSdkSettings(input: {
  readonly providerKind: 'opencode-go' | 'deepseek' | 'generic-anthropic'
  readonly modelOverrides?: Readonly<Record<string, string>>
  readonly outputStyle?: string
  readonly agentTeamsEnabled?: boolean
  readonly preferChineseThinking?: boolean
}): Settings {
  const sdkSettings: Settings = {}
  if (
    input.providerKind !== 'deepseek' &&
    input.modelOverrides !== undefined &&
    Object.keys(input.modelOverrides).length > 0
  ) {
    sdkSettings.modelOverrides = { ...input.modelOverrides }
  }
  if (input.outputStyle !== undefined && input.outputStyle.trim().length > 0) {
    sdkSettings.outputStyle = input.outputStyle.trim()
  }
  if (input.agentTeamsEnabled === true) {
    sdkSettings.teammateMode = 'in-process'
  }
  if (input.preferChineseThinking === true) {
    sdkSettings.language = 'Chinese'
  }
  return sdkSettings
}

/**
 * Single live Claude Agent SDK runtime instance bound to one DSH Session.
 */
export class ClaudeRuntimeSession {
  readonly dshSessionId: string
  readonly providerId: string
  readonly enable1MContext: boolean
  readonly checkpointsEnabled: boolean
  private currentModelId: string
  private currentPermissionMode: PermissionModeId
  private currentOutputStyle: string | undefined
  private claudeSessionId: string | undefined
  private lastActivityAt: number

  private readonly config: ClaudeRuntimeSessionConfig
  private readonly spawner: ManagedProcessSpawner
  private readonly inputQueue = new AsyncUserMessageQueue()
  private readonly abortController = new AbortController()
  private readonly queryHandle: Query
  private readonly consumerLoop: Promise<void>

  private cachedInitResult: SdkInitResult | undefined
  private observedInitMeta: ObservedSdkInitMeta | undefined

  private closed = false
  private readonly stderrTail: string[] = []
  private activeTurn:
    | {
        readonly callbacks: TurnExecutionCallbacks
        readonly resolve: (result: TurnExecutionResult) => void
        readonly reject: (error: Error) => void
        interrupted: boolean
        interruptRequested: boolean
      }
    | undefined
  private turnChain: Promise<void> = Promise.resolve()

  constructor(config: ClaudeRuntimeSessionConfig) {
    const validatedEffort = validateProviderEffort(config.providerKind, config.effort)

    this.config = config
    this.dshSessionId = config.dshSessionId
    this.providerId = config.providerId
    this.enable1MContext = config.enable1MContext === true
    this.checkpointsEnabled = config.enableFileCheckpointing !== false
    this.currentModelId = stripContextSuffix(config.modelId)
    this.currentPermissionMode = config.permissionMode
    this.currentOutputStyle = config.outputStyle
    this.claudeSessionId = config.resumeClaudeSessionId
    this.lastActivityAt = Date.now()
    this.spawner =
      config.spawner ??
      new ManagedProcessSpawner({
        ...(config.redactor !== undefined ? { redactor: config.redactor } : {}),
        ...(config.onStderr !== undefined ? { onStderr: config.onStderr } : {}),
      })

    const customHeaders: Record<string, string> = {
      ...(config.extraHeaders ?? {}),
    }
    const hasCustomOpenCodeSessionHeader = Object.keys(customHeaders).some(
      (k) => k.toLowerCase() === 'x-opencode-session',
    )
    if (
      !hasCustomOpenCodeSessionHeader &&
      (config.providerKind === 'opencode-go' || isOpenCodeEndpoint(config.baseUrl))
    ) {
      customHeaders['x-opencode-session'] = config.dshSessionId
    }

    const isolatedEnv = buildIsolatedSessionEnv({
      baseUrl: config.baseUrl,
      providerKind: config.providerKind,
      apiKey: config.apiKey,
      authHeaderMode: config.authHeaderMode,
      modelId: this.currentModelId,
      ...(config.subagentModelId !== undefined ? { subagentModelId: config.subagentModelId } : {}),
      claudeConfigDir: config.claudeConfigDir,
      preserveClaudeModelIdentity: true,
      enable1MContext: this.enable1MContext,
      ...(config.disableAdaptiveThinking !== undefined
        ? { disableAdaptiveThinking: config.disableAdaptiveThinking }
        : {}),
      ...(config.agentTeamsEnabled !== undefined
        ? { agentTeamsEnabled: config.agentTeamsEnabled }
        : {}),
      ...(config.allowAutoMemory !== undefined ? { allowAutoMemory: config.allowAutoMemory } : {}),
      ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
    })

    const thinking = mapThinkingConfig(config.thinkingMode, config.disableAdaptiveThinking)

    const sdkSettings = buildSdkSettings({
      providerKind: config.providerKind,
      ...(config.modelOverrides !== undefined ? { modelOverrides: config.modelOverrides } : {}),
      ...(config.outputStyle !== undefined ? { outputStyle: config.outputStyle } : {}),
      ...(config.agentTeamsEnabled !== undefined
        ? { agentTeamsEnabled: config.agentTeamsEnabled }
        : {}),
      ...(config.preferChineseThinking !== undefined
        ? { preferChineseThinking: config.preferChineseThinking }
        : {}),
    })

    const sdkModelArg = formatSdkModelArg(this.currentModelId, this.enable1MContext)
    const promptAppendParts: string[] = []
    if (config.enableFileReferencePrompt === true) {
      promptAppendParts.push(DSH_FILE_REFERENCE_PROMPT_APPEND)
    }
    if (config.preferChineseThinking === true) {
      promptAppendParts.push(CHINESE_THINKING_PROMPT_APPEND)
    }

    // Claude Code CLI exits immediately with code 1 (`bypass_root`) when
    // `--allow-dangerously-skip-permissions` is passed under uid 0 without `IS_SANDBOX=1`.
    // Keep it enabled for non-root or sandboxed root so mid-session `bypassPermissions`
    // transitions succeed in-place without crashing unsandboxed root default sessions.
    const isRootWithoutSandbox =
      typeof process.getuid === 'function' &&
      process.getuid() === 0 &&
      isolatedEnv['IS_SANDBOX'] !== '1'
    const allowBypass = config.permissionMode === 'bypassPermissions' || !isRootWithoutSandbox

    const recordStderr = (chunk: string): void => {
      const safe = config.redactor !== undefined ? config.redactor.redact(chunk) : chunk
      for (const rawLine of safe.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (trimmed.length === 0) continue
        this.stderrTail.push(trimmed)
        if (this.stderrTail.length > 20) {
          this.stderrTail.shift()
        }
      }
      if (config.onStderr !== undefined) {
        config.onStderr(safe)
      }
    }

    const sdkOptions: Options = {
      abortController: this.abortController,
      cwd: config.cwd,
      env: isolatedEnv,
      pathToClaudeCodeExecutable: config.executablePath,
      model: sdkModelArg,
      permissionMode: config.permissionMode as PermissionMode,
      allowDangerouslySkipPermissions: allowBypass,
      enableFileCheckpointing: this.checkpointsEnabled,
      // Strictly never load host `'user'` (`~/.claude`) settings to prevent cross-session credential leakage;
      // optionally load workspace-scoped `'project'` settings (`CLAUDE.md`, `.claude/skills/`, `.claude/commands/`).
      settingSources: config.loadProjectClaudeSettings === true ? ['project'] : [],
      includePartialMessages: true,
      persistSession: true,
      spawnClaudeCodeProcess: this.spawner.createSpawnFunction(recordStderr),
      ...(promptAppendParts.length > 0
        ? {
            systemPrompt: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: promptAppendParts.join('\n'),
            },
          }
        : {}),
      ...(Object.keys(sdkSettings).length > 0 ? { settings: sdkSettings } : {}),
      ...(config.resumeClaudeSessionId !== undefined
        ? { resume: config.resumeClaudeSessionId }
        : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(validatedEffort !== undefined ? { effort: validatedEffort } : {}),
      ...(config.canUseTool !== undefined ? { canUseTool: config.canUseTool } : {}),
      ...(config.mcpServers !== undefined ? { mcpServers: config.mcpServers } : {}),
      stderr: recordStderr,
    }

    this.queryHandle = query({
      prompt: this.inputQueue,
      options: sdkOptions,
    })

    // Cache live initializationResult asynchronously as soon as SDK handshake completes
    void this.queryHandle
      .initializationResult()
      .then((init) => {
        if (this.closed) return
        this.cachedInitResult = init
        if (this.currentOutputStyle === undefined && init.output_style) {
          this.currentOutputStyle = init.output_style
        }
        if (this.observedInitMeta !== undefined) {
          this.config.onInitObserved?.(init, this.observedInitMeta)
        }
      })
      .catch(() => undefined)

    this.consumerLoop = this.runConsumerLoop()
  }

  get modelId(): string {
    return this.currentModelId
  }

  get permissionMode(): PermissionModeId {
    return this.currentPermissionMode
  }

  get outputStyle(): string | undefined {
    return this.currentOutputStyle
  }

  get discoveredClaudeSessionId(): string | undefined {
    return this.claudeSessionId
  }

  get isBusy(): boolean {
    return this.activeTurn !== undefined
  }

  get isClosed(): boolean {
    return this.closed
  }

  get idleDurationMs(): number {
    return this.isBusy ? 0 : Date.now() - this.lastActivityAt
  }

  async getInitializationResult(): Promise<SdkInitResult | undefined> {
    if (this.cachedInitResult !== undefined) return this.cachedInitResult
    if (this.closed) return undefined
    try {
      const init = await this.queryHandle.initializationResult()
      this.cachedInitResult = init
      return init
    } catch {
      return undefined
    }
  }

  getObservedInitMeta(): ObservedSdkInitMeta | undefined {
    return this.observedInitMeta
  }

  async getContextUsage(
    detail: 'summary' | 'full' = 'summary',
  ): Promise<SdkContextUsage | undefined> {
    if (this.closed) return undefined
    try {
      return await this.queryHandle.getContextUsage({ detail })
    } catch {
      return undefined
    }
  }

  async getMcpServerStatuses(): Promise<readonly McpServerStatus[]> {
    if (this.closed) return []
    try {
      return await this.queryHandle.mcpServerStatus()
    } catch {
      return []
    }
  }

  async reconnectMcpServer(serverName: string): Promise<void> {
    if (this.closed) {
      throw new Error('当前 Claude 会话已关闭，无法重连 MCP 服务器。')
    }
    await this.queryHandle.reconnectMcpServer(serverName)
    this.lastActivityAt = Date.now()
  }

  async toggleMcpServer(serverName: string, enabled: boolean): Promise<void> {
    if (this.closed) {
      throw new Error('当前 Claude 会话已关闭，无法切换 MCP 服务器状态。')
    }
    await this.queryHandle.toggleMcpServer(serverName, enabled)
    this.lastActivityAt = Date.now()
  }

  async rewindFiles(
    userMessageId: string,
    options?: { readonly dryRun?: boolean },
  ): Promise<RewindFilesResult> {
    if (this.closed) {
      throw new Error('当前 Claude 会话已关闭，无法执行文件检查点回退。')
    }
    this.lastActivityAt = Date.now()
    return this.queryHandle.rewindFiles(userMessageId, options)
  }

  async setOutputStyle(style: string): Promise<void> {
    if (this.closed) return
    await this.queryHandle.applyFlagSettings({ outputStyle: style })
    this.currentOutputStyle = style
    this.lastActivityAt = Date.now()
  }

  async stopTask(taskId: string): Promise<void> {
    if (this.closed) return
    await this.queryHandle.stopTask(taskId)
    this.lastActivityAt = Date.now()
  }

  /**
   * Submit one user turn (text, slash command, and/or image blocks) and stream all SDKMessages
   * until the turn settles on a `result` frame or runtime error.
   */
  runTurn(
    content: string | readonly TurnContentPart[],
    callbacks: TurnExecutionCallbacks,
  ): Promise<TurnExecutionResult> {
    if (this.closed) {
      return Promise.reject(new Error(`ClaudeRuntimeSession "${this.dshSessionId}" 已关闭。`))
    }

    const turnPromise = new Promise<TurnExecutionResult>((resolveTurn, rejectTurn) => {
      const execute = async (): Promise<void> => {
        if (this.closed) {
          rejectTurn(new Error(`ClaudeRuntimeSession "${this.dshSessionId}" 在执行前已关闭。`))
          return
        }
        this.lastActivityAt = Date.now()

        const contentPayload =
          typeof content === 'string'
            ? content
            : content.map((part) =>
                part.type === 'text' ? { type: 'text' as const, text: part.text } : part,
              )

        const message: SDKUserMessage = {
          type: 'user',
          message: {
            role: 'user',
            content: contentPayload,
          },
          parent_tool_use_id: null,
          session_id: this.claudeSessionId ?? '',
        }

        await new Promise<void>((resolveBarrier) => {
          const signal = callbacks.signal
          const onAbort = (): void => {
            void this.interrupt()
          }
          const cleanupSignal = (): void => {
            signal?.removeEventListener('abort', onAbort)
          }

          this.activeTurn = {
            callbacks,
            interrupted: false,
            interruptRequested: false,
            resolve: (result) => {
              cleanupSignal()
              this.activeTurn = undefined
              this.lastActivityAt = Date.now()
              resolveTurn(result)
              resolveBarrier()
            },
            reject: (error) => {
              cleanupSignal()
              this.activeTurn = undefined
              this.lastActivityAt = Date.now()
              rejectTurn(error)
              resolveBarrier()
            },
          }
          try {
            this.inputQueue.push(message)
            if (signal !== undefined) {
              if (signal.aborted) {
                onAbort()
              } else {
                signal.addEventListener('abort', onAbort, { once: true })
              }
            }
          } catch (error) {
            const safe = this.sanitizeError(error)
            this.activeTurn.reject(safe)
          }
        })
      }

      this.turnChain = this.turnChain.then(execute, execute)
    })

    return turnPromise
  }

  /**
   * Dynamically change the active Claude model identity inside the same Provider runtime.
   */
  async setModel(claudeModelId: string): Promise<void> {
    if (this.closed) return
    const clean = stripContextSuffix(claudeModelId)
    const sdkModelArg = formatSdkModelArg(clean, this.enable1MContext)
    await this.queryHandle.setModel(sdkModelArg)
    this.currentModelId = clean
    this.lastActivityAt = Date.now()
  }

  /**
   * Dynamically change the SDK permission mode.
   */
  async setPermissionMode(mode: PermissionModeId): Promise<void> {
    if (this.closed) return
    const result = await this.queryHandle.setPermissionMode(mode as PermissionMode)
    if (result?.mode !== undefined && result.mode !== mode) {
      throw new Error(
        `Claude SDK refused permission mode '${mode}' (effective mode: '${result.mode}')`,
      )
    }
    this.currentPermissionMode = mode
    this.lastActivityAt = Date.now()
  }

  /**
   * Interrupt the currently executing turn via the SDK control protocol.
   * Idempotent for a given active turn so rapid steer/cancel calls send only one control frame.
   */
  async interrupt(): Promise<void> {
    if (this.closed) return
    const turn = this.activeTurn
    if (turn !== undefined) {
      turn.interrupted = true
      if (turn.interruptRequested) return
      turn.interruptRequested = true
    }
    try {
      await this.queryHandle.interrupt()
    } catch {
      this.abortController.abort(new Error('Claude session interrupted'))
    }
  }

  /**
   * Gracefully shut down the input stream, SDK query, and underlying process group.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true

    this.inputQueue.close()
    try {
      this.queryHandle.close()
    } catch {
      // Ignore close errors when child already exited.
    }
    this.abortController.abort(new Error('ClaudeRuntimeSession closed'))

    if (this.activeTurn !== undefined) {
      this.activeTurn.reject(new Error(`ClaudeRuntimeSession "${this.dshSessionId}" 已关闭。`))
    }

    await this.consumerLoop.catch(() => undefined)
    try {
      this.config.onCloseCleanup?.()
    } catch {
      // Ignore cleanup callback errors during close.
    }
  }

  private async runConsumerLoop(): Promise<void> {
    try {
      for await (const message of this.queryHandle) {
        this.lastActivityAt = Date.now()

        const msgSessionId = (message as { session_id?: unknown }).session_id
        if (typeof msgSessionId === 'string' && msgSessionId.length > 0) {
          if (this.claudeSessionId !== msgSessionId) {
            this.claudeSessionId = msgSessionId
            this.config.onSessionIdDiscovered?.(msgSessionId)
          }
        }

        if (message.type === 'system') {
          const sys = message as Record<string, unknown>
          if (sys['subtype'] === 'init') {
            const readStrArray = (v: unknown): string[] =>
              Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
            const rawMcps = Array.isArray(sys['mcp_servers']) ? sys['mcp_servers'] : []
            const mcpServers = rawMcps
              .filter(
                (m): m is { name: string; status: string } =>
                  typeof m === 'object' &&
                  m !== null &&
                  typeof (m as { name?: unknown }).name === 'string' &&
                  typeof (m as { status?: unknown }).status === 'string',
              )
              .map((m) => ({ name: m.name, status: m.status }))

            const meta: ObservedSdkInitMeta = {
              ...(typeof sys['claude_code_version'] === 'string'
                ? { claudeCodeVersion: sys['claude_code_version'] }
                : {}),
              ...(typeof sys['model'] === 'string' ? { model: sys['model'] } : {}),
              ...(typeof sys['output_style'] === 'string'
                ? { outputStyle: sys['output_style'] }
                : {}),
              tools: readStrArray(sys['tools']),
              slashCommands: readStrArray(sys['slash_commands']),
              terminalSlashCommands: readStrArray(sys['terminal_slash_commands']),
              skills: readStrArray(sys['skills']),
              agents: readStrArray(sys['agents']),
              mcpServers,
            }
            this.observedInitMeta = meta
            if (meta.outputStyle !== undefined) {
              this.currentOutputStyle = meta.outputStyle
            }
            this.config.onInitObserved?.(this.cachedInitResult, meta)
          }

          const observedMode = sys['permissionMode']
          if (
            (observedMode === 'default' ||
              observedMode === 'acceptEdits' ||
              observedMode === 'plan' ||
              observedMode === 'dontAsk' ||
              observedMode === 'bypassPermissions') &&
            observedMode !== this.currentPermissionMode
          ) {
            this.currentPermissionMode = observedMode
            this.config.onPermissionModeObserved?.(observedMode)
          }

          if (sys['subtype'] === 'status') {
            this.config.onCompactingChanged?.(sys['status'] === 'compacting')
          } else if (sys['subtype'] === 'compact_boundary') {
            this.config.onCompactingChanged?.(false)
          } else if (
            sys['subtype'] === 'task_started' ||
            sys['subtype'] === 'task_progress' ||
            sys['subtype'] === 'task_notification'
          ) {
            const taskId = typeof sys['task_id'] === 'string' ? sys['task_id'] : ''
            if (taskId.length > 0) {
              const rawUsage =
                typeof sys['usage'] === 'object' && sys['usage'] !== null
                  ? (sys['usage'] as Record<string, unknown>)
                  : undefined
              const toolUses =
                typeof rawUsage?.['tool_uses'] === 'number' ? rawUsage['tool_uses'] : undefined
              const totalTokens =
                typeof rawUsage?.['total_tokens'] === 'number'
                  ? rawUsage['total_tokens']
                  : undefined
              const durationMs =
                typeof rawUsage?.['duration_ms'] === 'number' ? rawUsage['duration_ms'] : undefined
              const rawStatus = sys['status']
              const taskStatus: SdkTaskLifecycleEvent['status'] =
                rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
                  ? rawStatus
                  : 'running'
              this.config.onTaskEvent?.({
                kind:
                  sys['subtype'] === 'task_started'
                    ? 'started'
                    : sys['subtype'] === 'task_progress'
                      ? 'progress'
                      : 'notification',
                taskId,
                ...(typeof sys['description'] === 'string'
                  ? { description: sys['description'] }
                  : {}),
                ...(typeof sys['subagent_type'] === 'string'
                  ? { subagentType: sys['subagent_type'] }
                  : {}),
                status: taskStatus,
                ...(toolUses !== undefined ? { toolUses } : {}),
                ...(totalTokens !== undefined ? { totalTokens } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(typeof sys['summary'] === 'string' ? { summary: sys['summary'] } : {}),
              })
            }
          }
        }

        // Capture real user message checkpoint UUIDs for one-click `rewindFiles()`
        const rawMsg = message as Record<string, unknown>
        if (
          typeof rawMsg['user_message_uuid'] === 'string' &&
          rawMsg['user_message_uuid'].length > 0
        ) {
          this.config.onUserMessageUuidObserved?.(rawMsg['user_message_uuid'])
        } else if (
          message.type === 'user' &&
          rawMsg['isSynthetic'] !== true &&
          rawMsg['parent_tool_use_id'] === null &&
          typeof rawMsg['uuid'] === 'string' &&
          rawMsg['uuid'].length > 0
        ) {
          const msgContent = (rawMsg['message'] as { content?: unknown } | undefined)?.content
          const isOnlyToolResults =
            Array.isArray(msgContent) &&
            msgContent.length > 0 &&
            msgContent.every(
              (b) =>
                typeof b === 'object' &&
                b !== null &&
                (b as { type?: unknown }).type === 'tool_result',
            )
          if (!isOnlyToolResults) {
            this.config.onUserMessageUuidObserved?.(rawMsg['uuid'])
          }
        }

        const turn = this.activeTurn
        if (turn !== undefined) {
          turn.callbacks.onMessage(message)

          if (message.type === 'result') {
            this.config.onCompactingChanged?.(false)
            const isError = message.is_error
            turn.resolve({
              ...(this.claudeSessionId !== undefined
                ? { claudeSessionId: this.claudeSessionId }
                : {}),
              terminalSubtype: message.subtype,
              isError,
              interrupted: turn.interrupted,
            })
          }
        }
      }

      // Stream ended cleanly (subprocess exited)
      this.closed = true
      if (this.activeTurn !== undefined) {
        if (this.activeTurn.interrupted) {
          this.activeTurn.resolve({
            ...(this.claudeSessionId !== undefined
              ? { claudeSessionId: this.claudeSessionId }
              : {}),
            terminalSubtype: 'interrupted',
            isError: false,
            interrupted: true,
          })
        } else {
          this.activeTurn.reject(
            this.sanitizeError(
              new Error(
                `Claude Agent SDK 进程在返回终止结果前意外退出（session="${this.dshSessionId}"）。`,
              ),
            ),
          )
        }
      }
    } catch (error) {
      this.closed = true
      const safeError = this.sanitizeError(error)
      if (this.activeTurn !== undefined) {
        if (this.activeTurn.interrupted) {
          this.activeTurn.resolve({
            ...(this.claudeSessionId !== undefined
              ? { claudeSessionId: this.claudeSessionId }
              : {}),
            terminalSubtype: 'interrupted',
            isError: false,
            interrupted: true,
          })
        } else {
          this.activeTurn.callbacks.onError?.(safeError)
          this.activeTurn.reject(safeError)
        }
      }
    }
  }

  private sanitizeError(error: unknown): Error {
    const base =
      this.config.redactor !== undefined
        ? this.config.redactor.redactError(error)
        : error instanceof Error
          ? error
          : new Error(String(error))
    if (
      this.stderrTail.length > 0 &&
      /exited with code|process exited|意外退出/i.test(base.message) &&
      !base.message.includes('[Claude Code stderr]')
    ) {
      const joined = this.stderrTail.join('\n')
      const clipped = joined.length > 2000 ? joined.slice(-2000) : joined
      const enriched = new Error(`${base.message}\n[Claude Code stderr]\n${clipped}`)
      enriched.name = base.name
      return this.config.redactor !== undefined
        ? this.config.redactor.redactError(enriched)
        : enriched
    }
    return base
  }
}

export interface ClaudeRuntimePoolOptions {
  readonly idleTtlMs?: number
  readonly evictionIntervalMs?: number
  readonly spawner?: ManagedProcessSpawner
}

/**
 * Pool managing concurrent isolated `ClaudeRuntimeSession` instances with
 * idle eviction and clean shutdown.
 */
export class ClaudeRuntimePool {
  readonly spawner: ManagedProcessSpawner
  private readonly sessions = new Map<string, ClaudeRuntimeSession>()
  private readonly idleTtlMs: number
  private evictionTimer: NodeJS.Timeout | undefined

  constructor(options: ClaudeRuntimePoolOptions = {}) {
    this.spawner = options.spawner ?? new ManagedProcessSpawner()
    this.idleTtlMs = options.idleTtlMs ?? 30 * 60 * 1000
    const intervalMs = options.evictionIntervalMs ?? 60_000
    if (intervalMs > 0) {
      this.evictionTimer = setInterval(() => {
        void this.evictIdleSessions()
      }, intervalMs)
      this.evictionTimer.unref()
    }
  }

  get(dshSessionId: string): ClaudeRuntimeSession | undefined {
    const existing = this.sessions.get(dshSessionId)
    if (existing !== undefined && existing.isClosed) {
      this.sessions.delete(dshSessionId)
      return undefined
    }
    return existing
  }

  size(): number {
    return this.sessions.size
  }

  /**
   * Create and register a new live `ClaudeRuntimeSession` connecting directly
   * (Native Direct) to the Provider's `baseUrl`.
   */
  async openSession(
    config: Omit<ClaudeRuntimeSessionConfig, 'spawner'>,
  ): Promise<ClaudeRuntimeSession> {
    const existing = this.sessions.get(config.dshSessionId)
    if (existing !== undefined) {
      this.sessions.delete(config.dshSessionId)
      await existing.close()
    }

    const session = new ClaudeRuntimeSession({
      ...config,
      spawner: this.spawner,
    })
    this.sessions.set(config.dshSessionId, session)
    return session
  }

  async closeSession(dshSessionId: string): Promise<void> {
    const existing = this.sessions.get(dshSessionId)
    if (existing === undefined) return
    this.sessions.delete(dshSessionId)
    await existing.close()
  }

  /**
   * Evict idle sessions exceeding `idleTtlMs`. Persisted `claudeSessionId` and creation
   * snapshot remain intact in storage so the next turn transparently wakes via `resume`.
   */
  async evictIdleSessions(overrideTtlMs?: number): Promise<readonly string[]> {
    const ttl = overrideTtlMs ?? this.idleTtlMs
    const evicted: string[] = []
    for (const [id, session] of this.sessions.entries()) {
      if (session.isClosed) {
        this.sessions.delete(id)
        continue
      }
      if (!session.isBusy && session.idleDurationMs >= ttl) {
        this.sessions.delete(id)
        await session.close()
        evicted.push(id)
      }
    }
    return evicted
  }

  async disposeAll(): Promise<void> {
    if (this.evictionTimer !== undefined) {
      clearInterval(this.evictionTimer)
      this.evictionTimer = undefined
    }
    const all = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(all.map((s) => s.close()))
    await this.spawner.killAllActive()
  }
}
