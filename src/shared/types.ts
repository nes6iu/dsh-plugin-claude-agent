/**
 * Shared protocol constants and sanitized data contracts between Host and Browser Client.
 * Security invariant: no type in this module may ever carry raw API keys or bearer tokens.
 */

export const PLUGIN_NAME = 'dsh-plugin-claude-agent'
export const CLAUDE_PRESET_ID = 'claude-agent'
export const DEFAULT_DISPLAY_NAME = 'Claude Code'
export const CLAUDE_SDK_PINNED_VERSION = '0.3.332'

export const API_BASE_PATH = '/api/plugins/dsh-plugin-claude-agent'

export const OPENCODE_GO_PROVIDER_ID = 'opencode-go'
export const DEEPSEEK_PROVIDER_ID = 'deepseek'
/** Legacy single custom provider ID preserved for idempotent migration of pre-existing user data. */
export const CUSTOM_PROVIDER_ID = 'custom'
export const BUILTIN_PROVIDER_IDS = [DEEPSEEK_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID] as const

export type AuthHeaderMode = 'auth-token' | 'api-key'

export type ProviderKind = 'opencode-go' | 'deepseek' | 'generic-anthropic'

export type ApiProtocol = 'anthropic-messages' | 'openai-chat-completions' | 'openai-responses'

export type ModelCatalogMode = 'auto' | 'manual'

export type VerificationStatus = 'verified' | 'experimental' | 'unverified'

export type PermissionModeId = 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions'

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ThinkingMode = 'adaptive' | 'enabled' | 'disabled'

export type RoutingMode = 'claude-only' | 'dual-track'

export type WarmupState = 'idle' | 'warming' | 'ready' | 'failed'

export type Context1MSupport = 'supported' | 'unsupported' | 'unverified'

export type ClaudeAgentVisualStatus =
  | 'idle'
  | 'running'
  | 'waiting_input'
  | 'compacting'
  | 'interrupted'

/**
 * User-defined model entry separating display name from actual request model ID.
 */
export interface ManualModelEntry {
  readonly id: string
  readonly displayName?: string | undefined
}

export interface ModelCapabilities {
  readonly vision: boolean
  readonly thinking: boolean
  readonly adaptiveThinking: boolean
  readonly toolCalling: boolean
  readonly maxContextTokens?: number
  readonly maxOutputTokens?: number
  readonly supports1MContext?: Context1MSupport
}

export interface ModelDescriptor {
  readonly id: string
  readonly displayName: string
  readonly providerId: string
  readonly capabilities: ModelCapabilities
  readonly verificationStatus: VerificationStatus
  readonly source: 'dynamic' | 'seeded' | 'custom'
}

/**
 * Real, full official Claude model identity discovered from Claude Agent SDK `supportedModels()`.
 * Never uses wildcard patterns such as `claude-sonnet-*`.
 */
export interface ClaudeModelInfo {
  /** Exact full official Claude model ID (e.g. `claude-sonnet-5-5`). */
  readonly id: string
  /** SDK alias if present (e.g. `sonnet`, `opus`, `haiku`, `fable`). */
  readonly alias?: string
  readonly displayName: string
  readonly description: string
  readonly supportsEffort: boolean
  readonly supportedEffortLevels: readonly EffortLevel[]
  readonly supportsAdaptiveThinking: boolean
  readonly supportsFastMode?: boolean
  readonly supports1MContext: boolean
  readonly source: 'sdk-live' | 'sdk-verified-snapshot'
}

/**
 * User-selected fixed manual mapping from one real full Claude model identity
 * to one actual third-party Provider model ID (used via Claude Code `modelOverrides`).
 */
export interface ModelMappingEntry {
  readonly claudeModelId: string
  readonly providerModelId: string
  readonly updatedAt?: string | undefined
}

/**
 * Detection result for GitHub Issue #98812 (multiple Claude model identities mapped
 * to the same provider actual model ID, which can cause reverse identity ambiguity).
 */
export interface ModelMappingAmbiguity {
  readonly providerModelId: string
  readonly claudeModelIds: readonly string[]
  readonly message: string
}

export interface ProviderConfigPublic {
  readonly id: string
  readonly name: string
  readonly kind: ProviderKind
  /** Wire API protocol (`anthropic-messages` natively supported by Claude Agent SDK). */
  readonly apiProtocol: ApiProtocol
  /** Model catalog discovery strategy (`auto` = try `/v1/models` + manual entries; `manual` = manual only). */
  readonly catalogMode: ModelCatalogMode
  readonly baseUrl: string
  readonly authHeaderMode: AuthHeaderMode
  readonly enabled: boolean
  readonly hasCredential: boolean
  readonly credentialHint?: string
  /**
   * For DeepSeek Official: the user-selected full official Claude model ID passed verbatim
   * to DeepSeek's Anthropic-compatible server router (no local `modelOverrides`).
   * For OpenCode Go / Custom: the active provider actual model ID (or selected Claude identity's target).
   */
  readonly defaultModel: string
  /** Active full official Claude model identity selected for this provider (e.g. `claude-sonnet-5-5`). */
  readonly selectedClaudeModelId?: string
  /** User-configured fixed manual mappings (`modelOverrides`) for OpenCode Go and Custom providers. */
  readonly modelMappings: readonly ModelMappingEntry[]
  /** Warnings when multiple Claude model IDs map to the same provider model ID (Issue #98812). */
  readonly mappingAmbiguities: readonly ModelMappingAmbiguity[]
  /**
   * Optional third-party model ID used by subagents and Agent Teams teammates for this provider.
   * When omitted or empty, subagents and teammates follow the active session's main model.
   */
  readonly subagentModel?: string
  /** Independent `Enable 1M Context` toggle stored per provider / global setting. */
  readonly enable1MContext: boolean
  /** Verified 1M Context capability status for this provider's current model. */
  readonly context1MSupport: Context1MSupport
  readonly customModels: readonly string[]
  /** Structured manually added models keeping display name separate from actual request model ID. */
  readonly manualModels: readonly ManualModelEntry[]
  /** Cached upstream `/v1/models` display names (`modelId -> displayName`) for display-only UI rendering. */
  readonly catalogDisplayNames?: Readonly<Record<string, string>>
  readonly verificationStatus: VerificationStatus
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly disableAdaptiveThinking?: boolean
  readonly isBuiltin?: boolean
  readonly defaultBaseUrl?: string
  readonly defaultModelPreset?: string
  readonly baseUrlOverridden?: boolean
  readonly defaultModelOverridden?: boolean
  readonly updatedAt: string
}

/**
 * Immutable creation-time configuration snapshot persisted per Claude DSH Session.
 * Restoring an existing session always replays its saved snapshot rather than inheriting
 * later global provider/mapping setting changes.
 */
export interface SessionClaudeBinding {
  readonly dshSessionId: string
  readonly claudeSessionId?: string | undefined
  readonly providerId: string
  readonly providerKind?: ProviderKind | undefined
  readonly baseUrl?: string | undefined
  /** Effective model ID sent to SDK / backward-compatible primary model field. */
  readonly modelId: string
  /** Exact full official Claude model identity preserved inside Claude Code. */
  readonly claudeModelId?: string | undefined
  /** Actual third-party model ID receiving API inference requests (equals claudeModelId for DeepSeek passthrough). */
  readonly actualModelId?: string | undefined
  /**
   * Optional third-party model ID snapshotted for subagents and Agent Teams teammates.
   * When omitted, subagents/teammates follow the session's active main model.
   */
  readonly subagentModel?: string | undefined
  /** Exact `modelOverrides` table snapshotted at session creation (undefined for DeepSeek Official). */
  readonly modelOverrides?: Readonly<Record<string, string>> | undefined
  /** User manual mappings snapshotted at session creation. */
  readonly manualMappings?: readonly ModelMappingEntry[] | undefined
  /** Creation-time `Enable 1M Context` snapshot. */
  readonly enable1MContext?: boolean | undefined
  /** Creation-time file checkpointing snapshot. */
  readonly enableFileCheckpointing?: boolean | undefined
  readonly permissionMode: PermissionModeId
  readonly effort?: EffortLevel | undefined
  readonly thinkingMode?: ThinkingMode | undefined
  readonly outputStyle?: string | undefined
  readonly agentTeamsEnabled?: boolean | undefined
  readonly updatedAt: string
}

/**
 * Complete Global New Session Defaults persisted in `PluginStateStore`.
 * Changes ONLY affect future newly created sessions — never existing or running sessions.
 * Security invariant: NEVER stores API keys or credentials.
 */
export interface PluginUserPreferences {
  /** Preferred default provider ID for newly created sessions. */
  readonly defaultProviderId?: string
  /** Preferred default real Claude model identity for the selected default provider. */
  readonly defaultClaudeModelId?: string
  /** Preferred default actual provider model ID for non-DeepSeek providers. */
  readonly defaultActualModelId?: string
  /** Preferred default thinking mode for newly created sessions. */
  readonly defaultThinkingMode?: ThinkingMode
  /** Preferred default reasoning effort for newly created sessions (null = disabled/none). */
  readonly defaultEffort?: EffortLevel | null
  /** Default permission mode for newly created sessions. */
  readonly defaultPermissionMode?: PermissionModeId
  /** Default 1M context window toggle for newly created sessions. */
  readonly defaultEnable1MContext?: boolean
  /** Default Claude Code output style for newly created sessions. */
  readonly defaultOutputStyle?: string
  /** Default Agent Teams toggle for newly created sessions. */
  readonly defaultAgentTeamsEnabled?: boolean
  /** Default file checkpointing toggle for newly created sessions. */
  readonly defaultEnableFileCheckpointing?: boolean
  /** Prefer Simplified Chinese thinking & responses (default true). */
  readonly preferChineseThinking?: boolean
  /** Load workspace-scoped `.claude/` settings, CLAUDE.md, skills, and commands (`settingSources: ['project']`, default true; never loads host `~/.claude`). */
  readonly loadProjectClaudeSettings?: boolean
  /** Enable per-session isolated Claude Code auto-memory inside the session's private `CLAUDE_CONFIG_DIR` (default false). */
  readonly allowAutoMemory?: boolean
  /**
   * Explicit allow-list of SDK Slash Command names exposed in DSH composer `/` menu.
   * When omitted, `DEFAULT_ENABLED_SLASH_COMMANDS` is used.
   */
  readonly enabledSlashCommands?: readonly string[]
}

export interface SessionCheckpointInfo {
  readonly userMessageId: string
  readonly preview: string
  readonly turn: number
  readonly timestamp: string
}

export interface ActiveSubagentTaskInfo {
  readonly taskId: string
  readonly description: string
  readonly subagentType?: string
  readonly status: 'running' | 'completed' | 'failed' | 'stopped'
  readonly toolUses?: number
  readonly totalTokens?: number
  readonly durationMs?: number
  readonly summary?: string
  readonly startedAt: string
  readonly updatedAt: string
}

export interface SdkSlashCommandInfo {
  readonly name: string
  readonly description: string
  readonly descriptionZh: string
  readonly argumentHint: string
  readonly aliases?: readonly string[]
  readonly builtin?: boolean
  /** True when Claude Code marks this command as local-terminal-only (`terminal_slash_commands`). */
  readonly terminalOnly?: boolean
  /** True when the command name satisfies DSH `ctx.commands` syntax (`/^[a-z][a-z0-9_-]*$/`). */
  readonly registeredInDshSlashMenu: boolean
  /** True when the user enabled this command to appear in the DSH composer `/` menu. */
  readonly enabledInSlashMenu?: boolean
}

export interface SdkSubagentInfo {
  readonly name: string
  readonly description: string
  readonly descriptionZh?: string
  readonly model?: string
}

export interface SdkMcpServerInfo {
  readonly name: string
  readonly status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  readonly error?: string
  readonly toolCount?: number
  readonly serverVersion?: string
}

export interface ContextUsageCategoryInfo {
  readonly id?: string
  readonly name: string
  readonly tokens: number
  readonly kind: 'used' | 'free' | 'buffer' | 'deferred'
}

export interface ContextUsageSummary {
  readonly totalTokens: number
  readonly maxTokens: number
  readonly rawMaxTokens: number
  readonly percentage: number
  readonly model?: string
  readonly categories: readonly ContextUsageCategoryInfo[]
}

export interface ClaudeCapabilityRow {
  readonly id: string
  readonly category:
    | 'commands'
    | 'skills'
    | 'subagents'
    | 'mcp'
    | 'hooks'
    | 'plugins'
    | 'memory'
    | 'permissions'
    | 'plan'
    | 'thinking'
    | 'model'
    | 'checkpoints'
    | 'sessions'
    | 'worktree'
    | 'tasks'
    | 'tools'
  readonly name: string
  readonly description: string
  readonly status: 'available' | 'configured' | 'limited' | 'terminal-only' | 'unavailable'
  readonly statusLabel: string
  readonly howToUse: string
  readonly limitation?: string
  readonly count?: number
}

export interface SessionUsageStats {
  /** Number of assistant messages in this session that reported real usage metrics. */
  readonly turnsWithUsage: number
  readonly inputTokens: number
  readonly outputTokens: number
  /** Present only when the upstream provider/SDK actually returned `cache_read_input_tokens`. */
  readonly cacheReadInputTokens?: number
  /** Present only when the upstream provider/SDK actually returned `cache_creation_input_tokens`. */
  readonly cacheCreationInputTokens?: number
}

export interface AgentTeamsStatusSummary {
  /** True when DSH `team/mode` (or session snapshot) enabled Claude Code Agent Teams. */
  readonly enabled: boolean
  /** Teammate runtime mode used when enabled (`in-process` for DSH Web/headless containers). */
  readonly teammateMode?: 'in-process'
  /** Observed Claude Code team tools present in `system/init.tools` (e.g. `TeamCreate`, `SendMessage`). */
  readonly teamToolsObserved: readonly string[]
  /** True when native Claude single-layer Subagent tool (`Agent` / `Task`) is available. */
  readonly nativeSubagentAvailable: boolean
}

export type McpServerSource = 'dsh-connectors' | 'workspace-mcp-json' | 'plugin-config'

export interface ConfiguredMcpServerSummary {
  readonly name: string
  readonly source: McpServerSource
  readonly transport: 'stdio' | 'http' | 'sse'
  readonly enabled: boolean
  readonly forwarded: boolean
  readonly skippedReason?: string
}

export interface ClaudeCapabilitiesSnapshot {
  readonly sdkVersion: string
  readonly claudeCodeVersion?: string
  /** True when the live Claude Code CLI subprocess is currently running for this session. */
  readonly runtimeActive?: boolean
  readonly source: 'live-session' | 'sdk-probe' | 'unavailable'
  readonly sessionId?: string
  readonly visualStatus?: ClaudeAgentVisualStatus
  /** Exact persisted Session creation/update snapshot (NEVER substituted with global defaults). */
  readonly sessionSnapshot?: SessionClaudeBinding
  /** Display name of the snapshot's provider when still present in catalog. */
  readonly providerDisplayName?: string
  readonly activeClaudeModelId?: string
  readonly activeActualModelId?: string
  /** Canonical display-only name for the active routed model (never alters wire IDs). */
  readonly actualModelDisplayName?: string
  /** Canonical display-only name for the configured subagent model (when independent). */
  readonly subagentModelDisplayName?: string
  readonly enable1MContext?: boolean
  readonly outputStyle?: string
  readonly availableOutputStyles: readonly string[]
  readonly slashCommands: readonly SdkSlashCommandInfo[]
  readonly skills: readonly SdkSlashCommandInfo[]
  readonly subagents: readonly SdkSubagentInfo[]
  readonly mcpServers: readonly SdkMcpServerInfo[]
  /** Discovered MCP servers from DSH Connectors, workspace `.mcp.json`, and plugin config. */
  readonly configuredMcpServers?: readonly ConfiguredMcpServerSummary[]
  readonly tools: readonly string[]
  readonly contextUsage?: ContextUsageSummary
  /** Real aggregated token usage from persisted session events (omitted when unavailable). */
  readonly usageStats?: SessionUsageStats
  /** Honest mapping status between DSH Agent Teamwork toggle and Claude Code Subagents / Agent Teams. */
  readonly agentTeams?: AgentTeamsStatusSummary
  readonly checkpointsEnabled: boolean
  /** Recorded turn checkpoints (userMessageId + preview) available for one-click rewind. */
  readonly checkpoints?: readonly SessionCheckpointInfo[]
  /** Live and recently completed subagent / Agent Teams tasks observed during this session. */
  readonly activeTasks?: readonly ActiveSubagentTaskInfo[]
  readonly capabilities: readonly ClaudeCapabilityRow[]
  readonly error?: string
}

export interface RuntimeDiagnosticsPublic {
  readonly sdkVersion: string
  readonly platformTriple: string
  readonly arch: string
  readonly libc: 'glibc' | 'musl' | 'unknown'
  readonly runtimePath?: string
  readonly runtimeReady: boolean
  readonly runtimeChecksum?: string
  readonly dataDir: string
  readonly dshCompatLevel: string
  readonly routingMode: RoutingMode
  readonly warmupState: WarmupState
  readonly warmupError?: string
  readonly activeProviderId?: string
  readonly error?: string
}
