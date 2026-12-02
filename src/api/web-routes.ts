/**
 * M8: Authenticated Host HTTP API routes registered on DSH `ctx.webServer`.
 *
 * Security invariants:
 * - Every route defaults to `auth: 'required'`, reusing DSH WebServer's official
 *   peer authentication and origin checks.
 * - No endpoint ever returns raw API keys; all responses carry only sanitized DTOs.
 * - Request bodies are bounded in size (max 256 KB) and validated via Zod.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import type { ClaudeSdkAgentDelegate } from '../agent/claude-sdk-agent.js'
import type { DshCompatibilityAdapter } from '../compat/dsh-adapter.js'
import type { CredentialManager } from '../credentials/credential-manager.js'
import { probeProviderCapabilities } from '../providers/capability-probe.js'
import { resolveBindingModelDisplayNames, type ProviderManager } from '../providers/catalog.js'
import type { ClaudeModelCatalogService } from '../providers/claude-models.js'
import { createStateBackup } from '../runtime/backup-recovery.js'
import type { RuntimeManager } from '../runtime/runtime-manager.js'
import { DEFAULT_ENABLED_SLASH_COMMANDS } from '../sdk/command-catalog.js'
import type { SecretRedactor } from '../security/redactor.js'
import type { SsrfValidationOptions } from '../security/ssrf-validator.js'
import {
  API_BASE_PATH,
  CLAUDE_SDK_PINNED_VERSION,
  type RoutingMode,
  type RuntimeDiagnosticsPublic,
  type WarmupState,
} from '../shared/types.js'
import {
  ApiProtocolSchema,
  ManualModelEntrySchema,
  ModelCatalogModeSchema,
  type PluginStateStore,
} from '../storage/domains.js'

const MAX_BODY_BYTES = 256 * 1024

const ModelMappingBodySchema = z.object({
  claudeModelId: z.string().min(1),
  providerModelId: z.string().min(1),
  updatedAt: z.string().optional(),
})

const UpdatePreferencesBodySchema = z.object({
  defaultProviderId: z.string().min(1).optional(),
  defaultClaudeModelId: z.string().min(1).optional(),
  defaultActualModelId: z.string().min(1).nullable().optional(),
  defaultThinkingMode: z.enum(['adaptive', 'enabled', 'disabled']).optional(),
  defaultEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().optional(),
  defaultPermissionMode: z
    .enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'])
    .optional(),
  defaultEnable1MContext: z.boolean().optional(),
  defaultOutputStyle: z.string().min(1).optional(),
  defaultAgentTeamsEnabled: z.boolean().optional(),
  defaultEnableFileCheckpointing: z.boolean().optional(),
  preferChineseThinking: z.boolean().optional(),
  loadProjectClaudeSettings: z.boolean().optional(),
  allowAutoMemory: z.boolean().optional(),
  enabledSlashCommands: z.array(z.string().min(1)).optional(),
})

const UpsertProviderBodySchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().optional(),
  kind: z.enum(['opencode-go', 'deepseek', 'generic-anthropic']).optional(),
  apiProtocol: ApiProtocolSchema.optional(),
  catalogMode: ModelCatalogModeSchema.optional(),
  baseUrl: z.string().optional(),
  authHeaderMode: z.enum(['auth-token', 'api-key']).optional(),
  enabled: z.boolean().optional(),
  defaultModel: z.string().optional(),
  selectedClaudeModelId: z.string().min(1).optional(),
  modelMappings: z.array(ModelMappingBodySchema).optional(),
  subagentModel: z.string().nullable().optional(),
  enable1MContext: z.boolean().optional(),
  customModels: z.array(z.string()).optional(),
  manualModels: z.array(ManualModelEntrySchema).optional(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  disableAdaptiveThinking: z.boolean().optional(),
  apiKey: z.string().optional(),
})

const UpdateBindingBodySchema = z.object({
  providerId: z.string().min(1).optional(),
  claudeModelId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  actualModelId: z.string().min(1).optional(),
  enable1MContext: z.boolean().optional(),
  enableFileCheckpointing: z.boolean().optional(),
  permissionMode: z
    .enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'])
    .optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().optional(),
  thinkingMode: z.enum(['adaptive', 'enabled', 'disabled']).nullable().optional(),
  outputStyle: z.string().min(1).nullable().optional(),
})

const NewSessionBodySchema = z.object({
  providerId: z.string().min(1),
  claudeModelId: z.string().min(1).optional(),
  actualModelId: z.string().min(1).optional(),
  enable1MContext: z.boolean().optional(),
  enableFileCheckpointing: z.boolean().optional(),
  permissionMode: z
    .enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'])
    .optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  thinkingMode: z.enum(['adaptive', 'enabled', 'disabled']).optional(),
  outputStyle: z.string().min(1).optional(),
  agentTeamsEnabled: z.boolean().optional(),
  cwd: z.string().min(1).optional(),
})

const ProbeBodySchema = z.object({
  modelId: z.string().min(1),
  maxLevel: z.enum(['L0', 'L1', 'L2', 'L3']).optional(),
})

const RunCommandBodySchema = z.object({
  command: z.string().min(1),
})

const ToggleMcpBodySchema = z.object({
  enabled: z.boolean(),
})

const RewindBodySchema = z.object({
  userMessageId: z.string().min(1),
  dryRun: z.boolean().optional(),
})

const OutputStyleBodySchema = z.object({
  outputStyle: z.string().min(1),
})

export interface WebRoutesDeps {
  readonly adapter: DshCompatibilityAdapter
  readonly providers: ProviderManager
  readonly claudeModels?: ClaudeModelCatalogService
  readonly credentials: CredentialManager
  readonly store: PluginStateStore
  readonly runtimeManager: RuntimeManager
  readonly claudeDelegate: ClaudeSdkAgentDelegate
  readonly redactor: SecretRedactor
  readonly ssrfOptions?: SsrfValidationOptions
  readonly pluginVersion: string
  readonly routingMode?: RoutingMode
  readonly getWarmupStatus?: () => { readonly state: WarmupState; readonly error?: string }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise<unknown>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        rejectBody(new Error('请求体超过最大允许大小（256 KB）。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        resolveBody({})
        return
      }
      try {
        resolveBody(JSON.parse(text))
      } catch (error) {
        rejectBody(new Error('无效的 JSON 请求体。', { cause: error }))
      }
    })
    req.on('error', rejectBody)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Mount authenticated plugin routes on DSH `ctx.webServer` if present.
 * Returns a disposer function that cleanly unregisters the prefix route.
 */
export function registerPluginWebRoutes(deps: WebRoutesDeps): (() => void) | undefined {
  const webServer = deps.adapter.getWebServer() as WebServer | undefined
  if (webServer === undefined || typeof webServer.register !== 'function') {
    return undefined
  }

  return webServer.register({
    kind: 'prefix',
    path: API_BASE_PATH,
    auth: 'required',
    handler: async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
        const subpath = parsedUrl.pathname.slice(API_BASE_PATH.length) || '/'
        const method = (req.method ?? 'GET').toUpperCase()

        // GET /status
        if (method === 'GET' && subpath === '/status') {
          const platform = deps.runtimeManager.getHostPlatform()
          const caps = deps.adapter.capabilities()
          let runtimeReady = false
          let runtimePath: string | undefined
          let runtimeChecksum: string | undefined
          let runtimeError: string | undefined
          let sdkVersion: string = CLAUDE_SDK_PINNED_VERSION

          try {
            const manifestInfo = deps.runtimeManager.loadSdkManifest()
            sdkVersion = manifestInfo.sdkVersion
            const existing = deps.runtimeManager
              .listMaterializedRuntimes()
              .find((r) => r.sdkVersion === sdkVersion && r.platformTriple === platform.sdkTriple)
            if (existing !== undefined) {
              runtimeReady = true
              runtimePath = `${deps.runtimeManager.runtimesRoot}/${existing.sdkVersion}/${existing.platformTriple}/${existing.binaryName}`
              runtimeChecksum = existing.sha256
            }
          } catch (error) {
            runtimeError = deps.redactor.redact(
              error instanceof Error ? error.message : String(error),
            )
          }

          const warmup = deps.getWarmupStatus?.() ?? { state: runtimeReady ? 'ready' : 'idle' }

          const diagnostics: RuntimeDiagnosticsPublic = {
            sdkVersion,
            platformTriple: platform.sdkTriple ?? 'unsupported',
            arch: platform.arch,
            libc: platform.libc,
            ...(runtimePath !== undefined ? { runtimePath } : {}),
            runtimeReady,
            ...(runtimeChecksum !== undefined ? { runtimeChecksum } : {}),
            dataDir: deps.runtimeManager.dataDir,
            dshCompatLevel: caps.compatLevel,
            routingMode: deps.routingMode ?? 'claude-only',
            warmupState: warmup.state,
            ...(warmup.error !== undefined ? { warmupError: warmup.error } : {}),
            ...(runtimeError !== undefined ? { error: runtimeError } : {}),
          }
          sendJson(res, 200, diagnostics)
          return
        }

        // GET /claude-models (?refresh=1)
        if (method === 'GET' && subpath === '/claude-models') {
          const forceRefresh = parsedUrl.searchParams.get('refresh') === '1'
          if (deps.claudeModels !== undefined) {
            const catalog = forceRefresh
              ? await deps.claudeModels.listClaudeModels(true)
              : deps.claudeModels.getCachedSnapshot()
            sendJson(res, 200, catalog)
            return
          }
          sendJson(res, 200, {
            models: [],
            source: 'sdk-verified-snapshot',
            fetchedAt: new Date().toISOString(),
            refreshError: 'Claude 模型目录服务未初始化。',
          })
          return
        }

        // GET /capabilities (global snapshot)
        if (method === 'GET' && subpath === '/capabilities') {
          const forceRefresh = parsedUrl.searchParams.get('refresh') === '1'
          if (forceRefresh && deps.claudeModels !== undefined) {
            await deps.claudeModels.listClaudeModels(true)
          }
          const configuredMcpServers = await deps.claudeDelegate.resolveConfiguredMcpServers()
          sendJson(res, 200, {
            ...deps.claudeDelegate.getGlobalCapabilitiesSnapshot(),
            configuredMcpServers,
          })
          return
        }

        // GET /preferences
        if (method === 'GET' && subpath === '/preferences') {
          const prefs = deps.store.getPreferences()
          sendJson(res, 200, {
            preferences: {
              ...prefs,
              defaultPermissionMode: prefs.defaultPermissionMode ?? 'default',
              defaultEnable1MContext: prefs.defaultEnable1MContext ?? false,
              defaultOutputStyle: prefs.defaultOutputStyle ?? 'default',
              defaultAgentTeamsEnabled: prefs.defaultAgentTeamsEnabled ?? false,
              defaultEnableFileCheckpointing: prefs.defaultEnableFileCheckpointing ?? true,
              preferChineseThinking: prefs.preferChineseThinking ?? true,
              loadProjectClaudeSettings: prefs.loadProjectClaudeSettings ?? true,
              allowAutoMemory: prefs.allowAutoMemory ?? false,
              enabledSlashCommands: prefs.enabledSlashCommands ?? [
                ...DEFAULT_ENABLED_SLASH_COMMANDS,
              ],
            },
            defaultEnabledSlashCommands: [...DEFAULT_ENABLED_SLASH_COMMANDS],
          })
          return
        }

        // PUT /preferences
        if (method === 'PUT' && subpath === '/preferences') {
          const parsed = UpdatePreferencesBodySchema.parse(await readJsonBody(req))
          const current = deps.store.getPreferences()
          const nextPatch: Record<string, unknown> = {
            ...(parsed.defaultProviderId !== undefined
              ? { defaultProviderId: parsed.defaultProviderId }
              : {}),
            ...(parsed.defaultClaudeModelId !== undefined
              ? { defaultClaudeModelId: parsed.defaultClaudeModelId }
              : {}),
            ...(parsed.defaultActualModelId !== undefined
              ? parsed.defaultActualModelId === null
                ? { defaultActualModelId: undefined }
                : { defaultActualModelId: parsed.defaultActualModelId }
              : {}),
            ...(parsed.defaultThinkingMode !== undefined
              ? { defaultThinkingMode: parsed.defaultThinkingMode }
              : {}),
            ...(parsed.defaultEffort !== undefined ? { defaultEffort: parsed.defaultEffort } : {}),
            ...(parsed.defaultPermissionMode !== undefined
              ? { defaultPermissionMode: parsed.defaultPermissionMode }
              : {}),
            ...(parsed.defaultEnable1MContext !== undefined
              ? { defaultEnable1MContext: parsed.defaultEnable1MContext }
              : {}),
            ...(parsed.defaultOutputStyle !== undefined
              ? { defaultOutputStyle: parsed.defaultOutputStyle }
              : {}),
            ...(parsed.defaultAgentTeamsEnabled !== undefined
              ? { defaultAgentTeamsEnabled: parsed.defaultAgentTeamsEnabled }
              : {}),
            ...(parsed.defaultEnableFileCheckpointing !== undefined
              ? { defaultEnableFileCheckpointing: parsed.defaultEnableFileCheckpointing }
              : {}),
            ...(parsed.preferChineseThinking !== undefined
              ? { preferChineseThinking: parsed.preferChineseThinking }
              : {}),
            ...(parsed.loadProjectClaudeSettings !== undefined
              ? { loadProjectClaudeSettings: parsed.loadProjectClaudeSettings }
              : {}),
            ...(parsed.allowAutoMemory !== undefined
              ? { allowAutoMemory: parsed.allowAutoMemory }
              : {}),
            ...(parsed.enabledSlashCommands !== undefined
              ? { enabledSlashCommands: [...new Set(parsed.enabledSlashCommands)] }
              : {}),
          }
          // When switching defaultProviderId without an explicit actualModelId, clear stale actual model from old provider
          if (
            parsed.defaultProviderId !== undefined &&
            parsed.defaultProviderId !== current.defaultProviderId &&
            parsed.defaultActualModelId === undefined
          ) {
            nextPatch['defaultActualModelId'] = undefined
          }

          const saved = deps.store.updatePreferences(
            nextPatch as Parameters<PluginStateStore['updatePreferences']>[0],
          )
          if (parsed.enabledSlashCommands !== undefined) {
            deps.claudeDelegate.refreshSlashCommandsForAllSessions()
          }
          sendJson(res, 200, {
            preferences: {
              ...saved,
              defaultPermissionMode: saved.defaultPermissionMode ?? 'default',
              defaultEnable1MContext: saved.defaultEnable1MContext ?? false,
              defaultOutputStyle: saved.defaultOutputStyle ?? 'default',
              defaultAgentTeamsEnabled: saved.defaultAgentTeamsEnabled ?? false,
              defaultEnableFileCheckpointing: saved.defaultEnableFileCheckpointing ?? true,
              preferChineseThinking: saved.preferChineseThinking ?? true,
              loadProjectClaudeSettings: saved.loadProjectClaudeSettings ?? true,
              allowAutoMemory: saved.allowAutoMemory ?? false,
              enabledSlashCommands: saved.enabledSlashCommands ?? [
                ...DEFAULT_ENABLED_SLASH_COMMANDS,
              ],
            },
            defaultEnabledSlashCommands: [...DEFAULT_ENABLED_SLASH_COMMANDS],
          })
          return
        }

        // GET /providers
        if (method === 'GET' && subpath === '/providers') {
          const providers = await deps.providers.listProvidersPublic()
          sendJson(res, 200, { providers })
          return
        }

        // POST /providers
        if (method === 'POST' && subpath === '/providers') {
          const raw = await readJsonBody(req)
          const parsed = UpsertProviderBodySchema.parse(raw)
          const saved = await deps.providers.upsertProvider({
            ...(parsed.id !== undefined ? { id: parsed.id } : {}),
            ...(parsed.name !== undefined ? { name: parsed.name } : {}),
            ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
            ...(parsed.apiProtocol !== undefined ? { apiProtocol: parsed.apiProtocol } : {}),
            ...(parsed.catalogMode !== undefined ? { catalogMode: parsed.catalogMode } : {}),
            ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
            ...(parsed.authHeaderMode !== undefined
              ? { authHeaderMode: parsed.authHeaderMode }
              : {}),
            ...(parsed.defaultModel !== undefined ? { defaultModel: parsed.defaultModel } : {}),
            ...(parsed.selectedClaudeModelId !== undefined
              ? { selectedClaudeModelId: parsed.selectedClaudeModelId }
              : {}),
            ...(parsed.modelMappings !== undefined
              ? {
                  modelMappings: parsed.modelMappings.map((m) => ({
                    claudeModelId: m.claudeModelId,
                    providerModelId: m.providerModelId,
                    ...(m.updatedAt !== undefined ? { updatedAt: m.updatedAt } : {}),
                  })),
                }
              : {}),
            ...(parsed.subagentModel !== undefined ? { subagentModel: parsed.subagentModel } : {}),
            ...(parsed.enable1MContext !== undefined
              ? { enable1MContext: parsed.enable1MContext }
              : {}),
            ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
            ...(parsed.customModels !== undefined ? { customModels: parsed.customModels } : {}),
            ...(parsed.manualModels !== undefined ? { manualModels: parsed.manualModels } : {}),
            ...(parsed.extraHeaders !== undefined ? { extraHeaders: parsed.extraHeaders } : {}),
            ...(parsed.disableAdaptiveThinking !== undefined
              ? { disableAdaptiveThinking: parsed.disableAdaptiveThinking }
              : {}),
            ...(parsed.apiKey !== undefined ? { apiKey: parsed.apiKey } : {}),
          })
          sendJson(res, 200, { provider: saved })
          return
        }

        // Match /providers/:id, /providers/:id/models, /providers/:id/probe,
        // /providers/:id/credential, /providers/:id/reset
        const providerMatch = /^\/providers\/([^/]+)(?:\/(models|probe|credential|reset))?$/.exec(
          subpath,
        )
        if (providerMatch !== null) {
          const providerId = decodeURIComponent(providerMatch[1] ?? '')
          const action = providerMatch[2]

          if (method === 'DELETE' && action === undefined) {
            await deps.providers.deleteProvider(providerId)
            sendJson(res, 200, { deleted: true, providerId })
            return
          }

          if (method === 'DELETE' && action === 'credential') {
            const updated = await deps.providers.clearProviderCredential(providerId)
            sendJson(res, 200, { provider: updated })
            return
          }

          if (method === 'POST' && action === 'reset') {
            const restored = await deps.providers.resetBuiltinDefaults(providerId)
            sendJson(res, 200, { provider: restored })
            return
          }

          if (method === 'GET' && action === 'models') {
            const forceRefresh = parsedUrl.searchParams.get('refresh') === '1'
            const catalog = await deps.providers.listModels(providerId, { forceRefresh })
            sendJson(res, 200, catalog)
            return
          }

          if (method === 'POST' && action === 'probe') {
            const provider = deps.providers.getProviderRecord(providerId)
            if (provider === undefined) {
              sendJson(res, 404, { error: `未找到供应商 "${providerId}"。` })
              return
            }
            const parsed = ProbeBodySchema.parse(await readJsonBody(req))
            const report = await probeProviderCapabilities(provider, parsed.modelId, {
              credentials: deps.credentials,
              redactor: deps.redactor,
              ...(deps.ssrfOptions !== undefined ? { ssrfOptions: deps.ssrfOptions } : {}),
              ...(parsed.maxLevel !== undefined ? { maxLevel: parsed.maxLevel } : {}),
            })
            sendJson(res, 200, report)
            return
          }
        }

        // POST /sessions/new — create a fresh Claude Session for a chosen Provider
        if (method === 'POST' && subpath === '/sessions/new') {
          const parsed = NewSessionBodySchema.parse(await readJsonBody(req))
          const created = await deps.claudeDelegate.createNewSessionForProvider({
            providerId: parsed.providerId,
            ...(parsed.claudeModelId !== undefined ? { claudeModelId: parsed.claudeModelId } : {}),
            ...(parsed.actualModelId !== undefined ? { actualModelId: parsed.actualModelId } : {}),
            ...(parsed.enable1MContext !== undefined
              ? { enable1MContext: parsed.enable1MContext }
              : {}),
            ...(parsed.enableFileCheckpointing !== undefined
              ? { enableFileCheckpointing: parsed.enableFileCheckpointing }
              : {}),
            ...(parsed.permissionMode !== undefined
              ? { permissionMode: parsed.permissionMode }
              : {}),
            ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
            ...(parsed.thinkingMode !== undefined ? { thinkingMode: parsed.thinkingMode } : {}),
            ...(parsed.outputStyle !== undefined ? { outputStyle: parsed.outputStyle } : {}),
            ...(parsed.agentTeamsEnabled !== undefined
              ? { agentTeamsEnabled: parsed.agentTeamsEnabled }
              : {}),
            ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
          })
          sendJson(res, 200, created)
          return
        }

        // Match /sessions/:sessionId/binding
        const sessionBindingMatch = /^\/sessions\/([^/]+)\/binding$/.exec(subpath)
        if (sessionBindingMatch !== null) {
          const sessionId = decodeURIComponent(sessionBindingMatch[1] ?? '')
          if (method === 'GET') {
            const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
            const existing = deps.store.getSessionBinding(sessionId)
            const displayNames =
              existing !== undefined ? resolveBindingModelDisplayNames(deps.store, existing) : {}
            sendJson(res, 200, {
              binding: existing ?? null,
              visualStatus: liveAgent?.getVisualStatus() ?? 'idle',
              ...(displayNames.actualModelDisplayName !== undefined
                ? { actualModelDisplayName: displayNames.actualModelDisplayName }
                : {}),
            })
            return
          }
          if (method === 'POST') {
            const parsed = UpdateBindingBodySchema.parse(await readJsonBody(req))
            const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
            if (liveAgent !== undefined) {
              const updated = await liveAgent.updateBinding({
                ...(parsed.providerId !== undefined ? { providerId: parsed.providerId } : {}),
                ...(parsed.claudeModelId !== undefined
                  ? { claudeModelId: parsed.claudeModelId }
                  : {}),
                ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {}),
                ...(parsed.actualModelId !== undefined
                  ? { actualModelId: parsed.actualModelId }
                  : {}),
                ...(parsed.enable1MContext !== undefined
                  ? { enable1MContext: parsed.enable1MContext }
                  : {}),
                ...(parsed.enableFileCheckpointing !== undefined
                  ? { enableFileCheckpointing: parsed.enableFileCheckpointing }
                  : {}),
                ...(parsed.permissionMode !== undefined
                  ? { permissionMode: parsed.permissionMode }
                  : {}),
                ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
                ...(parsed.thinkingMode !== undefined ? { thinkingMode: parsed.thinkingMode } : {}),
                ...(parsed.outputStyle !== undefined ? { outputStyle: parsed.outputStyle } : {}),
              })
              sendJson(res, 200, {
                binding: updated,
                visualStatus: liveAgent.getVisualStatus(),
              })
              return
            }

            const existing = deps.store.getSessionBinding(sessionId)
            const nextClaudeId =
              parsed.claudeModelId ??
              parsed.modelId ??
              existing?.claudeModelId ??
              existing?.modelId ??
              'claude-sonnet-5-5'
            const nextBinding = {
              dshSessionId: sessionId,
              ...(existing?.claudeSessionId !== undefined
                ? { claudeSessionId: existing.claudeSessionId }
                : {}),
              providerId: parsed.providerId ?? existing?.providerId ?? 'deepseek',
              ...(existing?.providerKind !== undefined
                ? { providerKind: existing.providerKind }
                : {}),
              ...(existing?.baseUrl !== undefined ? { baseUrl: existing.baseUrl } : {}),
              modelId: nextClaudeId,
              claudeModelId: nextClaudeId,
              ...(parsed.actualModelId !== undefined
                ? { actualModelId: parsed.actualModelId }
                : existing?.actualModelId !== undefined
                  ? { actualModelId: existing.actualModelId }
                  : {}),
              ...(existing?.modelOverrides !== undefined
                ? { modelOverrides: existing.modelOverrides }
                : {}),
              ...(existing?.manualMappings !== undefined
                ? { manualMappings: existing.manualMappings }
                : {}),
              enable1MContext: parsed.enable1MContext ?? existing?.enable1MContext ?? false,
              enableFileCheckpointing:
                parsed.enableFileCheckpointing ?? existing?.enableFileCheckpointing ?? true,
              permissionMode: parsed.permissionMode ?? existing?.permissionMode ?? 'default',
              ...(parsed.effort !== undefined && parsed.effort !== null
                ? { effort: parsed.effort }
                : parsed.effort === undefined && existing?.effort !== undefined
                  ? { effort: existing.effort }
                  : {}),
              ...(parsed.thinkingMode !== undefined && parsed.thinkingMode !== null
                ? { thinkingMode: parsed.thinkingMode }
                : parsed.thinkingMode === undefined && existing?.thinkingMode !== undefined
                  ? { thinkingMode: existing.thinkingMode }
                  : {}),
              ...(parsed.outputStyle !== undefined && parsed.outputStyle !== null
                ? { outputStyle: parsed.outputStyle }
                : parsed.outputStyle === undefined && existing?.outputStyle !== undefined
                  ? { outputStyle: existing.outputStyle }
                  : {}),
              updatedAt: new Date().toISOString(),
            }
            await deps.store.upsertSessionBinding(nextBinding)
            sendJson(res, 200, { binding: nextBinding, visualStatus: 'idle' })
            return
          }
        }

        // GET /sessions/:sessionId/capabilities
        const sessionCapsMatch = /^\/sessions\/([^/]+)\/capabilities$/.exec(subpath)
        if (method === 'GET' && sessionCapsMatch !== null) {
          const sessionId = decodeURIComponent(sessionCapsMatch[1] ?? '')
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent !== undefined) {
            const snapshot = await liveAgent.getCapabilitiesSnapshot()
            sendJson(res, 200, snapshot)
            return
          }
          const persistedBinding = deps.store.getSessionBinding(sessionId)
          const providerDisplayName =
            persistedBinding !== undefined
              ? deps.store.getProvider(persistedBinding.providerId)?.name
              : undefined
          const displayNames =
            persistedBinding !== undefined
              ? resolveBindingModelDisplayNames(deps.store, persistedBinding)
              : {}
          const globalCaps = deps.claudeDelegate.getGlobalCapabilitiesSnapshot()
          const configuredMcpServers = await deps.claudeDelegate.resolveConfiguredMcpServers()
          sendJson(res, 200, {
            ...globalCaps,
            configuredMcpServers,
            sessionId,
            ...(persistedBinding !== undefined
              ? {
                  sessionSnapshot: persistedBinding,
                  activeClaudeModelId: persistedBinding.claudeModelId ?? persistedBinding.modelId,
                  ...(persistedBinding.actualModelId !== undefined
                    ? { activeActualModelId: persistedBinding.actualModelId }
                    : {}),
                  ...(displayNames.actualModelDisplayName !== undefined
                    ? { actualModelDisplayName: displayNames.actualModelDisplayName }
                    : {}),
                  ...(displayNames.subagentModelDisplayName !== undefined
                    ? { subagentModelDisplayName: displayNames.subagentModelDisplayName }
                    : {}),
                  enable1MContext: persistedBinding.enable1MContext === true,
                  agentTeams: {
                    enabled: persistedBinding.agentTeamsEnabled === true,
                    ...(persistedBinding.agentTeamsEnabled === true
                      ? { teammateMode: 'in-process' as const }
                      : {}),
                    teamToolsObserved: [],
                    nativeSubagentAvailable: true,
                  },
                }
              : {}),
            ...(providerDisplayName !== undefined ? { providerDisplayName } : {}),
          })
          return
        }

        // POST /sessions/:sessionId/command
        const sessionCmdMatch = /^\/sessions\/([^/]+)\/command$/.exec(subpath)
        if (method === 'POST' && sessionCmdMatch !== null) {
          const sessionId = decodeURIComponent(sessionCmdMatch[1] ?? '')
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent === undefined) {
            sendJson(res, 404, { error: `会话 "${sessionId}" 当前未处于活跃状态，无法执行命令。` })
            return
          }
          const parsed = RunCommandBodySchema.parse(await readJsonBody(req))
          await liveAgent.executeSlashCommand(parsed.command)
          sendJson(res, 200, { submitted: true, command: parsed.command })
          return
        }

        // POST /sessions/:sessionId/mcp/:name/(reconnect|toggle)
        const sessionMcpMatch = /^\/sessions\/([^/]+)\/mcp\/([^/]+)\/(reconnect|toggle)$/.exec(
          subpath,
        )
        if (method === 'POST' && sessionMcpMatch !== null) {
          const sessionId = decodeURIComponent(sessionMcpMatch[1] ?? '')
          const serverName = decodeURIComponent(sessionMcpMatch[2] ?? '')
          const action = sessionMcpMatch[3]
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent === undefined) {
            sendJson(res, 404, { error: `会话 "${sessionId}" 当前未处于活跃状态。` })
            return
          }
          if (action === 'reconnect') {
            await liveAgent.reconnectMcpServer(serverName)
            sendJson(res, 200, { ok: true, serverName, action: 'reconnect' })
            return
          }
          const parsed = ToggleMcpBodySchema.parse(await readJsonBody(req))
          await liveAgent.toggleMcpServer(serverName, parsed.enabled)
          sendJson(res, 200, { ok: true, serverName, enabled: parsed.enabled })
          return
        }

        // POST /sessions/:sessionId/rewind
        const sessionRewindMatch = /^\/sessions\/([^/]+)\/rewind$/.exec(subpath)
        if (method === 'POST' && sessionRewindMatch !== null) {
          const sessionId = decodeURIComponent(sessionRewindMatch[1] ?? '')
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent === undefined) {
            sendJson(res, 404, { error: `会话 "${sessionId}" 当前未处于活跃状态。` })
            return
          }
          const parsed = RewindBodySchema.parse(await readJsonBody(req))
          const result = await liveAgent.rewindFiles(parsed.userMessageId, parsed.dryRun === true)
          sendJson(res, 200, { result })
          return
        }

        // POST /sessions/:sessionId/output-style
        const sessionStyleMatch = /^\/sessions\/([^/]+)\/output-style$/.exec(subpath)
        if (method === 'POST' && sessionStyleMatch !== null) {
          const sessionId = decodeURIComponent(sessionStyleMatch[1] ?? '')
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent === undefined) {
            sendJson(res, 404, { error: `会话 "${sessionId}" 当前未处于活跃状态。` })
            return
          }
          const parsed = OutputStyleBodySchema.parse(await readJsonBody(req))
          const updated = await liveAgent.updateBinding({ outputStyle: parsed.outputStyle })
          sendJson(res, 200, { binding: updated })
          return
        }

        // POST /sessions/:sessionId/tasks/:taskId/stop
        const sessionTaskStopMatch = /^\/sessions\/([^/]+)\/tasks\/([^/]+)\/stop$/.exec(subpath)
        if (method === 'POST' && sessionTaskStopMatch !== null) {
          const sessionId = decodeURIComponent(sessionTaskStopMatch[1] ?? '')
          const taskId = decodeURIComponent(sessionTaskStopMatch[2] ?? '')
          const liveAgent = deps.claudeDelegate.getLiveClaudeAgent(sessionId)
          if (liveAgent === undefined) {
            sendJson(res, 404, { error: `会话 "${sessionId}" 当前未处于活跃状态。` })
            return
          }
          await liveAgent.stopTask(taskId)
          sendJson(res, 200, { stopped: true, taskId })
          return
        }

        // POST /runtime/backup
        if (method === 'POST' && subpath === '/runtime/backup') {
          const manifest = createStateBackup(
            deps.runtimeManager.dataDir,
            'manual-ui',
            deps.pluginVersion,
          )
          sendJson(res, 200, { backup: manifest })
          return
        }

        sendJson(res, 404, { error: `未知路由 ${method} ${subpath}` })
      } catch (error) {
        const message = deps.redactor.redact(error instanceof Error ? error.message : String(error))
        sendJson(res, 400, { error: message })
      }
    },
  })
}
