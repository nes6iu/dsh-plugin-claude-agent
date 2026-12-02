/**
 * Provider registry and dynamic model catalog for dsh-plugin-claude-agent.
 *
 * Architecture (2 Built-in Providers + Unlimited Independent Custom Providers):
 * 1. Built-in Providers (native presets, cannot be deleted):
 *    - DeepSeek Official (`deepseek`): `https://api.deepseek.com/anthropic`
 *      - Passes real full official Claude model ID verbatim to DeepSeek's server router.
 *      - NEVER generates local `modelOverrides`.
 *      - 1M Context capability: `supported` (DeepSeek Flash & Pro verified 1M context / 384K output).
 *    - OpenCode Go (`opencode-go`): `https://opencode.ai/inference/go/anthropic`
 *      - Dynamic real catalog from `GET https://opencode.ai/inference/go/v1/models` (NEVER fabricated on failure).
 *      - User-configured Claude Role Mappings (`modelMappings` -> `settings.modelOverrides`).
 *      - Preserves `x-opencode-session` adaptation on SDK & capability probe requests.
 * 2. Custom Providers (unlimited independent records, each with a stable generated ID):
 *    - Independent name, Base URL, API Key (server-side CredentialManager), auth header mode,
 *      API protocol (`anthropic-messages` / `openai-chat-completions` / `openai-responses`),
 *      model catalog mode (`auto` / `manual`), manual models (displayName separated from actual ID),
 *      Claude role mappings, custom headers, enable/disable toggle, and safe deletion that never
 *      mutates other providers or historical Session snapshots.
 */
import { randomUUID } from 'node:crypto'
import type { CredentialManager } from '../credentials/credential-manager.js'
import {
  safeFetch,
  validateProviderBaseUrl,
  type SsrfValidationOptions,
} from '../security/ssrf-validator.js'
import {
  BUILTIN_PROVIDER_IDS,
  CUSTOM_PROVIDER_ID,
  DEEPSEEK_PROVIDER_ID,
  OPENCODE_GO_PROVIDER_ID,
  type ApiProtocol,
  type AuthHeaderMode,
  type Context1MSupport,
  type ManualModelEntry,
  type ModelCapabilities,
  type ModelCatalogMode,
  type ModelDescriptor,
  type ModelMappingEntry,
  type ProviderConfigPublic,
  type ProviderKind,
  type SessionClaudeBinding,
  type VerificationStatus,
} from '../shared/types.js'
import {
  resolveDeepSeekTargetDisplayName,
  resolveModelDisplayName,
} from '../shared/model-display.js'
import type { PluginStateStore, StoredProviderRecord } from '../storage/domains.js'
import {
  DEFAULT_CLAUDE_MODEL_ID,
  assertValidFullClaudeModelId,
  detectModelMappingAmbiguities,
} from './claude-models.js'

export { BUILTIN_PROVIDER_IDS, CUSTOM_PROVIDER_ID, DEEPSEEK_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID }

export function resolveBindingModelDisplayNames(
  store: PluginStateStore,
  binding: SessionClaudeBinding,
): {
  readonly actualModelDisplayName?: string
  readonly subagentModelDisplayName?: string
} {
  const provider = store.getProvider(binding.providerId)
  const cache = store.getCatalogCache(binding.providerId)
  const catalogDisplayNames: Record<string, string> = {}
  if (cache !== undefined) {
    for (const m of cache.models) {
      catalogDisplayNames[m.id] = resolveModelDisplayName(m.id, { upstreamName: m.displayName })
    }
  }
  const providerKind = binding.providerKind ?? provider?.kind ?? 'generic-anthropic'
  const providerLookup = {
    kind: providerKind,
    manualModels: provider?.manualModels ?? [],
    catalogDisplayNames,
  }
  const claudeRoleId = binding.claudeModelId ?? binding.modelId
  const actualModelDisplayName =
    providerKind === 'deepseek'
      ? resolveDeepSeekTargetDisplayName(claudeRoleId)
      : binding.actualModelId !== undefined && binding.actualModelId.trim().length > 0
        ? resolveModelDisplayName(binding.actualModelId, { provider: providerLookup })
        : undefined
  const subagentModelDisplayName =
    binding.subagentModel !== undefined && binding.subagentModel.trim().length > 0
      ? resolveModelDisplayName(binding.subagentModel, { provider: providerLookup })
      : undefined
  return {
    ...(actualModelDisplayName !== undefined ? { actualModelDisplayName } : {}),
    ...(subagentModelDisplayName !== undefined ? { subagentModelDisplayName } : {}),
  }
}

export const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/v1/models'
export const DEEPSEEK_MODELS_URL = 'https://api.deepseek.com/models'

const DEFAULT_CATALOG_TTL_MS = 15 * 60 * 1000
const ONE_MILLION_TOKENS = 1_000_000

const BUILTIN_PROVIDER_ID_SET = new Set<string>(BUILTIN_PROVIDER_IDS)

export function isBuiltinProviderId(providerId: string): boolean {
  return BUILTIN_PROVIDER_ID_SET.has(providerId)
}

export function defaultBuiltinProviders(): readonly StoredProviderRecord[] {
  const now = new Date().toISOString()
  return [
    {
      id: DEEPSEEK_PROVIDER_ID,
      name: 'DeepSeek 官方',
      kind: 'deepseek',
      apiProtocol: 'anthropic-messages',
      catalogMode: 'auto',
      baseUrl: 'https://api.deepseek.com/anthropic',
      authHeaderMode: 'api-key',
      enabled: true,
      defaultModel: DEFAULT_CLAUDE_MODEL_ID,
      selectedClaudeModelId: DEFAULT_CLAUDE_MODEL_ID,
      modelMappings: [],
      enable1MContext: false,
      customModels: [],
      manualModels: [],
      verificationStatus: 'verified',
      disableAdaptiveThinking: true,
      updatedAt: now,
    },
    {
      id: OPENCODE_GO_PROVIDER_ID,
      name: 'OpenCode Go',
      kind: 'opencode-go',
      apiProtocol: 'anthropic-messages',
      catalogMode: 'auto',
      baseUrl: 'https://opencode.ai/inference/go/anthropic',
      authHeaderMode: 'auth-token',
      enabled: true,
      defaultModel: '',
      selectedClaudeModelId: DEFAULT_CLAUDE_MODEL_ID,
      modelMappings: [],
      enable1MContext: false,
      customModels: [],
      manualModels: [],
      verificationStatus: 'experimental',
      disableAdaptiveThinking: true,
      updatedAt: now,
    },
  ]
}

export function getBuiltinProviderPreset(providerId: string): StoredProviderRecord | undefined {
  return defaultBuiltinProviders().find((p) => p.id === providerId)
}

export interface UpsertProviderInput {
  /** Optional when creating a new custom provider: auto-generates a stable independent ID (`custom-<8hex>`). */
  readonly id?: string
  readonly name?: string
  readonly kind?: ProviderKind
  readonly apiProtocol?: ApiProtocol
  readonly catalogMode?: ModelCatalogMode
  /** Optional for built-in providers: leave blank/undefined to use the official default URL; provide a value to override. */
  readonly baseUrl?: string
  readonly authHeaderMode?: AuthHeaderMode
  readonly enabled?: boolean
  /**
   * For DeepSeek Official: full official Claude model ID passed verbatim to DeepSeek API.
   * For OpenCode Go / Custom: actual provider model ID (optional if managed via `modelMappings`).
   */
  readonly defaultModel?: string
  /** Real full official Claude model ID selected by user for this provider. */
  readonly selectedClaudeModelId?: string
  /** User-configured fixed manual mappings (`claudeModelId -> providerModelId`) for OpenCode Go & Custom. */
  readonly modelMappings?: readonly ModelMappingEntry[]
  /** Optional third-party subagent/team model ID (null or empty string resets to follow main model). */
  readonly subagentModel?: string | null
  /** Independent `Enable 1M Context` preference for this provider. */
  readonly enable1MContext?: boolean
  readonly customModels?: readonly string[]
  /** Structured manual model entries keeping display name separate from actual request model ID. */
  readonly manualModels?: readonly ManualModelEntry[]
  readonly verificationStatus?: VerificationStatus
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly disableAdaptiveThinking?: boolean
  /** Optional new API key; stored strictly via CredentialManager and never persisted in state JSON. */
  readonly apiKey?: string
}

export interface ProviderManagerOptions {
  readonly store: PluginStateStore
  readonly credentials: CredentialManager
  readonly ssrfOptions?: SsrfValidationOptions
  readonly catalogTtlMs?: number
  readonly fetchImpl?: typeof safeFetch
}

export interface StaleMappingWarning {
  readonly claudeModelId: string
  readonly providerModelId: string
  readonly message: string
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function extractContextMetadata(item: Record<string, unknown>): {
  readonly maxContextTokens?: number
  readonly maxOutputTokens?: number
  readonly supports1MContext: Context1MSupport
} {
  const limit =
    typeof item['limit'] === 'object' && item['limit'] !== null
      ? (item['limit'] as Record<string, unknown>)
      : undefined

  const maxContextTokens =
    readPositiveInt(limit?.['context']) ??
    readPositiveInt(item['context_length']) ??
    readPositiveInt(item['max_context_tokens']) ??
    readPositiveInt(item['context_window']) ??
    readPositiveInt(item['max_input_tokens'])

  const maxOutputTokens =
    readPositiveInt(limit?.['output']) ??
    readPositiveInt(item['max_output_tokens']) ??
    readPositiveInt(item['max_tokens'])

  const supports1MContext: Context1MSupport =
    maxContextTokens === undefined
      ? 'unverified'
      : maxContextTokens >= ONE_MILLION_TOKENS
        ? 'supported'
        : 'unsupported'

  return {
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    supports1MContext,
  }
}

function inferModelCapabilities(
  providerKind: ProviderKind,
  modelId: string,
  meta?: {
    readonly maxContextTokens?: number
    readonly maxOutputTokens?: number
    readonly supports1MContext?: Context1MSupport
  },
): ModelCapabilities {
  const lower = modelId.toLowerCase()
  if (providerKind === 'deepseek') {
    const isPro = lower.includes('pro') || lower.includes('reasoner') || lower.includes('opus')
    return {
      vision: !isPro,
      thinking: true,
      adaptiveThinking: false,
      toolCalling: true,
      maxContextTokens: meta?.maxContextTokens ?? ONE_MILLION_TOKENS,
      maxOutputTokens: meta?.maxOutputTokens ?? 393_216,
      supports1MContext: 'supported',
    }
  }
  if (lower.includes('claude')) {
    return {
      vision: true,
      thinking: true,
      adaptiveThinking: true,
      toolCalling: true,
      ...(meta?.maxContextTokens !== undefined ? { maxContextTokens: meta.maxContextTokens } : {}),
      ...(meta?.maxOutputTokens !== undefined ? { maxOutputTokens: meta.maxOutputTokens } : {}),
      supports1MContext: meta?.supports1MContext ?? 'unverified',
    }
  }
  return {
    vision: lower.includes('flash') || lower.includes('vl') || lower.includes('vision'),
    thinking:
      lower.includes('deepseek') ||
      lower.includes('r1') ||
      lower.includes('think') ||
      lower.includes('reason'),
    adaptiveThinking: false,
    toolCalling: true,
    ...(meta?.maxContextTokens !== undefined ? { maxContextTokens: meta.maxContextTokens } : {}),
    ...(meta?.maxOutputTokens !== undefined ? { maxOutputTokens: meta.maxOutputTokens } : {}),
    supports1MContext: meta?.supports1MContext ?? 'unverified',
  }
}

export function parseOpenAiStyleModelList(
  payload: unknown,
  providerId: string,
  providerKind: ProviderKind,
): ModelDescriptor[] {
  if (typeof payload !== 'object' || payload === null) return []
  const data =
    (payload as { data?: unknown; models?: unknown }).data ??
    (payload as { models?: unknown }).models
  if (!Array.isArray(data)) return []

  const results: ModelDescriptor[] = []
  const seen = new Set<string>()
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const rawId = record['id']
    if (typeof rawId !== 'string' || rawId.trim().length === 0) continue
    const id = rawId.trim()
    if (seen.has(id)) continue
    seen.add(id)
    const rawName = record['display_name'] ?? record['name']
    const upstreamName =
      typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : undefined
    const displayName = resolveModelDisplayName(
      id,
      upstreamName !== undefined ? { upstreamName } : undefined,
    )
    const meta = extractContextMetadata(record)
    results.push({
      id,
      displayName,
      providerId,
      capabilities: inferModelCapabilities(providerKind, id, meta),
      verificationStatus: providerKind === 'generic-anthropic' ? 'unverified' : 'experimental',
      source: 'dynamic',
    })
  }
  return results
}

function normalizeManualMappings(
  mappings: readonly ModelMappingEntry[] | undefined,
): ModelMappingEntry[] {
  if (mappings === undefined) return []
  const byClaudeId = new Map<string, ModelMappingEntry>()
  const now = new Date().toISOString()
  for (const entry of mappings) {
    const cleanClaudeId = assertValidFullClaudeModelId(entry.claudeModelId)
    const cleanTarget = entry.providerModelId.trim()
    if (cleanTarget.length === 0) {
      throw new Error(`映射 "${cleanClaudeId}" 的目标实际模型 ID 不能为空。`)
    }
    byClaudeId.set(cleanClaudeId, {
      claudeModelId: cleanClaudeId,
      providerModelId: cleanTarget,
      updatedAt: entry.updatedAt ?? now,
    })
  }
  return [...byClaudeId.values()]
}

function deriveCustomModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, '')
  if (/\/v1$/i.test(trimmed)) {
    return `${trimmed}/models`
  }
  if (/\/anthropic$/i.test(trimmed)) {
    return `${trimmed.slice(0, -'/anthropic'.length)}/v1/models`
  }
  return `${trimmed}/v1/models`
}

export class ProviderManager {
  private readonly store: PluginStateStore
  private readonly credentials: CredentialManager
  private readonly ssrfOptions: SsrfValidationOptions
  private readonly catalogTtlMs: number
  private readonly fetchFn: typeof safeFetch

  constructor(options: ProviderManagerOptions) {
    this.store = options.store
    this.credentials = options.credentials
    this.ssrfOptions = options.ssrfOptions ?? {}
    this.catalogTtlMs = options.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS
    this.fetchFn = options.fetchImpl ?? safeFetch
  }

  /**
   * Ensure strictly the two built-in providers (DeepSeek Official & OpenCode Go) exist on boot,
   * migrate legacy DeepSeek records smoothly, and handle legacy single `custom` slot idempotently:
   * - If a pre-existing `custom` provider has any real user configuration (URL, credential,
   *   models, or mappings), preserve it untouched as an independent custom provider record
   *   (retaining its exact ID so historical Session snapshots keep working).
   * - If an old untouched empty `custom` placeholder exists with zero config/credential, remove it
   *   so users start with a clean custom provider list.
   * - Never duplicates providers on repeated runs.
   */
  async ensureBuiltinProviders(): Promise<void> {
    for (const preset of defaultBuiltinProviders()) {
      const existing = this.store.getProvider(preset.id)
      if (existing === undefined) {
        await this.store.upsertProvider(preset)
        continue
      }

      // Smooth migration for legacy DeepSeek records that stored `deepseek-flash` / `deepseek-v4-pro`
      if (preset.id === DEEPSEEK_PROVIDER_ID) {
        const needsModelMigration =
          existing.selectedClaudeModelId === undefined ||
          !/^claude-/i.test(existing.defaultModel) ||
          (existing.modelMappings !== undefined && existing.modelMappings.length > 0)
        if (needsModelMigration) {
          const migratedClaudeId =
            existing.selectedClaudeModelId !== undefined &&
            /^claude-/i.test(existing.selectedClaudeModelId)
              ? existing.selectedClaudeModelId
              : existing.defaultModel.toLowerCase().includes('pro')
                ? 'claude-opus-5-5'
                : DEFAULT_CLAUDE_MODEL_ID
          await this.store.upsertProvider({
            ...existing,
            name: existing.name === 'DeepSeek Official' ? 'DeepSeek 官方' : existing.name,
            apiProtocol: 'anthropic-messages',
            defaultModel: migratedClaudeId,
            selectedClaudeModelId: migratedClaudeId,
            modelMappings: [],
            verificationStatus: 'verified',
            updatedAt: new Date().toISOString(),
          })
        }
      }
    }

    // Idempotent cleanup of an untouched empty legacy `custom` placeholder slot while preserving
    // any configured legacy `custom` provider intact.
    const legacyCustom = this.store.getProvider(CUSTOM_PROVIDER_ID)
    if (legacyCustom !== undefined) {
      const cred = await this.credentials.describeProviderCredential(CUSTOM_PROVIDER_ID)
      const hasConfig =
        legacyCustom.baseUrl.trim().length > 0 ||
        cred.configured ||
        legacyCustom.defaultModel.trim().length > 0 ||
        legacyCustom.customModels.length > 0 ||
        (legacyCustom.manualModels !== undefined && legacyCustom.manualModels.length > 0) ||
        (legacyCustom.modelMappings !== undefined && legacyCustom.modelMappings.length > 0) ||
        legacyCustom.enabled
      if (!hasConfig) {
        await this.store.deleteProvider(CUSTOM_PROVIDER_ID)
      }
    }
  }

  async listProvidersPublic(): Promise<ProviderConfigPublic[]> {
    const records = this.store.listProviders()
    const rank = (id: string): number => {
      if (id === DEEPSEEK_PROVIDER_ID) return 0
      if (id === OPENCODE_GO_PROVIDER_ID) return 1
      return 2
    }
    const sorted = [...records].sort((a, b) => {
      const diff = rank(a.id) - rank(b.id)
      if (diff !== 0) return diff
      return a.id.localeCompare(b.id)
    })
    return Promise.all(sorted.map((rec) => this.toPublic(rec)))
  }

  async getProviderPublic(providerId: string): Promise<ProviderConfigPublic | undefined> {
    const rec = this.store.getProvider(providerId)
    if (rec === undefined) return undefined
    return this.toPublic(rec)
  }

  getProviderRecord(providerId: string): StoredProviderRecord | undefined {
    return this.store.getProvider(providerId)
  }

  private generateCustomProviderId(): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `custom-${randomUUID().replace(/-/g, '').slice(0, 8)}`
      if (this.store.getProvider(candidate) === undefined) {
        return candidate
      }
    }
    return `custom-${randomUUID().replace(/-/g, '')}`
  }

  async upsertProvider(input: UpsertProviderInput): Promise<ProviderConfigPublic> {
    const rawId = input.id?.trim()
    const id = rawId !== undefined && rawId.length > 0 ? rawId : this.generateCustomProviderId()
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
      throw new Error(`无效的供应商 ID "${id}"：仅支持字母、数字、点、下划线和连字符。`)
    }

    const existing = this.store.getProvider(id)
    const builtin = getBuiltinProviderPreset(id)
    const isBuiltin = builtin !== undefined

    // Built-in providers keep their fixed kind & Anthropic Messages protocol;
    // any newly created or non-built-in provider is an independent custom provider.
    const kind: ProviderKind = isBuiltin
      ? builtin.kind
      : (input.kind ?? existing?.kind ?? 'generic-anthropic')
    const apiProtocol: ApiProtocol = isBuiltin
      ? 'anthropic-messages'
      : (input.apiProtocol ?? existing?.apiProtocol ?? 'anthropic-messages')
    const catalogMode: ModelCatalogMode =
      input.catalogMode ?? existing?.catalogMode ?? builtin?.catalogMode ?? 'auto'

    const resolvedName = (input.name ?? existing?.name ?? builtin?.name ?? '').trim()
    if (resolvedName.length === 0) {
      throw new Error(`供应商 "${id}" 必须提供显示名称。`)
    }

    // Validate Base URL (required for enabled custom providers; blank falls back to built-in default)
    let normalizedUrl = ''
    const hasExplicitBaseUrl = input.baseUrl !== undefined && input.baseUrl.trim().length > 0
    if (hasExplicitBaseUrl) {
      normalizedUrl = await validateProviderBaseUrl(input.baseUrl.trim(), this.ssrfOptions)
    } else if (isBuiltin && builtin.baseUrl.length > 0) {
      normalizedUrl = await validateProviderBaseUrl(builtin.baseUrl, this.ssrfOptions)
    } else if (
      existing !== undefined &&
      existing.baseUrl.trim().length > 0 &&
      input.baseUrl !== ''
    ) {
      normalizedUrl = await validateProviderBaseUrl(existing.baseUrl.trim(), this.ssrfOptions)
    } else if (!isBuiltin) {
      throw new Error(`自定义供应商 "${resolvedName}" 必须配置有效的 HTTPS API Base URL。`)
    }

    const nextEnabled = input.enabled ?? existing?.enabled ?? true
    if (!isBuiltin && nextEnabled && normalizedUrl.length === 0) {
      throw new Error(`启用自定义供应商 "${resolvedName}" 前，请先填写有效的 HTTPS API Base URL。`)
    }

    const authHeaderMode =
      input.authHeaderMode ?? existing?.authHeaderMode ?? builtin?.authHeaderMode ?? 'api-key'

    // Validate Claude model identity & per-provider model mapping policy
    let selectedClaudeModelId: string
    let resolvedDefaultModel: string
    let normalizedMappings: ModelMappingEntry[]

    if (kind === 'deepseek') {
      // DeepSeek Official: user selects a real full official Claude model ID; passed verbatim, NO modelOverrides.
      const candidateClaudeId =
        input.selectedClaudeModelId !== undefined && input.selectedClaudeModelId.trim().length > 0
          ? input.selectedClaudeModelId.trim()
          : input.defaultModel !== undefined && input.defaultModel.trim().length > 0
            ? input.defaultModel.trim()
            : (existing?.selectedClaudeModelId ??
              builtin?.selectedClaudeModelId ??
              DEFAULT_CLAUDE_MODEL_ID)
      selectedClaudeModelId = assertValidFullClaudeModelId(candidateClaudeId)
      resolvedDefaultModel = selectedClaudeModelId
      normalizedMappings = []
    } else {
      // OpenCode Go & Custom Providers: separate Claude Role Mapping (`modelOverrides`) from actual model ID
      const candidateClaudeId =
        input.selectedClaudeModelId !== undefined && input.selectedClaudeModelId.trim().length > 0
          ? input.selectedClaudeModelId.trim()
          : (existing?.selectedClaudeModelId ??
            builtin?.selectedClaudeModelId ??
            DEFAULT_CLAUDE_MODEL_ID)
      selectedClaudeModelId = assertValidFullClaudeModelId(candidateClaudeId)

      normalizedMappings =
        input.modelMappings !== undefined
          ? normalizeManualMappings(input.modelMappings)
          : existing?.modelMappings !== undefined
            ? [...existing.modelMappings]
            : []

      const mappedTargetForActive = normalizedMappings.find(
        (m) => m.claudeModelId === selectedClaudeModelId,
      )?.providerModelId

      resolvedDefaultModel =
        input.defaultModel !== undefined
          ? input.defaultModel.trim()
          : (mappedTargetForActive ?? existing?.defaultModel ?? '')
    }

    // Normalize manual model catalog entries (keeping displayName separate from actual request model ID)
    const manualModelMap = new Map<string, ManualModelEntry>()
    const sourceManual = input.manualModels ?? existing?.manualModels ?? []
    for (const entry of sourceManual) {
      const modelId = entry.id.trim()
      if (modelId.length === 0) continue
      const displayName = entry.displayName?.trim()
      manualModelMap.set(modelId, {
        id: modelId,
        ...(displayName !== undefined && displayName.length > 0 ? { displayName } : {}),
      })
    }
    const rawCustomModels = input.customModels ?? existing?.customModels ?? []
    for (const rawId of rawCustomModels) {
      const modelId = rawId.trim()
      if (modelId.length === 0) continue
      if (!manualModelMap.has(modelId)) {
        manualModelMap.set(modelId, { id: modelId })
      }
    }
    const normalizedManualModels = [...manualModelMap.values()]
    const normalizedCustomModels = normalizedManualModels.map((m) => m.id)

    const enable1MContext = input.enable1MContext ?? existing?.enable1MContext ?? false
    const resolvedSubagentModel =
      input.subagentModel !== undefined
        ? input.subagentModel === null || input.subagentModel.trim().length === 0
          ? undefined
          : input.subagentModel.trim()
        : existing?.subagentModel

    const record: StoredProviderRecord = {
      id,
      name: resolvedName,
      kind,
      apiProtocol,
      catalogMode,
      baseUrl: normalizedUrl,
      authHeaderMode,
      enabled: nextEnabled,
      defaultModel: resolvedDefaultModel,
      selectedClaudeModelId,
      modelMappings: normalizedMappings,
      ...(resolvedSubagentModel !== undefined ? { subagentModel: resolvedSubagentModel } : {}),
      enable1MContext,
      customModels: normalizedCustomModels,
      manualModels: normalizedManualModels,
      verificationStatus:
        input.verificationStatus ??
        existing?.verificationStatus ??
        (kind === 'deepseek'
          ? 'verified'
          : kind === 'generic-anthropic'
            ? 'unverified'
            : 'experimental'),
      ...(input.extraHeaders !== undefined
        ? { extraHeaders: { ...input.extraHeaders } }
        : existing?.extraHeaders !== undefined
          ? { extraHeaders: existing.extraHeaders }
          : {}),
      ...(input.disableAdaptiveThinking !== undefined
        ? { disableAdaptiveThinking: input.disableAdaptiveThinking }
        : existing?.disableAdaptiveThinking !== undefined
          ? { disableAdaptiveThinking: existing.disableAdaptiveThinking }
          : builtin?.disableAdaptiveThinking !== undefined
            ? { disableAdaptiveThinking: builtin.disableAdaptiveThinking }
            : {}),
      updatedAt: new Date().toISOString(),
    }

    await this.store.upsertProvider(record)

    if (input.apiKey !== undefined && input.apiKey.trim().length > 0) {
      await this.credentials.setProviderSecret(id, input.apiKey.trim())
    }

    return this.toPublic(record)
  }

  /**
   * Remove only the stored API key for a provider while keeping its configuration intact.
   */
  async clearProviderCredential(providerId: string): Promise<ProviderConfigPublic> {
    const existing = this.store.getProvider(providerId)
    if (existing === undefined) {
      throw new Error(`未找到供应商 "${providerId}"。`)
    }
    await this.credentials.deleteProviderSecret(providerId)
    return this.toPublic(existing)
  }

  /**
   * Restore a built-in provider back to its official default configuration without deleting its API key.
   */
  async resetBuiltinDefaults(providerId: string): Promise<ProviderConfigPublic> {
    const builtin = getBuiltinProviderPreset(providerId)
    if (builtin === undefined) {
      throw new Error(`供应商 "${providerId}" 不是内置供应商，不支持恢复内置默认配置。`)
    }
    const existing = this.store.getProvider(providerId)
    const restored: StoredProviderRecord = {
      ...builtin,
      enabled: existing?.enabled ?? true,
      customModels: [],
      manualModels: [],
      updatedAt: new Date().toISOString(),
    }
    await this.store.upsertProvider(restored)
    return this.toPublic(restored)
  }

  /**
   * Delete a custom provider safely without touching any other provider or historical Session snapshots.
   * Built-in providers (`deepseek`, `opencode-go`) cannot be deleted.
   */
  async deleteProvider(providerId: string): Promise<void> {
    if (BUILTIN_PROVIDER_ID_SET.has(providerId)) {
      throw new Error(
        `内置供应商 "${providerId}" 不可删除；请使用“停用”、“清除 API Key”或“恢复默认”操作。`,
      )
    }
    const existing = this.store.getProvider(providerId)
    if (existing === undefined) {
      throw new Error(`未找到自定义供应商 "${providerId}"。`)
    }
    await this.store.deleteProvider(providerId)
    await this.store.deleteCatalogCache(providerId)
    await this.credentials.deleteProviderSecret(providerId)

    // Clear dangling global default reference if the deleted custom provider was set as default
    // (never touches any historical Session snapshots).
    const prefs = this.store.getPreferences()
    if (prefs.defaultProviderId === providerId) {
      this.store.updatePreferences({
        defaultProviderId: undefined,
        defaultActualModelId: undefined,
      })
    }
  }

  /**
   * Validate saved manual mappings against the currently available provider model catalog.
   * Never silently overwrites stale mappings; returns explicit warnings prompting user re-selection.
   */
  validateSavedMappings(
    provider: StoredProviderRecord,
    availableModels: readonly ModelDescriptor[],
  ): StaleMappingWarning[] {
    if (provider.kind === 'deepseek') return []
    const mappings = provider.modelMappings ?? []
    if (mappings.length === 0 || availableModels.length === 0) return []

    const availableIds = new Set(availableModels.map((m) => m.id))
    const warnings: StaleMappingWarning[] = []
    for (const entry of mappings) {
      if (!availableIds.has(entry.providerModelId)) {
        warnings.push({
          claudeModelId: entry.claudeModelId,
          providerModelId: entry.providerModelId,
          message: `已保存的映射 "${entry.claudeModelId} -> ${entry.providerModelId}" 中的目标模型不在最新模型列表中，可能已下线或改名，请手动重新选择并保存。`,
        })
      }
    }
    return warnings
  }

  /**
   * List real models for a provider.
   * - OpenCode Go: fetches live `GET /v1/models`; NEVER fabricates a list on failure.
   * - DeepSeek Official: optionally fetches `GET https://api.deepseek.com/models` for informational
   *   inspection only (actual SDK model selection uses real full Claude model IDs).
   * - Custom Provider: optionally attempts `/v1/models`; if unsupported, returns empty list with
   *   a clear Chinese message instructing manual entry (NEVER fabricates a list).
   */
  async listModels(
    providerId: string,
    options: { readonly forceRefresh?: boolean } = {},
  ): Promise<{
    readonly models: readonly ModelDescriptor[]
    readonly fetchedAt?: string
    readonly refreshError?: string
    readonly staleMappingWarnings: readonly StaleMappingWarning[]
  }> {
    const provider = this.store.getProvider(providerId)
    if (provider === undefined) {
      throw new Error(`未找到供应商 "${providerId}"。`)
    }

    const cached = this.store.getCatalogCache(providerId)
    const cacheAgeMs =
      cached !== undefined ? Date.now() - Date.parse(cached.fetchedAt) : Number.POSITIVE_INFINITY
    const needsRefresh = options.forceRefresh === true || cacheAgeMs > this.catalogTtlMs

    let dynamicModels: ModelDescriptor[] =
      cached?.models.map((m) => ({
        id: m.id,
        displayName: resolveModelDisplayName(m.id, { upstreamName: m.displayName }),
        providerId,
        capabilities: {
          vision: m.vision,
          thinking: m.thinking,
          adaptiveThinking: m.adaptiveThinking,
          toolCalling: m.toolCalling,
          ...(m.maxContextTokens !== undefined ? { maxContextTokens: m.maxContextTokens } : {}),
          ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
          ...(m.supports1MContext !== undefined ? { supports1MContext: m.supports1MContext } : {}),
        },
        verificationStatus: m.verificationStatus,
        source: m.source,
      })) ?? []
    let fetchedAt = cached?.fetchedAt
    let refreshError: string | undefined

    if (needsRefresh) {
      try {
        const fetched = await this.fetchRemoteCatalog(provider)
        if (fetched !== null) {
          if (fetched.length > 0) {
            dynamicModels = fetched
            fetchedAt = new Date().toISOString()
            await this.store.setCatalogCache({
              providerId,
              fetchedAt,
              models: fetched.map((m) => ({
                id: m.id,
                displayName: m.displayName,
                vision: m.capabilities.vision,
                thinking: m.capabilities.thinking,
                adaptiveThinking: m.capabilities.adaptiveThinking,
                toolCalling: m.capabilities.toolCalling,
                ...(m.capabilities.maxContextTokens !== undefined
                  ? { maxContextTokens: m.capabilities.maxContextTokens }
                  : {}),
                ...(m.capabilities.maxOutputTokens !== undefined
                  ? { maxOutputTokens: m.capabilities.maxOutputTokens }
                  : {}),
                ...(m.capabilities.supports1MContext !== undefined
                  ? { supports1MContext: m.capabilities.supports1MContext }
                  : {}),
                verificationStatus: m.verificationStatus,
                source: m.source,
              })),
            })
          } else {
            refreshError =
              provider.kind === 'opencode-go'
                ? 'OpenCode Go 模型列表接口返回为空，请检查网络或稍后重试。'
                : '当前端点未返回可用的模型列表，请直接手动填写实际 Model ID。'
          }
        }
      } catch (error) {
        refreshError = error instanceof Error ? error.message : String(error)
      }
    }

    const merged = this.mergeModelSources(provider, dynamicModels)
    const staleMappingWarnings =
      dynamicModels.length > 0 ? this.validateSavedMappings(provider, dynamicModels) : []

    return {
      models: merged,
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      ...(refreshError !== undefined ? { refreshError } : {}),
      staleMappingWarnings,
    }
  }

  private async fetchRemoteCatalog(
    provider: StoredProviderRecord,
  ): Promise<ModelDescriptor[] | null> {
    if (provider.kind === 'opencode-go') {
      const response = await this.fetchFn(
        OPENCODE_GO_MODELS_URL,
        { method: 'GET', headers: { accept: 'application/json' } },
        this.ssrfOptions,
      )
      if (!response.ok) {
        throw new Error(
          `获取 OpenCode Go 模型列表失败（HTTP ${String(response.status)}），未伪造任何模型列表，请检查网络后重试。`,
        )
      }
      const json: unknown = await response.json()
      return parseOpenAiStyleModelList(json, provider.id, provider.kind)
    }

    if (provider.kind === 'deepseek') {
      const secret = await this.credentials.resolveProviderSecret(provider.id)
      if (secret === undefined) {
        return null
      }
      const response = await this.fetchFn(
        DEEPSEEK_MODELS_URL,
        {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${secret}`,
          },
        },
        this.ssrfOptions,
      )
      if (!response.ok) {
        throw new Error(`获取 DeepSeek 实际模型目录失败（HTTP ${String(response.status)}）。`)
      }
      const json: unknown = await response.json()
      return parseOpenAiStyleModelList(json, provider.id, provider.kind)
    }

    // Custom provider: skip remote `/v1/models` when configured in manual catalog mode
    if (provider.catalogMode === 'manual') {
      return null
    }
    if (provider.baseUrl.trim().length === 0) {
      return null
    }
    const secret = await this.credentials.resolveProviderSecret(provider.id)
    const modelsUrl = deriveCustomModelsUrl(provider.baseUrl)
    const headers: Record<string, string> = { accept: 'application/json' }
    if (secret !== undefined) {
      if (provider.authHeaderMode === 'auth-token') {
        headers['authorization'] = `Bearer ${secret}`
      } else {
        headers['x-api-key'] = secret
      }
    }
    const response = await this.fetchFn(modelsUrl, { method: 'GET', headers }, this.ssrfOptions)
    if (!response.ok) {
      throw new Error(
        `自定义供应商端点 ${modelsUrl} 未返回可用模型列表（HTTP ${String(response.status)}），请手动添加实际 Model ID。`,
      )
    }
    const json: unknown = await response.json()
    return parseOpenAiStyleModelList(json, provider.id, provider.kind)
  }

  private mergeModelSources(
    provider: StoredProviderRecord,
    dynamicModels: readonly ModelDescriptor[],
  ): ModelDescriptor[] {
    const byId = new Map<string, ModelDescriptor>()

    // 1. Real dynamic catalog entries only (NEVER inject fabricated fallback lists)
    if (provider.catalogMode !== 'manual') {
      for (const model of dynamicModels) {
        byId.set(model.id, model)
      }
    }

    // 2. Preserve user-defined manual model entries (keeping displayName separate from actual request ID)
    if (provider.kind === 'generic-anthropic') {
      for (const entry of provider.manualModels ?? []) {
        const id = entry.id.trim()
        if (id.length === 0) continue
        const existing = byId.get(id)
        if (existing !== undefined) {
          if (entry.displayName !== undefined && entry.displayName.trim().length > 0) {
            byId.set(id, { ...existing, displayName: entry.displayName.trim() })
          }
          continue
        }
        byId.set(id, {
          id,
          displayName: entry.displayName?.trim() || resolveModelDisplayName(id),
          providerId: provider.id,
          capabilities: inferModelCapabilities(provider.kind, id),
          verificationStatus: 'unverified',
          source: 'custom',
        })
      }

      const userEntered = [provider.defaultModel, ...provider.customModels]
      for (const rawId of userEntered) {
        const id = rawId.trim()
        if (id.length === 0 || byId.has(id)) continue
        byId.set(id, {
          id,
          displayName: resolveModelDisplayName(id),
          providerId: provider.id,
          capabilities: inferModelCapabilities(provider.kind, id),
          verificationStatus: 'unverified',
          source: 'custom',
        })
      }
    }

    return [...byId.values()]
  }

  /**
   * Determine 1M Context support independently per provider without assuming DeepSeek's 1M
   * capability applies to OpenCode Go or Custom providers.
   */
  resolveContext1MSupport(
    record: StoredProviderRecord,
    targetActualModelId?: string,
  ): Context1MSupport {
    if (record.kind === 'deepseek') {
      // DeepSeek Official Flash and Pro empirically support 1M Context / 384K output
      return 'supported'
    }

    const cache = this.store.getCatalogCache(record.id)
    const activeTarget =
      targetActualModelId ??
      record.modelMappings?.find((m) => m.claudeModelId === record.selectedClaudeModelId)
        ?.providerModelId ??
      record.defaultModel

    if (cache !== undefined && activeTarget.trim().length > 0) {
      const matched = cache.models.find((m) => m.id === activeTarget.trim())
      if (matched !== undefined) {
        if (matched.supports1MContext !== undefined) return matched.supports1MContext
        if (matched.maxContextTokens !== undefined) {
          return matched.maxContextTokens >= ONE_MILLION_TOKENS ? 'supported' : 'unsupported'
        }
      }
    }

    return 'unverified'
  }

  private async toPublic(record: StoredProviderRecord): Promise<ProviderConfigPublic> {
    const cred = await this.credentials.describeProviderCredential(record.id)
    const builtin = getBuiltinProviderPreset(record.id)
    const mappings = record.kind === 'deepseek' ? [] : (record.modelMappings ?? [])
    const ambiguities = record.kind === 'deepseek' ? [] : detectModelMappingAmbiguities(mappings)
    const context1MSupport = this.resolveContext1MSupport(record)
    const manualModels: ManualModelEntry[] =
      record.manualModels !== undefined && record.manualModels.length > 0
        ? record.manualModels.map((m) => ({
            id: m.id,
            ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
          }))
        : record.customModels.map((id) => ({ id }))

    const cache = this.store.getCatalogCache(record.id)
    let catalogDisplayNames: Record<string, string> | undefined
    if (cache !== undefined && cache.models.length > 0) {
      const map: Record<string, string> = {}
      for (const m of cache.models) {
        map[m.id] = resolveModelDisplayName(m.id, { upstreamName: m.displayName })
      }
      catalogDisplayNames = map
    }

    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      apiProtocol: record.apiProtocol ?? 'anthropic-messages',
      catalogMode: record.catalogMode ?? 'auto',
      baseUrl: record.baseUrl,
      authHeaderMode: record.authHeaderMode,
      enabled: record.enabled,
      hasCredential: cred.configured,
      ...(cred.hint !== undefined ? { credentialHint: cred.hint } : {}),
      defaultModel: record.defaultModel,
      ...(record.selectedClaudeModelId !== undefined
        ? { selectedClaudeModelId: record.selectedClaudeModelId }
        : {}),
      modelMappings: mappings,
      mappingAmbiguities: ambiguities,
      ...(record.subagentModel !== undefined && record.subagentModel.trim().length > 0
        ? { subagentModel: record.subagentModel.trim() }
        : {}),
      enable1MContext: record.enable1MContext === true,
      context1MSupport,
      customModels: record.customModels,
      manualModels,
      ...(catalogDisplayNames !== undefined ? { catalogDisplayNames } : {}),
      verificationStatus: record.verificationStatus,
      ...(record.extraHeaders !== undefined ? { extraHeaders: record.extraHeaders } : {}),
      ...(record.disableAdaptiveThinking !== undefined
        ? { disableAdaptiveThinking: record.disableAdaptiveThinking }
        : {}),
      ...(builtin !== undefined
        ? {
            isBuiltin: true,
            defaultBaseUrl: builtin.baseUrl,
            defaultModelPreset: builtin.defaultModel,
            baseUrlOverridden: record.baseUrl !== builtin.baseUrl,
            defaultModelOverridden: record.defaultModel !== builtin.defaultModel,
          }
        : { isBuiltin: false }),
      updatedAt: record.updatedAt,
    }
  }
}
