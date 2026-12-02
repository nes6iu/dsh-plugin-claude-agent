/**
 * Versioned persistence domain for dsh-plugin-claude-agent.
 *
 * Uses DSH official `ctx.storageDomain` (`defineDomain` + Zod schemas) when mounted,
 * and falls back to atomic JSON files under `<dataDir>/state/` for headless/standalone
 * deployments. Strictly excludes raw API keys from all tables.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { DshCompatibilityAdapter } from '../compat/dsh-adapter.js'

export const STORAGE_DOMAIN_NAME = 'relay_claude_agent'
export const STORAGE_SCHEMA_VERSION = 1

export const ModelMappingEntrySchema = z.object({
  claudeModelId: z.string().min(1),
  providerModelId: z.string().min(1),
  updatedAt: z.string().optional(),
})

export const ManualModelEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).optional(),
})

export const ApiProtocolSchema = z.enum([
  'anthropic-messages',
  'openai-chat-completions',
  'openai-responses',
])

export const ModelCatalogModeSchema = z.enum(['auto', 'manual'])

export const ProviderRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['opencode-go', 'deepseek', 'generic-anthropic']),
  apiProtocol: ApiProtocolSchema.optional(),
  catalogMode: ModelCatalogModeSchema.optional(),
  baseUrl: z.string(),
  authHeaderMode: z.enum(['auth-token', 'api-key']),
  enabled: z.boolean(),
  /** Active default model (may be empty until user selects a mapping/model for OpenCode Go or Custom). */
  defaultModel: z.string(),
  /** User-selected full official Claude model identity (e.g. `claude-sonnet-5-5`). */
  selectedClaudeModelId: z.string().min(1).optional(),
  /** User-configured fixed manual mappings (`claudeModelId -> providerModelId`) for OpenCode Go & Custom. */
  modelMappings: z.array(ModelMappingEntrySchema).optional(),
  /** Optional third-party model ID for subagents & Agent Teams teammates (empty/undefined = follow main). */
  subagentModel: z.string().min(1).optional(),
  /** Independent `Enable 1M Context` preference for this provider. */
  enable1MContext: z.boolean().optional(),
  customModels: z.array(z.string().min(1)),
  manualModels: z.array(ManualModelEntrySchema).optional(),
  verificationStatus: z.enum(['verified', 'experimental', 'unverified']),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  disableAdaptiveThinking: z.boolean().optional(),
  updatedAt: z.string(),
})

export type StoredProviderRecord = z.infer<typeof ProviderRecordSchema>

export const SessionBindingSchema = z.object({
  dshSessionId: z.string().min(1),
  claudeSessionId: z.string().min(1).optional(),
  providerId: z.string().min(1),
  providerKind: z.enum(['opencode-go', 'deepseek', 'generic-anthropic']).optional(),
  baseUrl: z.string().optional(),
  modelId: z.string().min(1),
  claudeModelId: z.string().min(1).optional(),
  actualModelId: z.string().min(1).optional(),
  subagentModel: z.string().min(1).optional(),
  modelOverrides: z.record(z.string(), z.string()).optional(),
  manualMappings: z.array(ModelMappingEntrySchema).optional(),
  enable1MContext: z.boolean().optional(),
  enableFileCheckpointing: z.boolean().optional(),
  permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  thinkingMode: z.enum(['adaptive', 'enabled', 'disabled']).optional(),
  outputStyle: z.string().min(1).optional(),
  agentTeamsEnabled: z.boolean().optional(),
  updatedAt: z.string(),
})

export type StoredSessionBinding = z.infer<typeof SessionBindingSchema>

export const PluginUserPreferencesSchema = z.object({
  defaultProviderId: z.string().min(1).optional(),
  defaultClaudeModelId: z.string().min(1).optional(),
  defaultActualModelId: z.string().min(1).optional(),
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

export type StoredPluginUserPreferences = z.infer<typeof PluginUserPreferencesSchema>

export const CatalogCacheSchema = z.object({
  providerId: z.string().min(1),
  fetchedAt: z.string(),
  models: z.array(
    z.object({
      id: z.string().min(1),
      displayName: z.string().min(1),
      vision: z.boolean(),
      thinking: z.boolean(),
      adaptiveThinking: z.boolean(),
      toolCalling: z.boolean(),
      maxContextTokens: z.number().int().positive().optional(),
      maxOutputTokens: z.number().int().positive().optional(),
      supports1MContext: z.enum(['supported', 'unsupported', 'unverified']).optional(),
      verificationStatus: z.enum(['verified', 'experimental', 'unverified']),
      source: z.enum(['dynamic', 'seeded', 'custom']),
    }),
  ),
})

export type StoredCatalogCache = z.infer<typeof CatalogCacheSchema>

export const RelayClaudeDomainSpec = defineDomain({
  name: STORAGE_DOMAIN_NAME,
  version: STORAGE_SCHEMA_VERSION,
  tables: {
    providers: domainTable(ProviderRecordSchema),
    session_bindings: domainTable(SessionBindingSchema),
    catalog_cache: domainTable(CatalogCacheSchema),
  },
})

interface FileStateSnapshot {
  readonly schemaVersion: number
  readonly providers: Record<string, StoredProviderRecord>
  readonly sessionBindings: Record<string, StoredSessionBinding>
  readonly catalogCache: Record<string, StoredCatalogCache>
}

export interface PluginStateStoreOptions {
  readonly adapter?: DshCompatibilityAdapter
  readonly stateDir?: string
}

export class PluginStateStore {
  private readonly adapter: DshCompatibilityAdapter | undefined
  private readonly stateFilePath: string | undefined
  private readonly prefsFilePath: string | undefined
  private domain: Domain<typeof RelayClaudeDomainSpec> | undefined
  private fileState: FileStateSnapshot | undefined
  private preferences: StoredPluginUserPreferences = {}

  constructor(options: PluginStateStoreOptions = {}) {
    this.adapter = options.adapter
    this.stateFilePath =
      options.stateDir !== undefined ? join(options.stateDir, 'relay-claude-state.json') : undefined
    this.prefsFilePath =
      options.stateDir !== undefined ? join(options.stateDir, 'relay-claude-prefs.json') : undefined
  }

  async open(): Promise<void> {
    if (this.prefsFilePath !== undefined && existsSync(this.prefsFilePath)) {
      try {
        const rawPrefs = readFileSync(this.prefsFilePath, 'utf8')
        this.preferences = PluginUserPreferencesSchema.parse(JSON.parse(rawPrefs))
      } catch {
        this.preferences = {}
      }
    }

    const facility = this.adapter?.getStorageDomain()
    if (facility !== undefined) {
      this.domain = await facility.open(RelayClaudeDomainSpec)
      return
    }

    if (this.stateFilePath !== undefined && existsSync(this.stateFilePath)) {
      const raw = readFileSync(this.stateFilePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error(`Invalid state file JSON at "${this.stateFilePath}".`)
      }
      const obj = parsed as Partial<FileStateSnapshot>
      const providers: Record<string, StoredProviderRecord> = {}
      for (const [k, v] of Object.entries(obj.providers ?? {})) {
        providers[k] = ProviderRecordSchema.parse(v)
      }
      const sessionBindings: Record<string, StoredSessionBinding> = {}
      for (const [k, v] of Object.entries(obj.sessionBindings ?? {})) {
        sessionBindings[k] = SessionBindingSchema.parse(v)
      }
      const catalogCache: Record<string, StoredCatalogCache> = {}
      for (const [k, v] of Object.entries(obj.catalogCache ?? {})) {
        catalogCache[k] = CatalogCacheSchema.parse(v)
      }
      this.fileState = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        providers,
        sessionBindings,
        catalogCache,
      }
    } else {
      this.fileState = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        providers: {},
        sessionBindings: {},
        catalogCache: {},
      }
    }
  }

  async close(): Promise<void> {
    if (this.domain !== undefined) {
      const d = this.domain
      this.domain = undefined
      await d.close()
    }
  }

  listProviders(): StoredProviderRecord[] {
    if (this.domain !== undefined) {
      return [...this.domain.table('providers').entries()].map(([, value]) => value)
    }
    return Object.values(this.requireFileState().providers)
  }

  getProvider(providerId: string): StoredProviderRecord | undefined {
    if (this.domain !== undefined) {
      return this.domain.table('providers').get(providerId)
    }
    return this.requireFileState().providers[providerId]
  }

  async upsertProvider(record: StoredProviderRecord): Promise<void> {
    const validated = ProviderRecordSchema.parse(record)
    if (this.domain !== undefined) {
      await this.domain.table('providers').put(validated.id, validated)
      return
    }
    const state = this.requireFileState()
    state.providers[validated.id] = validated
    this.flushFileState()
  }

  async deleteProvider(providerId: string): Promise<void> {
    if (this.domain !== undefined) {
      await this.domain.table('providers').delete(providerId)
      return
    }
    const state = this.requireFileState()
    const { [providerId]: _removed, ...rest } = state.providers
    this.fileState = { ...state, providers: rest }
    this.flushFileState()
  }

  listSessionBindings(): StoredSessionBinding[] {
    if (this.domain !== undefined) {
      return [...this.domain.table('session_bindings').entries()].map(([, value]) => value)
    }
    return Object.values(this.requireFileState().sessionBindings)
  }

  getSessionBinding(dshSessionId: string): StoredSessionBinding | undefined {
    if (this.domain !== undefined) {
      return this.domain.table('session_bindings').get(dshSessionId)
    }
    return this.requireFileState().sessionBindings[dshSessionId]
  }

  async upsertSessionBinding(
    binding: Omit<StoredSessionBinding, 'manualMappings' | 'modelOverrides'> & {
      readonly manualMappings?:
        | readonly {
            readonly claudeModelId: string
            readonly providerModelId: string
            readonly updatedAt?: string | undefined
          }[]
        | undefined
      readonly modelOverrides?: Readonly<Record<string, string>> | undefined
    },
  ): Promise<void> {
    const validated = SessionBindingSchema.parse(binding)
    if (this.domain !== undefined) {
      await this.domain.table('session_bindings').put(validated.dshSessionId, validated)
      return
    }
    const state = this.requireFileState()
    state.sessionBindings[validated.dshSessionId] = validated
    this.flushFileState()
  }

  async deleteSessionBinding(dshSessionId: string): Promise<void> {
    if (this.domain !== undefined) {
      await this.domain.table('session_bindings').delete(dshSessionId)
      return
    }
    const state = this.requireFileState()
    const { [dshSessionId]: _removed, ...rest } = state.sessionBindings
    this.fileState = { ...state, sessionBindings: rest }
    this.flushFileState()
  }

  getCatalogCache(providerId: string): StoredCatalogCache | undefined {
    if (this.domain !== undefined) {
      return this.domain.table('catalog_cache').get(providerId)
    }
    return this.requireFileState().catalogCache[providerId]
  }

  async setCatalogCache(entry: StoredCatalogCache): Promise<void> {
    const validated = CatalogCacheSchema.parse(entry)
    if (this.domain !== undefined) {
      await this.domain.table('catalog_cache').put(validated.providerId, validated)
      return
    }
    const state = this.requireFileState()
    state.catalogCache[validated.providerId] = validated
    this.flushFileState()
  }

  async deleteCatalogCache(providerId: string): Promise<void> {
    if (this.domain !== undefined) {
      await this.domain.table('catalog_cache').delete(providerId)
      return
    }
    const state = this.requireFileState()
    if (state.catalogCache[providerId] === undefined) return
    const { [providerId]: _removed, ...rest } = state.catalogCache
    this.fileState = { ...state, catalogCache: rest }
    this.flushFileState()
  }

  getPreferences(): StoredPluginUserPreferences {
    return { ...this.preferences }
  }

  updatePreferences(patch: Partial<StoredPluginUserPreferences>): StoredPluginUserPreferences {
    const merged: StoredPluginUserPreferences = {
      ...this.preferences,
      ...patch,
    }
    const validated = PluginUserPreferencesSchema.parse(merged)
    this.preferences = validated
    if (this.prefsFilePath !== undefined) {
      const dir = join(this.prefsFilePath, '..')
      mkdirSync(dir, { recursive: true })
      const tmp = `${this.prefsFilePath}.${String(process.pid)}.${String(Date.now())}.tmp`
      writeFileSync(tmp, JSON.stringify(validated, null, 2), 'utf8')
      renameSync(tmp, this.prefsFilePath)
    }
    return { ...this.preferences }
  }

  private requireFileState(): FileStateSnapshot {
    if (this.fileState === undefined) {
      throw new Error('PluginStateStore has not been opened yet; call open() first.')
    }
    return this.fileState
  }

  private flushFileState(): void {
    if (this.stateFilePath === undefined || this.fileState === undefined) return
    const dir = join(this.stateFilePath, '..')
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.stateFilePath}.${String(process.pid)}.${String(Date.now())}.tmp`
    writeFileSync(tmp, JSON.stringify(this.fileState, null, 2), 'utf8')
    renameSync(tmp, this.stateFilePath)
  }
}
