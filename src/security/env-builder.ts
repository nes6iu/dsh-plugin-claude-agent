/**
 * Per-session allowlist environment builder for Claude Agent SDK subprocesses (ADR-002).
 *
 * Security invariants:
 * - NEVER mutates global `process.env`.
 * - Inherits only a strict allowlist of non-sensitive host OS/network variables.
 * - Strips all ambient ANTHROPIC_*, DEEPSEEK_*, OPENAI_*, CLAUDE_* variables.
 * - Sets strictly ONE authentication variable (`ANTHROPIC_AUTH_TOKEN` OR `ANTHROPIC_API_KEY`).
 * - Preserves real full official Claude model identity inside Claude Code by default:
 *   NEVER overwrites `ANTHROPIC_DEFAULT_SONNET/OPUS/HAIKU_MODEL` with third-party model names
 *   (routing is handled either server-side by DeepSeek Official or via official `settings.modelOverrides`
 *   for OpenCode Go / Custom providers).
 * - Configures 1M context window budget env vars explicitly only when `enable1MContext` is true.
 * - Isolates `CLAUDE_CONFIG_DIR` per DSH session.
 */
import type { AuthHeaderMode, ProviderKind } from '../shared/types.js'

const ALLOWED_HOST_ENV_EXACT = new Set<string>([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'COLORTERM',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'IS_SANDBOX',
])

const FORBIDDEN_CUSTOM_HEADERS = new Set<string>([
  'authorization',
  'x-api-key',
  'host',
  'content-length',
  'transfer-encoding',
])

export const DEFAULT_1M_MAX_CONTEXT_TOKENS = 1_000_000
export const DEFAULT_1M_AUTO_COMPACT_WINDOW = 786_432

/**
 * Determine whether a provider base URL points to Anthropic's official first-party API.
 * Official Anthropic endpoints preserve Claude Code's default Attribution Header behavior;
 * third-party Anthropic-compatible providers (DeepSeek Official, OpenCode Go, custom gateways)
 * automatically receive `CLAUDE_CODE_ATTRIBUTION_HEADER=0` so attribution blocks never pollute
 * third-party Prompt Cache prefixes.
 */
export function isOfficialAnthropicEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com')
  } catch {
    return false
  }
}

/**
 * Determine whether a provider base URL points to OpenCode Console / OpenCode Go (`opencode.ai`).
 * Used to attach the required `x-opencode-session` header without leaking it to unrelated providers.
 */
export function isOpenCodeEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'opencode.ai' || host.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

export interface SessionEnvBuildInput {
  readonly baseUrl: string
  readonly providerKind?: ProviderKind
  readonly apiKey: string
  readonly authHeaderMode: AuthHeaderMode
  /**
   * Real full official Claude model ID (e.g. `claude-sonnet-5-5`) when preserving Claude identity,
   * or legacy model ID only if `preserveClaudeModelIdentity` is explicitly set to `false`.
   */
  readonly modelId: string
  /**
   * Optional canonical full official Claude model ID for `CLAUDE_CODE_SUBAGENT_MODEL`
   * (routing to the user's configured third-party model via DeepSeek server routing
   * or official `settings.modelOverrides`).
   */
  readonly subagentModelId?: string
  readonly claudeConfigDir: string
  /**
   * When true (default), preserves Claude Code's native Claude model identity and never
   * overwrites `ANTHROPIC_DEFAULT_*_MODEL` with third-party model names.
   */
  readonly preserveClaudeModelIdentity?: boolean
  /** Independent `Enable 1M Context` flag for this session snapshot. */
  readonly enable1MContext?: boolean
  /** Optional override for `CLAUDE_CODE_MAX_CONTEXT_TOKENS` when `enable1MContext` is true. */
  readonly maxContextTokens?: number
  /** Optional override for `CLAUDE_CODE_AUTO_COMPACT_WINDOW` when `enable1MContext` is true. */
  readonly autoCompactWindow?: number
  readonly disableAdaptiveThinking?: boolean
  /**
   * Explicitly override `CLAUDE_CODE_ATTRIBUTION_HEADER=0` behavior.
   * When omitted, automatically disabled (`'0'`) for all third-party providers
   * (DeepSeek Official, OpenCode Go, custom non-Anthropic endpoints) and preserved
   * for official Anthropic endpoints (`api.anthropic.com`).
   */
  readonly disableAttributionHeader?: boolean
  /** When true, enables Claude Code native Agent Teams (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`). */
  readonly agentTeamsEnabled?: boolean
  /** When true, allows Claude Code auto-memory inside the isolated per-session config dir. */
  readonly allowAutoMemory?: boolean
  readonly customHeaders?: Readonly<Record<string, string>>
  /** Optional host environment source (defaults to read-only snapshot of `process.env`). */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>
}

function formatCustomHeaders(headers: Readonly<Record<string, string>>): string | undefined {
  const lines: string[] = []
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim()
    const value = rawValue.trim()
    if (name.length === 0 || value.length === 0) continue
    if (/[\r\n:]/.test(name) || /[\r\n]/.test(value)) {
      throw new Error(`无效的自定义请求头 "${name}"：禁止包含控制字符或冒号。`)
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
      throw new Error(`自定义请求头 "${name}" 为保留头，禁止覆写。`)
    }
    lines.push(`${name}: ${value}`)
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

/**
 * Build an isolated `Record<string, string>` suitable for Claude Agent SDK `options.env`.
 */
export function buildIsolatedSessionEnv(input: SessionEnvBuildInput): Record<string, string> {
  if (input.apiKey.trim().length === 0) {
    throw new Error('无法构建隔离会话环境：Provider API Key 为空。')
  }
  if (input.modelId.trim().length === 0) {
    throw new Error('无法构建隔离会话环境：modelId 不能为空。')
  }

  const hostEnv = input.hostEnv ?? process.env
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue
    if (ALLOWED_HOST_ENV_EXACT.has(key) || key.startsWith('LC_')) {
      env[key] = value
    }
  }

  // Provider endpoint & strictly single authentication header (pure Native Direct)
  env['ANTHROPIC_BASE_URL'] = input.baseUrl
  if (input.authHeaderMode === 'auth-token') {
    env['ANTHROPIC_AUTH_TOKEN'] = input.apiKey
  } else {
    env['ANTHROPIC_API_KEY'] = input.apiKey
  }

  const preserveIdentity = input.preserveClaudeModelIdentity !== false
  const effectiveEnvModel =
    input.enable1MContext === true && !/\[1m\]$/i.test(input.modelId)
      ? `${input.modelId}[1m]`
      : input.modelId

  env['ANTHROPIC_MODEL'] = effectiveEnvModel

  if (!preserveIdentity) {
    // Legacy explicit opt-out only: pin all family aliases
    env['ANTHROPIC_DEFAULT_SONNET_MODEL'] = input.modelId
    env['ANTHROPIC_DEFAULT_OPUS_MODEL'] = input.modelId
    env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] = input.modelId
    env['CLAUDE_CODE_SUBAGENT_MODEL'] = input.modelId
  } else if (input.subagentModelId !== undefined && input.subagentModelId.trim().length > 0) {
    const cleanSubagent = input.subagentModelId.trim()
    env['CLAUDE_CODE_SUBAGENT_MODEL'] =
      input.enable1MContext === true && !/\[1m\]$/i.test(cleanSubagent)
        ? `${cleanSubagent}[1m]`
        : cleanSubagent
  }

  // 1M Context window budget (explicit opt-in per session snapshot)
  if (input.enable1MContext === true) {
    env['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] = String(
      input.maxContextTokens ?? DEFAULT_1M_MAX_CONTEXT_TOKENS,
    )
    env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = String(
      input.autoCompactWindow ?? DEFAULT_1M_AUTO_COMPACT_WINDOW,
    )
  }

  if (input.agentTeamsEnabled === true) {
    env['CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS'] = '1'
  }

  // Disable Claude Code system-prompt attribution header for third-party providers so
  // `x-anthropic-billing-header` never introduces dynamic suffixes into third-party Prompt Cache prefixes.
  // Anthropic first-party endpoints (`api.anthropic.com`) keep original behavior.
  const shouldDisableAttribution =
    input.disableAttributionHeader ?? !isOfficialAnthropicEndpoint(input.baseUrl)
  if (shouldDisableAttribution) {
    env['CLAUDE_CODE_ATTRIBUTION_HEADER'] = '0'
  }

  // Per-session configuration & telemetry isolation
  env['CLAUDE_CONFIG_DIR'] = input.claudeConfigDir
  if (input.allowAutoMemory !== true) {
    env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1'
  }
  env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1'
  env['DISABLE_TELEMETRY'] = '1'
  env['DISABLE_ERROR_REPORTING'] = '1'

  if (input.disableAdaptiveThinking === true) {
    env['CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING'] = '1'
  }

  if (input.customHeaders !== undefined) {
    const serialized = formatCustomHeaders(input.customHeaders)
    if (serialized !== undefined) {
      env['ANTHROPIC_CUSTOM_HEADERS'] = serialized
    }
  }

  return env
}
