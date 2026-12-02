/**
 * Host entry point for dsh-plugin-claude-agent.
 *
 * Composes all M1–M8 subsystems onto DeepSeek Harness via official Cordis/DSH seams:
 * - DshCompatibilityAdapter (ADR-005)
 * - RuntimeManager & Container Rebuild Recovery (ADR-004)
 * - CredentialManager, PluginStateStore, SecretRedactor (ADR-002)
 * - ProviderManager, ClaudeModelCatalogService & L0–L3 Capability Probe
 * - ClaudeRuntimePool & ManagedProcessSpawner
 * - ClaudeSdkAgentDelegate & Dual-Track CompositeAgentFactory (ADR-001, ADR-006)
 * - Authenticated Host HTTP Routes on `ctx.webServer`
 */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ClaudeSdkAgentDelegate } from './agent/claude-sdk-agent.js'
import { registerPluginWebRoutes } from './api/web-routes.js'
import type { AllowedMcpServerDefinition } from './bridge/mcp-bridge.js'
import { DshCompatibilityAdapter } from './compat/dsh-adapter.js'
import { CredentialManager } from './credentials/credential-manager.js'
import { CompositeAgentFactory } from './factory/composite-factory.js'
import { ProviderManager } from './providers/catalog.js'
import { ClaudeModelCatalogService } from './providers/claude-models.js'
import { inspectAndRecordContainerRecovery } from './runtime/backup-recovery.js'
import { resolvePersistentDataDir, RuntimeManager } from './runtime/runtime-manager.js'
import { ClaudeRuntimePool } from './sdk/runtime-session.js'
import { SecretRedactor } from './security/redactor.js'
import {
  CLAUDE_PRESET_ID,
  CLAUDE_SDK_PINNED_VERSION,
  PLUGIN_NAME,
  type RoutingMode,
  type WarmupState,
} from './shared/types.js'
import { PluginStateStore } from './storage/domains.js'

export const name = PLUGIN_NAME
export const PLUGIN_VERSION = '0.1.0'

export const inject = ['agents', 'sessions', 'sessionProjections'] as const

export interface PluginConfig {
  readonly dataDir?: string
  readonly routingMode?: RoutingMode
  readonly autoWarmRuntime?: boolean
  readonly maxParallelToolCalls?: number
  readonly idleSessionTtlMs?: number
  readonly allowLocalhostProviders?: boolean
  readonly mcpServers?: readonly AllowedMcpServerDefinition[]
}

export const Config: z<PluginConfig> = z.object({
  dataDir: z
    .string()
    .description('用于持久化 Claude Runtime 缓存、元数据和会话绑定快照的数据目录。'),
  routingMode: z
    .union(['claude-only', 'dual-track'])
    .default('claude-only')
    .description('全局默认 Claude Code 内核（claude-only）或双轨按 Preset 路由（dual-track）。'),
  autoWarmRuntime: z
    .boolean()
    .default(true)
    .description('启动时在后台自动校验并预热固定版本的 Claude Agent Runtime 与模型/命令目录。'),
  maxParallelToolCalls: z.number().step(1).min(1).default(10),
  idleSessionTtlMs: z.number().step(1000).min(60_000).default(1_800_000),
  allowLocalhostProviders: z.boolean().default(false),
  mcpServers: z.array(z.any()).default([]),
}) as z<PluginConfig>

export interface RuntimeWarmupStatus {
  readonly state: WarmupState
  readonly error?: string
}

export interface RelayClaudePluginServices {
  readonly adapter: DshCompatibilityAdapter
  readonly redactor: SecretRedactor
  readonly runtimeManager: RuntimeManager
  readonly store: PluginStateStore
  readonly credentials: CredentialManager
  readonly providers: ProviderManager
  readonly claudeModels: ClaudeModelCatalogService
  readonly runtimePool: ClaudeRuntimePool
  readonly claudeDelegate: ClaudeSdkAgentDelegate
  readonly factory: CompositeAgentFactory
  readonly routingMode: RoutingMode
  readonly getWarmupStatus: () => RuntimeWarmupStatus
  readonly warmupPromise?: Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    relayClaude?: RelayClaudePluginServices
  }
}

export async function apply(ctx: Context, config: PluginConfig = {}): Promise<void> {
  const adapter = new DshCompatibilityAdapter(ctx)
  const caps = adapter.capabilities()

  if (caps.compatLevel === 'incompatible') {
    throw new Error(
      `[${PLUGIN_NAME}] 不兼容的 DSH 宿主环境：缺少必需服务 [${caps.missingRequired.join(', ')}]。`,
    )
  }

  const routingMode: RoutingMode = config.routingMode ?? 'claude-only'
  const autoWarmRuntime = config.autoWarmRuntime !== false
  const dataDir = resolvePersistentDataDir(config.dataDir)
  const redactor = new SecretRedactor()
  const runtimeManager = new RuntimeManager({ dataDir })
  runtimeManager.ensureDataDirectories()

  let sdkVersion: string = CLAUDE_SDK_PINNED_VERSION
  try {
    sdkVersion = runtimeManager.loadSdkManifest().sdkVersion
  } catch (error) {
    ctx.logger.warn(
      `[${PLUGIN_NAME}] 启动时未能读取 Claude Agent SDK 清单：${redactor.redact(error instanceof Error ? error.message : String(error))}`,
    )
  }

  const recovery = inspectAndRecordContainerRecovery(dataDir, sdkVersion)
  ctx.logger.info(
    `[${PLUGIN_NAME}] Booting (mode=${routingMode}, compat=${caps.compatLevel}, rebuilt=${String(recovery.containerRebuilt)}, dataDir=${dataDir}, preservedSessions=${String(recovery.preservedSessionDirs)})`,
  )

  const store = new PluginStateStore({ adapter, stateDir: runtimeManager.stateRoot })
  await store.open()

  const credentials = new CredentialManager({
    adapter,
    fallbackSecretsFile: join(dataDir, 'secrets', 'credentials.json'),
    redactor,
  })

  const ssrfOptions = {
    allowLocalhost: config.allowLocalhostProviders === true,
  }

  const providers = new ProviderManager({
    store,
    credentials,
    ssrfOptions,
  })
  await providers.ensureBuiltinProviders()

  const claudeModels = new ClaudeModelCatalogService({ runtimeManager })

  const runtimePool = new ClaudeRuntimePool({
    idleTtlMs: config.idleSessionTtlMs ?? 1_800_000,
  })

  const claudeDelegate = new ClaudeSdkAgentDelegate({
    rootCtx: ctx,
    adapter,
    store,
    credentials,
    providers,
    claudeModels,
    runtimeManager,
    runtimePool,
    redactor,
    ssrfOptions,
    ...(config.mcpServers !== undefined ? { mcpServers: config.mcpServers } : {}),
  })
  await claudeDelegate.init()

  const factory = new CompositeAgentFactory(ctx, {
    adapter,
    claudeDelegate,
    routingMode,
    maxParallelToolCalls: config.maxParallelToolCalls ?? 10,
    presetId: CLAUDE_PRESET_ID,
  })
  await factory.start()

  let warmupStatus: RuntimeWarmupStatus = { state: 'idle' }
  let disposed = false
  let warmupPromise: Promise<void> | undefined

  if (autoWarmRuntime) {
    warmupStatus = { state: 'warming' }
    warmupPromise = runtimeManager
      .ensureVerifiedRuntime()
      .then(async (verified) => {
        if (disposed) return
        warmupStatus = { state: 'ready' }
        ctx.logger.info(
          `[${PLUGIN_NAME}] Claude runtime verified and ready (sdk=${verified.sdkVersion}, platform=${verified.platformTriple}, source=${verified.source})`,
        )
        // Discover live official Claude model IDs & full Slash Command catalog in background
        await claudeModels.listClaudeModels(true).catch(() => undefined)
      })
      .catch((error: unknown) => {
        if (disposed) return
        const safeMsg = redactor.redact(error instanceof Error ? error.message : String(error))
        warmupStatus = { state: 'failed', error: safeMsg }
        ctx.logger.warn(`[${PLUGIN_NAME}] Background Claude runtime warmup failed: ${safeMsg}`)
      })
  }

  const unregisterWebRoutes = registerPluginWebRoutes({
    adapter,
    providers,
    claudeModels,
    credentials,
    store,
    runtimeManager,
    claudeDelegate,
    redactor,
    ssrfOptions,
    pluginVersion: PLUGIN_VERSION,
    routingMode,
    getWarmupStatus: () => warmupStatus,
  })

  const services: RelayClaudePluginServices = {
    adapter,
    redactor,
    runtimeManager,
    store,
    credentials,
    providers,
    claudeModels,
    runtimePool,
    claudeDelegate,
    factory,
    routingMode,
    getWarmupStatus: () => warmupStatus,
    ...(warmupPromise !== undefined ? { warmupPromise } : {}),
  }
  ctx.provide('relayClaude', services)

  ctx.effect(() => async () => {
    disposed = true
    unregisterWebRoutes?.()
    await factory.dispose()
    await store.close()
    redactor.clear()
  })
}

export * from './shared/types.js'
export * from './runtime/platform.js'
export * from './runtime/runtime-manager.js'
export * from './runtime/backup-recovery.js'
export * from './compat/dsh-adapter.js'
export * from './factory/composite-factory.js'
export * from './security/ssrf-validator.js'
export * from './security/redactor.js'
export * from './security/env-builder.js'
export * from './credentials/credential-manager.js'
export * from './storage/domains.js'
export * from './providers/catalog.js'
export * from './providers/claude-models.js'
export * from './providers/capability-probe.js'
export * from './sdk/command-catalog.js'
export * from './sdk/process-spawner.js'
export * from './sdk/runtime-session.js'
export * from './bridge/event-stream-adapter.js'
export * from './bridge/interaction-bridge.js'
export * from './bridge/mcp-bridge.js'
export * from './agent/claude-sdk-agent.js'
export * from './api/web-routes.js'
