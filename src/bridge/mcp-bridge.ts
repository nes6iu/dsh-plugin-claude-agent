/**
 * M8 + Phase 4.1: Unified Multi-Source MCP Bridge for Claude Agent SDK.
 *
 * Bridges explicitly user-configured MCP servers from three sources into
 * Claude Agent SDK `options.mcpServers` (precedence high -> low):
 * 1. Plugin config `mcpServers`
 * 2. Workspace `<cwd>/.mcp.json` (standard Claude Code project MCP config, without
 *    enabling `settingSources: ['user']` so host global `~/.claude` remains isolated)
 * 3. DSH `v0.2.3-alpha.3` native `ctx.mcpManager` (`Plugins -> Connectors -> Custom MCP Servers`)
 *
 * Security invariants:
 * - Always rejects cloud metadata / link-local endpoints (`169.254.0.0/16`, `fe80::/10`,
 *   `fd00:ec2::254`, `metadata.google.internal`) and non-HTTP(S) protocols.
 * - Allows user-configured local / LAN HTTP(S) MCP servers (matching DSH Connectors UI)
 *   for `resolveSessionMcpServers`, while keeping `buildAllowedMcpServers` backwards-compatible.
 * - Resolves `${credential:REF}` templates in DSH custom MCP entries via `ctx.credentials`,
 *   strictly blocking DSH internal account/OAuth credential keys and registering resolved
 *   secrets in `SecretRedactor`.
 * - Skips DSH-managed OAuth connectors honestly with a clear explanation (never exposes
 *   or spoofs OAuth tokens).
 * - Rejects CR/LF/NUL control-character injection in headers, env values, and commands.
 */
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider, CredentialRef } from '@deepseek-ai/dsh-credentials'
import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { SecretRedactor } from '../security/redactor.js'
import { type SsrfValidationOptions } from '../security/ssrf-validator.js'
import type { ConfiguredMcpServerSummary, McpServerSource } from '../shared/types.js'

export interface AllowedMcpServerDefinition {
  readonly id: string
  readonly transport: 'stdio' | 'http' | 'sse'
  readonly enabled: boolean
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
}

interface DshManagedServerEntryLike {
  readonly oauth?: unknown
  readonly transport?: unknown
  readonly command?: unknown
  readonly args?: unknown
  readonly env?: unknown
  readonly cwd?: unknown
  readonly url?: unknown
  readonly headers?: unknown
  readonly enabled?: unknown
}

interface DshMcpManagerLike {
  readonly config?: {
    readonly servers?: {
      get?: () => Readonly<Record<string, DshManagedServerEntryLike>>
    }
  }
}

export interface ResolvedSessionMcpResult {
  readonly sdkMcpServers: Record<string, McpServerConfig>
  readonly summaries: readonly ConfiguredMcpServerSummary[]
}

const VALID_MCP_ID = /^[A-Za-z0-9._-]+$/
const CONTROL_CHAR_PATTERN = /[\r\n\0]/
const CREDENTIAL_TEMPLATE_TOKEN = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g
const BLOCKED_INTERNAL_CREDENTIAL_PREFIXES = [
  'deepseek',
  'dsh_account',
  'dsh_auth',
  'dsh_internal',
  'dsh_oauth',
  'anthropic_oauth',
] as const

const BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
])

function assertNoControlChars(value: string, label: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`Invalid control characters in MCP ${label}.`)
  }
  return value
}

function isLinkLocalOrMetadataIp(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (BLOCKED_METADATA_HOSTNAMES.has(clean)) return true
  const mapped = clean.startsWith('::ffff:') ? clean.slice('::ffff:'.length) : clean
  const family = isIP(mapped)
  if (family === 4) {
    const parts = mapped.split('.').map((p) => Number.parseInt(p, 10))
    if (parts[0] === 169 && parts[1] === 254) return true
    if (
      parts[0] === 100 &&
      (parts[1] ?? 0) === 100 &&
      (parts[2] ?? 0) === 100 &&
      parts[3] === 200
    ) {
      return true
    }
    return false
  }
  if (family === 6) {
    if (mapped.startsWith('fe80:') || mapped.startsWith('fe80::')) return true
    if (mapped === 'fd00:ec2::254') return true
    return false
  }
  return false
}

/**
 * Validate a remote MCP endpoint URL (HTTP/SSE/Streamable-HTTP).
 *
 * Allows public HTTPS as well as user-configured local / LAN HTTP(S) MCP servers
 * (e.g. `http://127.0.0.1:8080/mcp`), while unconditionally blocking non-HTTP(S)
 * schemes, control-character injection, and cloud metadata / link-local endpoints.
 */
export function validateMcpEndpointUrl(rawUrl: string): string {
  const trimmed = assertNoControlChars(rawUrl.trim(), 'url')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid MCP server URL "${trimmed}".`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported MCP URL protocol "${parsed.protocol}" (expected http: or https:).`)
  }
  if (isLinkLocalOrMetadataIp(parsed.hostname)) {
    throw new Error(`Blocked cloud metadata / link-local MCP endpoint "${parsed.hostname}".`)
  }
  return parsed.toString()
}

function sanitizeStringRecord(
  input: Readonly<Record<string, string>> | undefined,
  label: string,
): Record<string, string> | undefined {
  if (input === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(input)) {
    assertNoControlChars(k, `${label} key`)
    assertNoControlChars(v, `${label}.${k}`)
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function isBlockedInternalCredentialRef(ref: string): boolean {
  const lower = ref.toLowerCase()
  return BLOCKED_INTERNAL_CREDENTIAL_PREFIXES.some(
    (prefix) =>
      lower === prefix || lower.startsWith(`${prefix}_`) || lower.startsWith(`${prefix}:`),
  )
}

async function expandCredentialTemplates(
  value: string,
  credentials: CredentialProvider | undefined,
  redactor?: SecretRedactor,
): Promise<string> {
  const matches = [...value.matchAll(CREDENTIAL_TEMPLATE_TOKEN)]
  if (matches.length === 0) return value
  if (credentials === undefined) {
    throw new Error('缺少宿主凭据服务，无法展开 ${credential:...} 模板。')
  }
  let out = ''
  let cursor = 0
  for (const match of matches) {
    const ref = match[1] ?? ''
    if (isBlockedInternalCredentialRef(ref)) {
      throw new Error(`禁止在 MCP 配置中引用 DSH 内部账号凭据 "${ref}"。`)
    }
    const resolved = await credentials.resolve(ref as CredentialRef)
    if (resolved === undefined || resolved.value.length === 0) {
      throw new Error(`凭据 "${ref}" 尚未配置。`)
    }
    redactor?.register(resolved.value)
    const idx = match.index
    out += value.slice(cursor, idx) + resolved.value
    cursor = idx + match[0].length
  }
  return out + value.slice(cursor)
}

/**
 * Validate and convert explicitly allowlisted MCP server definitions into
 * Claude Agent SDK `options.mcpServers`.
 */
export function buildAllowedMcpServers(
  definitions: readonly AllowedMcpServerDefinition[],
  _ssrfOptions: SsrfValidationOptions = {},
): Promise<Record<string, McpServerConfig>> {
  const result: Record<string, McpServerConfig> = {}

  for (const def of definitions) {
    if (!def.enabled) continue
    const id = def.id.trim()
    if (!VALID_MCP_ID.test(id)) {
      return Promise.reject(new Error(`Invalid MCP server id "${def.id}".`))
    }

    if (def.transport === 'stdio') {
      if (def.command === undefined || def.command.trim().length === 0) {
        return Promise.reject(new Error(`Stdio MCP server "${id}" requires a non-empty command.`))
      }
      try {
        const command = assertNoControlChars(def.command.trim(), `${id}.command`)
        const args = def.args?.map((arg, idx) =>
          assertNoControlChars(arg, `${id}.args[${String(idx)}]`),
        )
        const env = sanitizeStringRecord(def.env, `${id}.env`)
        result[id] = {
          type: 'stdio',
          command,
          ...(args !== undefined ? { args } : {}),
          ...(env !== undefined ? { env } : {}),
        }
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    } else {
      if (def.url === undefined || def.url.trim().length === 0) {
        return Promise.reject(new Error(`Remote MCP server "${id}" requires a valid URL.`))
      }
      try {
        const safeUrl = validateMcpEndpointUrl(def.url)
        const headers = sanitizeStringRecord(def.headers, `${id}.headers`)
        result[id] = {
          type: def.transport,
          url: safeUrl,
          ...(headers !== undefined ? { headers } : {}),
        }
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }

  return Promise.resolve(result)
}

function readRecordOfStrings(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Load standard Claude Code project-level `<cwd>/.mcp.json` when present.
 * Never throws on unreadable or malformed files; records skipped summaries instead.
 */
function loadWorkspaceMcpJson(cwd: string | undefined): {
  readonly configs: Record<string, McpServerConfig>
  readonly summaries: ConfiguredMcpServerSummary[]
} {
  const configs: Record<string, McpServerConfig> = {}
  const summaries: ConfiguredMcpServerSummary[] = []
  if (cwd === undefined || cwd.trim().length === 0) {
    return { configs, summaries }
  }

  const mcpJsonPath = join(cwd, '.mcp.json')
  if (!existsSync(mcpJsonPath)) {
    return { configs, summaries }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(mcpJsonPath, 'utf8')) as unknown
  } catch {
    return { configs, summaries }
  }

  const rawServers =
    typeof parsed === 'object' &&
    parsed !== null &&
    typeof (parsed as { mcpServers?: unknown }).mcpServers === 'object' &&
    (parsed as { mcpServers?: unknown }).mcpServers !== null &&
    !Array.isArray((parsed as { mcpServers?: unknown }).mcpServers)
      ? (parsed as { mcpServers: Record<string, unknown> }).mcpServers
      : undefined

  if (rawServers === undefined) {
    return { configs, summaries }
  }

  for (const [rawName, rawEntry] of Object.entries(rawServers)) {
    const name = rawName.trim()
    if (!VALID_MCP_ID.test(name) || typeof rawEntry !== 'object' || rawEntry === null) {
      continue
    }
    const entry = rawEntry as Record<string, unknown>
    const disabled = entry['disabled'] === true || entry['enabled'] === false
    const rawType = typeof entry['type'] === 'string' ? entry['type'].toLowerCase() : undefined
    const transport: 'stdio' | 'http' | 'sse' =
      rawType === 'sse'
        ? 'sse'
        : rawType === 'http' || rawType === 'streamable-http'
          ? 'http'
          : typeof entry['url'] === 'string' && entry['url'].trim().length > 0
            ? 'http'
            : 'stdio'

    if (disabled) {
      summaries.push({
        name,
        source: 'workspace-mcp-json',
        transport,
        enabled: false,
        forwarded: false,
        skippedReason: '已在 .mcp.json 中停用',
      })
      continue
    }

    try {
      if (transport === 'stdio') {
        const command = typeof entry['command'] === 'string' ? entry['command'].trim() : ''
        if (command.length === 0) {
          throw new Error('缺少启动命令 command')
        }
        const args = Array.isArray(entry['args'])
          ? entry['args']
              .filter((a): a is string => typeof a === 'string')
              .map((a, i) => assertNoControlChars(a, `${name}.args[${String(i)}]`))
          : undefined
        const env = sanitizeStringRecord(readRecordOfStrings(entry['env']), `${name}.env`)
        configs[name] = {
          type: 'stdio',
          command: assertNoControlChars(command, `${name}.command`),
          ...(args !== undefined ? { args } : {}),
          ...(env !== undefined ? { env } : {}),
        }
      } else {
        const rawUrl = typeof entry['url'] === 'string' ? entry['url'] : ''
        const safeUrl = validateMcpEndpointUrl(rawUrl)
        const headers = sanitizeStringRecord(
          readRecordOfStrings(entry['headers']),
          `${name}.headers`,
        )
        configs[name] = {
          type: transport,
          url: safeUrl,
          ...(headers !== undefined ? { headers } : {}),
        }
      }
      summaries.push({
        name,
        source: 'workspace-mcp-json',
        transport,
        enabled: true,
        forwarded: true,
      })
    } catch (error) {
      summaries.push({
        name,
        source: 'workspace-mcp-json',
        transport,
        enabled: true,
        forwarded: false,
        skippedReason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { configs, summaries }
}

/**
 * Collect user-configured MCP servers from DSH `v0.2.3-alpha.3` native `ctx.mcpManager`
 * (`Plugins -> Connectors -> Custom MCP Servers`).
 *
 * OAuth-backed official connectors are skipped honestly because their OAuth token
 * lifecycle is owned by DSH's `dsh-mcp-client` runtime.
 */
async function collectDshManagedMcpServers(
  rootCtx: Context | undefined,
  redactor?: SecretRedactor,
): Promise<{
  readonly configs: Record<string, McpServerConfig>
  readonly summaries: ConfiguredMcpServerSummary[]
}> {
  const configs: Record<string, McpServerConfig> = {}
  const summaries: ConfiguredMcpServerSummary[] = []
  if (rootCtx === undefined) return { configs, summaries }

  const getSvc = (key: string): unknown =>
    (rootCtx as unknown as { get?(k: string): unknown }).get?.(key)

  const mcpManager = getSvc('mcpManager') as DshMcpManagerLike | undefined
  const rawServers = mcpManager?.config?.servers?.get?.()
  if (rawServers === undefined || typeof rawServers !== 'object') {
    return { configs, summaries }
  }

  const credentials = getSvc('credentials') as CredentialProvider | undefined

  for (const [rawName, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
    const name = rawName.trim()
    if (!VALID_MCP_ID.test(name) || typeof rawEntry !== 'object' || rawEntry === null) {
      continue
    }
    const entry = rawEntry as DshManagedServerEntryLike

    const transport: 'stdio' | 'http' = entry.transport === 'stdio' ? 'stdio' : 'http'
    const enabled = entry.enabled !== false

    if (!enabled) {
      summaries.push({
        name,
        source: 'dsh-connectors',
        transport,
        enabled: false,
        forwarded: false,
        skippedReason: '已在 DSH 连接器中停用',
      })
      continue
    }

    if (entry.oauth !== undefined) {
      summaries.push({
        name,
        source: 'dsh-connectors',
        transport,
        enabled: true,
        forwarded: false,
        skippedReason: 'OAuth 连接器由 DSH 托管认证，暂不支持直连转发',
      })
      continue
    }

    try {
      if (transport === 'stdio') {
        const rawCommand = typeof entry.command === 'string' ? entry.command.trim() : ''
        if (rawCommand.length === 0) {
          throw new Error('缺少启动命令 command')
        }
        const command = assertNoControlChars(
          await expandCredentialTemplates(rawCommand, credentials, redactor),
          `${name}.command`,
        )
        const rawArgs = Array.isArray(entry.args)
          ? entry.args.filter((a): a is string => typeof a === 'string')
          : []
        const args: string[] = []
        for (const [idx, rawArg] of rawArgs.entries()) {
          const expanded = await expandCredentialTemplates(rawArg, credentials, redactor)
          args.push(assertNoControlChars(expanded, `${name}.args[${String(idx)}]`))
        }
        const rawEnv = readRecordOfStrings(entry.env)
        let env: Record<string, string> | undefined
        if (rawEnv !== undefined) {
          const expandedEnv: Record<string, string> = {}
          for (const [k, v] of Object.entries(rawEnv)) {
            assertNoControlChars(k, `${name}.env key`)
            const expanded = await expandCredentialTemplates(v, credentials, redactor)
            expandedEnv[k] = assertNoControlChars(expanded, `${name}.env.${k}`)
          }
          if (Object.keys(expandedEnv).length > 0) env = expandedEnv
        }
        configs[name] = {
          type: 'stdio',
          command,
          ...(args.length > 0 ? { args } : {}),
          ...(env !== undefined ? { env } : {}),
        }
      } else {
        const rawUrl = typeof entry.url === 'string' ? entry.url : ''
        const expandedUrl = await expandCredentialTemplates(rawUrl, credentials, redactor)
        const safeUrl = validateMcpEndpointUrl(expandedUrl)
        const rawHeaders = readRecordOfStrings(entry.headers)
        let headers: Record<string, string> | undefined
        if (rawHeaders !== undefined) {
          const expandedHeaders: Record<string, string> = {}
          for (const [k, v] of Object.entries(rawHeaders)) {
            assertNoControlChars(k, `${name}.headers key`)
            const expanded = await expandCredentialTemplates(v, credentials, redactor)
            expandedHeaders[k] = assertNoControlChars(expanded, `${name}.headers.${k}`)
          }
          if (Object.keys(expandedHeaders).length > 0) headers = expandedHeaders
        }
        configs[name] = {
          type: 'http',
          url: safeUrl,
          ...(headers !== undefined ? { headers } : {}),
        }
      }
      summaries.push({
        name,
        source: 'dsh-connectors',
        transport,
        enabled: true,
        forwarded: true,
      })
    } catch (error) {
      summaries.push({
        name,
        source: 'dsh-connectors',
        transport,
        enabled: true,
        forwarded: false,
        skippedReason:
          redactor !== undefined
            ? redactor.redact(error instanceof Error ? error.message : String(error))
            : error instanceof Error
              ? error.message
              : String(error),
      })
    }
  }

  return { configs, summaries }
}

/**
 * Resolve and merge MCP servers for a Claude Code session across all 3 sources:
 * 1. DSH native `ctx.mcpManager` custom MCP servers (lowest precedence)
 * 2. Workspace `<cwd>/.mcp.json`
 * 3. Plugin config `mcpServers` (highest precedence)
 */
export async function resolveSessionMcpServers(params: {
  readonly cwd?: string
  readonly pluginMcpServers?: readonly AllowedMcpServerDefinition[]
  readonly rootCtx?: Context
  readonly ssrfOptions?: SsrfValidationOptions
  readonly redactor?: SecretRedactor
}): Promise<ResolvedSessionMcpResult> {
  const sdkMcpMap = new Map<string, McpServerConfig>()
  const summaryByName = new Map<string, ConfiguredMcpServerSummary>()

  const applyLayer = (
    layerConfigs: Readonly<Record<string, McpServerConfig>>,
    layerSummaries: readonly ConfiguredMcpServerSummary[],
  ): void => {
    for (const s of layerSummaries) {
      summaryByName.set(s.name, s)
      if (!s.forwarded) {
        sdkMcpMap.delete(s.name)
      }
    }
    for (const [name, cfg] of Object.entries(layerConfigs)) {
      sdkMcpMap.set(name, cfg)
    }
  }

  // Layer 1: DSH native Connectors -> Custom MCP Servers
  const dshLayer = await collectDshManagedMcpServers(params.rootCtx, params.redactor)
  applyLayer(dshLayer.configs, dshLayer.summaries)

  // Layer 2: Workspace `.mcp.json`
  const workspaceLayer = loadWorkspaceMcpJson(params.cwd)
  applyLayer(workspaceLayer.configs, workspaceLayer.summaries)

  // Layer 3: Plugin explicit `mcpServers` config
  if (params.pluginMcpServers !== undefined && params.pluginMcpServers.length > 0) {
    const pluginConfigs: Record<string, McpServerConfig> = {}
    const pluginSummaries: ConfiguredMcpServerSummary[] = []
    for (const def of params.pluginMcpServers) {
      const name = def.id.trim()
      const source: McpServerSource = 'plugin-config'
      if (!def.enabled) {
        pluginSummaries.push({
          name,
          source,
          transport: def.transport,
          enabled: false,
          forwarded: false,
          skippedReason: '已在插件配置中停用',
        })
        continue
      }
      try {
        const single = await buildAllowedMcpServers([def], params.ssrfOptions)
        const built = single[name]
        if (built !== undefined) {
          pluginConfigs[name] = built
          pluginSummaries.push({
            name,
            source,
            transport: def.transport,
            enabled: true,
            forwarded: true,
          })
        }
      } catch (error) {
        pluginSummaries.push({
          name,
          source,
          transport: def.transport,
          enabled: true,
          forwarded: false,
          skippedReason: error instanceof Error ? error.message : String(error),
        })
      }
    }
    applyLayer(pluginConfigs, pluginSummaries)
  }

  return {
    sdkMcpServers: Object.fromEntries(sdkMcpMap),
    summaries: [...summaryByName.values()],
  }
}
