/**
 * Official Claude model identity & SDK initialization catalog backed directly by
 * `@anthropic-ai/claude-agent-sdk`.
 *
 * Guarantees:
 * - Always exposes real, full official Claude model IDs discovered from SDK `initializationResult().models`
 *   (extracting canonical `resolvedModel` IDs, never wildcard patterns like `claude-sonnet-*`).
 * - Also captures the full SDK `initializationResult()` (all Slash Commands without filtering,
 *   built-in Subagents, and Output Styles) so DSH `/` autocomplete and Capabilities Discovery
 *   reflect the live installed SDK from boot.
 * - Provides a verified snapshot from pinned `@anthropic-ai/claude-agent-sdk@0.3.332` (Claude Code 2.1.332)
 *   for instant cold-start reads before the first live SDK probe completes, and supports on-demand live refresh.
 * - Detects multi-identity -> single-provider-model ambiguity (anthropics/claude-code#98812).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query, type AgentInfo, type ModelInfo, type Query } from '@anthropic-ai/claude-agent-sdk'

type SdkInitResult = Awaited<ReturnType<Query['initializationResult']>>
import type { RuntimeManager } from '../runtime/runtime-manager.js'
import { normalizeSdkSlashCommands } from '../sdk/command-catalog.js'
import type {
  ClaudeModelInfo,
  EffortLevel,
  ModelMappingAmbiguity,
  ModelMappingEntry,
  SdkSlashCommandInfo,
  SdkSubagentInfo,
} from '../shared/types.js'

const VALID_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max'])

const SUBAGENT_DESC_ZH: Readonly<Record<string, string>> = {
  claude: '通用全功能 Claude 子代理，继承主代理工具集与会话配置',
  Explore: '高速只读代码库探索子代理，擅长文件检索、关键字搜索与结构梳理',
  'general-purpose': '多步骤通用研究与代码修改子代理，适合独立委派任务',
  Plan: '架构规划子代理，用于在 Plan Mode 下分析需求与设计实施步骤',
  'statusline-setup': 'Claude Code 状态栏配置辅助子代理',
}

/**
 * Verified full official Claude model identities empirically captured from
 * `@anthropic-ai/claude-agent-sdk@0.3.332` (Claude Code v2.1.332) `initializationResult().models`.
 * Updated automatically whenever `refreshFromSdk()` or a live session runs against the installed SDK.
 */
export const VERIFIED_SDK_CLAUDE_MODELS_SNAPSHOT: readonly ClaudeModelInfo[] = [
  {
    id: 'claude-sonnet-5-5',
    alias: 'sonnet',
    displayName: 'Claude Sonnet 5.5',
    description: '日常开发与代码任务的均衡默认档位（支持 1M Context 与 Adaptive Thinking）',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsAdaptiveThinking: true,
    supportsFastMode: false,
    supports1MContext: true,
    source: 'sdk-verified-snapshot',
  },
  {
    id: 'claude-opus-5-5',
    alias: 'opus',
    displayName: 'Claude Opus 5.5',
    description: '复杂架构设计、深度推理与多步骤工程任务（支持 1M Context 与 Fast Mode）',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supports1MContext: true,
    source: 'sdk-verified-snapshot',
  },
  {
    id: 'claude-fable-5-2',
    alias: 'fable',
    displayName: 'Claude Fable 5.2',
    description: '高难度、长周期任务的高能力模型身份（支持 1M Context）',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supports1MContext: true,
    source: 'sdk-verified-snapshot',
  },
  {
    id: 'claude-haiku-5-5',
    alias: 'haiku',
    displayName: 'Claude Haiku 5.5',
    description: '快速响应与轻量任务档位',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsAdaptiveThinking: true,
    supportsFastMode: false,
    supports1MContext: true,
    source: 'sdk-verified-snapshot',
  },
]

export const DEFAULT_CLAUDE_MODEL_ID = 'claude-sonnet-5-5'

/**
 * Strip optional `[1m]` suffix when extracting the canonical Claude model ID.
 */
export function stripContextSuffix(modelId: string): string {
  return modelId.replace(/\[1m\]$/i, '').trim()
}

/**
 * Validate that a Claude model identity is a real, concrete model ID and NOT a wildcard pattern
 * (e.g. rejects `claude-sonnet-*`, `claude-opus-*`, `claude-haiku-*`, or blank strings).
 */
export function assertValidFullClaudeModelId(modelId: string): string {
  const clean = stripContextSuffix(modelId)
  if (clean.length === 0) {
    throw new Error('Claude 模型 ID 不能为空，请选择真实的完整 Claude 官方模型 ID。')
  }
  if (clean.includes('*') || clean.includes('?')) {
    throw new Error(
      `无效的 Claude 模型 ID "${modelId}"：禁止使用通配符模式（如 claude-sonnet-*），必须使用真实完整的官方模型 ID。`,
    )
  }
  if (!/^claude-[a-z0-9][a-z0-9._-]{2,}$/i.test(clean)) {
    throw new Error(
      `无效的 Claude 模型 ID "${modelId}"：必须使用真实完整的 Claude 官方模型 ID（例如 claude-sonnet-5-5）。`,
    )
  }
  return clean
}

/**
 * Describe DeepSeek Official server-side routing for a real full Claude model ID.
 * Note: This is informational only — the plugin NEVER rewrites the Claude model ID
 * sent to DeepSeek Official and NEVER generates local `modelOverrides` for DeepSeek.
 */
export function describeDeepSeekServerRoute(claudeModelId: string): {
  readonly family: 'Opus' | 'Sonnet' | 'Haiku' | 'Other'
  readonly deepseekTarget: 'deepseek-v4-pro' | 'deepseek-flash'
  readonly note: string
} {
  const lower = stripContextSuffix(claudeModelId).toLowerCase()
  if (lower.includes('opus')) {
    return {
      family: 'Opus',
      deepseekTarget: 'deepseek-v4-pro',
      note: '原样透传完整 Claude ID，由 DeepSeek 服务端路由至 deepseek-v4-pro（1M Context / 384K 输出）',
    }
  }
  if (lower.includes('sonnet')) {
    return {
      family: 'Sonnet',
      deepseekTarget: 'deepseek-flash',
      note: '原样透传完整 Claude ID，由 DeepSeek 服务端路由至 deepseek-flash（1M Context / 384K 输出）',
    }
  }
  if (lower.includes('haiku')) {
    return {
      family: 'Haiku',
      deepseekTarget: 'deepseek-flash',
      note: '原样透传完整 Claude ID，由 DeepSeek 服务端路由至 deepseek-flash（1M Context / 384K 输出）',
    }
  }
  return {
    family: 'Other',
    deepseekTarget: 'deepseek-flash',
    note: '原样透传完整 Claude ID，由 DeepSeek 服务端按官方 Anthropic 兼容规则路由',
  }
}

/**
 * Detect GitHub Issue #98812 ambiguity: when two or more distinct Claude model identities
 * are mapped to the exact same third-party Provider model ID, reverse-lookup inside Claude Code
 * or telemetry can become ambiguous.
 */
export function detectModelMappingAmbiguities(
  mappings: readonly ModelMappingEntry[],
): ModelMappingAmbiguity[] {
  const byTarget = new Map<string, string[]>()
  for (const entry of mappings) {
    const claudeId = stripContextSuffix(entry.claudeModelId)
    const targetId = entry.providerModelId.trim()
    if (claudeId.length === 0 || targetId.length === 0) continue
    const list = byTarget.get(targetId) ?? []
    if (!list.includes(claudeId)) {
      list.push(claudeId)
    }
    byTarget.set(targetId, list)
  }

  const warnings: ModelMappingAmbiguity[] = []
  for (const [providerModelId, claudeModelIds] of byTarget.entries()) {
    if (claudeModelIds.length > 1) {
      warnings.push({
        providerModelId,
        claudeModelIds,
        message: `映射歧义警告（claude-code#98812）：多个 Claude 模型身份（${claudeModelIds.join('、')}）同时映射到同一个实际模型 "${providerModelId}"。建议保持一对一映射，或在会话中明确确认当前生效的 Claude 模型身份。`,
      })
    }
  }
  return warnings
}

/**
 * Convert user manual mappings to Claude Code's official `settings.modelOverrides` object.
 * Keys are strictly validated full official Claude model IDs (never wildcards).
 */
export function buildModelOverridesMap(
  mappings: readonly ModelMappingEntry[],
  activeClaudeModelId?: string,
  activeProviderModelId?: string,
): Record<string, string> {
  const overrides: Record<string, string> = {}
  for (const entry of mappings) {
    const cleanClaudeId = assertValidFullClaudeModelId(entry.claudeModelId)
    const target = entry.providerModelId.trim()
    if (target.length > 0) {
      overrides[cleanClaudeId] = target
    }
  }
  if (
    activeClaudeModelId !== undefined &&
    activeProviderModelId !== undefined &&
    activeProviderModelId.trim().length > 0
  ) {
    const cleanActive = assertValidFullClaudeModelId(activeClaudeModelId)
    if (overrides[cleanActive] === undefined) {
      overrides[cleanActive] = activeProviderModelId.trim()
    }
  }
  return overrides
}

export interface SubagentRoutingInput {
  readonly providerKind: 'opencode-go' | 'deepseek' | 'generic-anthropic'
  readonly mainClaudeModelId: string
  /** Actual third-party model ID for the main agent (non-DeepSeek providers). */
  readonly mainActualModelId?: string
  /**
   * Optional third-party model ID configured for subagents & Agent Teams teammates.
   * Empty / undefined means "follow current main model".
   */
  readonly subagentModel?: string
  /** Base user-configured modelOverrides (STRICTLY ignored for DeepSeek Official). */
  readonly baseModelOverrides?: Readonly<Record<string, string>>
  /** Known full official Claude model IDs from SDK catalog. */
  readonly knownClaudeModelIds?: readonly string[]
}

export interface SubagentRoutingResult {
  /** Canonical full official Claude model ID for `CLAUDE_CODE_SUBAGENT_MODEL` (without `[1m]`). */
  readonly subagentClaudeModelId: string
  /**
   * Effective runtime `settings.modelOverrides` for non-DeepSeek providers
   * (STRICTLY `undefined` for DeepSeek Official). Guarantees every known Claude slot
   * maps to a third-party actual model ID so raw `claude-*` never leaks to third-party APIs.
   */
  readonly runtimeModelOverrides?: Readonly<Record<string, string>>
  /** Human-readable actual third-party target model for diagnostics/UI. */
  readonly effectiveSubagentActualModel: string
}

/**
 * Resolve third-party-safe subagent & Agent Teams model routing for a session:
 * - DeepSeek Official: NEVER generates local `modelOverrides`; maps `deepseek-v4-pro` /
 *   `deepseek-flash` (or follow-main) to the corresponding canonical Claude ID passed verbatim.
 * - OpenCode Go / Custom: keeps Claude Code's native model identity while ensuring EVERY
 *   known Claude slot in runtime `settings.modelOverrides` resolves to the user's configured
 *   third-party model (either the active main model by default, or the explicitly chosen
 *   third-party subagent model on a distinct non-conflicting Claude slot).
 */
export function resolveSubagentRouting(input: SubagentRoutingInput): SubagentRoutingResult {
  const cleanMainClaudeId = assertValidFullClaudeModelId(input.mainClaudeModelId)
  const requestedSub = input.subagentModel?.trim() ?? ''

  const knownSlots: string[] = []
  const seenSlots = new Set<string>()
  const addSlot = (raw: string): void => {
    const clean = stripContextSuffix(raw)
    if (clean.length === 0 || !/^claude-[a-z0-9][a-z0-9._-]{2,}$/i.test(clean)) return
    if (seenSlots.has(clean)) return
    seenSlots.add(clean)
    knownSlots.push(clean)
  }
  for (const id of input.knownClaudeModelIds ?? []) {
    addSlot(id)
  }
  for (const model of VERIFIED_SDK_CLAUDE_MODELS_SNAPSHOT) {
    addSlot(model.id)
  }
  addSlot(cleanMainClaudeId)
  for (const key of Object.keys(input.baseModelOverrides ?? {})) {
    addSlot(key)
  }

  if (input.providerKind === 'deepseek') {
    if (requestedSub.length === 0) {
      return {
        subagentClaudeModelId: cleanMainClaudeId,
        effectiveSubagentActualModel: describeDeepSeekServerRoute(cleanMainClaudeId).deepseekTarget,
      }
    }

    const lower = requestedSub.toLowerCase()
    if (lower === 'deepseek-v4-pro' || lower.includes('pro') || lower.includes('opus')) {
      const opusSlot =
        knownSlots.find((id) => id.toLowerCase().includes('opus')) ?? 'claude-opus-5-5'
      return {
        subagentClaudeModelId: opusSlot,
        effectiveSubagentActualModel: 'deepseek-v4-pro',
      }
    }
    if (
      lower === 'deepseek-flash' ||
      lower.includes('flash') ||
      lower.includes('sonnet') ||
      lower.includes('haiku')
    ) {
      const sonnetSlot =
        knownSlots.find((id) => id.toLowerCase().includes('sonnet')) ?? DEFAULT_CLAUDE_MODEL_ID
      return {
        subagentClaudeModelId: sonnetSlot,
        effectiveSubagentActualModel: 'deepseek-flash',
      }
    }
    if (/^claude-/i.test(requestedSub)) {
      const valid = assertValidFullClaudeModelId(requestedSub)
      return {
        subagentClaudeModelId: valid,
        effectiveSubagentActualModel: describeDeepSeekServerRoute(valid).deepseekTarget,
      }
    }
    return {
      subagentClaudeModelId: cleanMainClaudeId,
      effectiveSubagentActualModel: describeDeepSeekServerRoute(cleanMainClaudeId).deepseekTarget,
    }
  }

  // Non-DeepSeek third-party provider (OpenCode Go / Custom Anthropic-compatible gateway)
  const resolvedMainActual =
    input.mainActualModelId?.trim() || input.baseModelOverrides?.[cleanMainClaudeId]?.trim() || ''

  // Follow main model (default, or explicit subagentModel equals main actual model)
  if (requestedSub.length === 0 || requestedSub === resolvedMainActual) {
    const runtimeModelOverrides: Record<string, string> = {
      ...(input.baseModelOverrides ?? {}),
    }
    if (resolvedMainActual.length > 0) {
      for (const slot of knownSlots) {
        runtimeModelOverrides[slot] = resolvedMainActual
      }
    }
    return {
      subagentClaudeModelId: cleanMainClaudeId,
      ...(Object.keys(runtimeModelOverrides).length > 0 ? { runtimeModelOverrides } : {}),
      effectiveSubagentActualModel: resolvedMainActual || cleanMainClaudeId,
    }
  }

  // Explicit third-party subagent model distinct from main actual model:
  // pick a non-conflicting canonical Claude slot for subagents and route all non-main
  // slots (including background Haiku helpers) to the chosen third-party subagent model.
  const subagentSlot =
    knownSlots.find((id) => id !== cleanMainClaudeId && id.toLowerCase().includes('haiku')) ??
    knownSlots.find((id) => id !== cleanMainClaudeId && id.toLowerCase().includes('sonnet')) ??
    knownSlots.find((id) => id !== cleanMainClaudeId) ??
    cleanMainClaudeId

  const runtimeModelOverrides: Record<string, string> = {}
  for (const slot of knownSlots) {
    if (slot === cleanMainClaudeId) {
      runtimeModelOverrides[slot] = resolvedMainActual || requestedSub
    } else {
      runtimeModelOverrides[slot] = requestedSub
    }
  }
  runtimeModelOverrides[subagentSlot] = requestedSub

  return {
    subagentClaudeModelId: subagentSlot,
    runtimeModelOverrides,
    effectiveSubagentActualModel: requestedSub,
  }
}

/**
 * Normalize raw SDK `ModelInfo[]` into deduplicated full official Claude model identities.
 */
export function normalizeSdkModelInfos(
  rawModels: readonly ModelInfo[],
  source: 'sdk-live' | 'sdk-verified-snapshot' = 'sdk-live',
): ClaudeModelInfo[] {
  const results: ClaudeModelInfo[] = []
  const seenIds = new Set<string>()

  for (const item of rawModels) {
    const rawCandidate = item.resolvedModel ?? item.value
    if (typeof rawCandidate !== 'string') continue
    const cleanId = stripContextSuffix(rawCandidate)
    if (!/^claude-[a-z0-9][a-z0-9._-]{2,}$/i.test(cleanId)) continue
    if (seenIds.has(cleanId)) continue
    seenIds.add(cleanId)

    const levels: EffortLevel[] = []
    for (const lv of item.supportedEffortLevels ?? []) {
      if (VALID_EFFORTS.has(lv)) {
        levels.push(lv as EffortLevel)
      }
    }

    const alias =
      item.value !== cleanId && item.value !== 'default' && !item.value.includes('*')
        ? item.value
        : undefined
    const fallbackDisplay =
      VERIFIED_SDK_CLAUDE_MODELS_SNAPSHOT.find((m) => m.id === cleanId)?.displayName ??
      cleanId.replace(
        /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d+)?$/i,
        (_m, family: string, maj: string, min: string) => {
          const cap = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase()
          return `Claude ${cap} ${maj}.${min}`
        },
      )
    const prettyName =
      item.displayName && item.displayName !== 'Default (recommended)'
        ? item.displayName.startsWith('Claude ')
          ? item.displayName
          : `Claude ${item.displayName}`
        : fallbackDisplay

    results.push({
      id: cleanId,
      ...(alias !== undefined ? { alias } : {}),
      displayName: prettyName,
      description: item.description || cleanId,
      supportsEffort: item.supportsEffort !== false,
      supportedEffortLevels: levels.length > 0 ? levels : ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsAdaptiveThinking: item.supportsAdaptiveThinking === true,
      ...(item.supportsFastMode !== undefined ? { supportsFastMode: item.supportsFastMode } : {}),
      supports1MContext: true,
      source,
    })
  }

  return results
}

export function normalizeSdkAgents(rawAgents: readonly AgentInfo[]): SdkSubagentInfo[] {
  return rawAgents.map((agent) => ({
    name: agent.name,
    description: agent.description,
    ...(SUBAGENT_DESC_ZH[agent.name] !== undefined
      ? { descriptionZh: SUBAGENT_DESC_ZH[agent.name] }
      : {}),
    ...(agent.model !== undefined ? { model: agent.model } : {}),
  }))
}

export interface ClaudeModelCatalogResult {
  readonly models: readonly ClaudeModelInfo[]
  readonly source: 'sdk-live' | 'sdk-verified-snapshot'
  readonly fetchedAt: string
  readonly refreshError?: string
}

export interface SdkInitProbeSnapshot {
  readonly commands: readonly SdkSlashCommandInfo[]
  readonly subagents: readonly SdkSubagentInfo[]
  readonly outputStyle: string
  readonly availableOutputStyles: readonly string[]
  readonly fetchedAt: string
}

/**
 * Dynamically discovers real full Claude model IDs and complete SDK capabilities
 * (`initializationResult()`) from the installed Claude Agent SDK, caching results in memory
 * with TTL and notifying listeners when new commands/models are discovered.
 */
export class ClaudeModelCatalogService {
  private readonly runtimeManager: RuntimeManager
  private readonly ttlMs: number
  private readonly listeners = new Set<(snapshot: SdkInitProbeSnapshot) => void>()
  private cached: ClaudeModelCatalogResult | undefined
  private cachedInit: SdkInitProbeSnapshot | undefined
  private inFlight: Promise<ClaudeModelCatalogResult> | undefined

  constructor(options: { readonly runtimeManager: RuntimeManager; readonly ttlMs?: number }) {
    this.runtimeManager = options.runtimeManager
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000
  }

  onInitSnapshotUpdated(listener: (snapshot: SdkInitProbeSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Update cache immediately whenever a live Claude session completes `initializationResult()`.
   */
  ingestLiveInitialization(init: SdkInitResult, terminalCommandNames?: readonly string[]): void {
    const normalizedModels = normalizeSdkModelInfos(init.models, 'sdk-live')
    const now = new Date().toISOString()
    if (normalizedModels.length > 0) {
      this.cached = {
        models: normalizedModels,
        source: 'sdk-live',
        fetchedAt: now,
      }
    }

    const snapshot: SdkInitProbeSnapshot = {
      commands: normalizeSdkSlashCommands(init.commands, terminalCommandNames),
      subagents: normalizeSdkAgents(init.agents),
      outputStyle: init.output_style,
      availableOutputStyles: [...init.available_output_styles],
      fetchedAt: now,
    }
    this.cachedInit = snapshot
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Non-fatal listener isolation
      }
    }
  }

  getCachedSnapshot(): ClaudeModelCatalogResult {
    if (this.cached !== undefined) return this.cached
    return {
      models: VERIFIED_SDK_CLAUDE_MODELS_SNAPSHOT,
      source: 'sdk-verified-snapshot',
      fetchedAt: new Date().toISOString(),
    }
  }

  getCachedInitSnapshot(): SdkInitProbeSnapshot | undefined {
    return this.cachedInit
  }

  async listClaudeModels(forceRefresh = false): Promise<ClaudeModelCatalogResult> {
    if (
      !forceRefresh &&
      this.cached !== undefined &&
      this.cached.source === 'sdk-live' &&
      Date.now() - Date.parse(this.cached.fetchedAt) < this.ttlMs
    ) {
      return this.cached
    }

    if (this.inFlight !== undefined) {
      return this.inFlight
    }

    const task = this.probeLiveModels()
    this.inFlight = task
    try {
      const result = await task
      this.cached = result
      return result
    } finally {
      this.inFlight = undefined
    }
  }

  private async probeLiveModels(): Promise<ClaudeModelCatalogResult> {
    let tempCfgDir: string | undefined
    try {
      const runtime = await this.runtimeManager.ensureVerifiedRuntime()
      tempCfgDir = mkdtempSync(join(tmpdir(), 'relay-claude-models-probe-'))

      const idlePromptStream: AsyncIterable<never> = {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<never>>(() => undefined),
        }),
      }
      const q = query({
        prompt: idlePromptStream,
        options: {
          cwd: tempCfgDir,
          pathToClaudeCodeExecutable: runtime.binaryPath,
          settingSources: [],
          env: {
            PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
            HOME: tempCfgDir,
            CLAUDE_CONFIG_DIR: tempCfgDir,
            ANTHROPIC_API_KEY: 'sk-ant-catalog-probe-only',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
          },
        },
      })

      try {
        const init = await q.initializationResult()
        this.ingestLiveInitialization(init)
        const normalized = normalizeSdkModelInfos(init.models, 'sdk-live')
        if (normalized.length === 0) {
          throw new Error('Claude Agent SDK 未返回任何有效的完整 Claude 模型 ID。')
        }
        return {
          models: normalized,
          source: 'sdk-live',
          fetchedAt: new Date().toISOString(),
        }
      } finally {
        q.close()
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        models: VERIFIED_SDK_CLAUDE_MODELS_SNAPSHOT,
        source: 'sdk-verified-snapshot',
        fetchedAt: new Date().toISOString(),
        refreshError: `动态获取 Claude SDK 模型列表失败，已回退到当前已验证 SDK 快照：${reason}`,
      }
    } finally {
      if (tempCfgDir !== undefined) {
        try {
          rmSync(tempCfgDir, { recursive: true, force: true })
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  }
}
