/**
 * Browser-side authenticated API client for dsh-plugin-claude-agent.
 * Communicates strictly with same-origin DSH host routes (`/api/plugins/dsh-plugin-claude-agent/*`).
 * Never receives or stores raw API keys in browser storage.
 */
import {
  API_BASE_PATH,
  type ApiProtocol,
  type AuthHeaderMode,
  type ClaudeAgentVisualStatus,
  type ClaudeCapabilitiesSnapshot,
  type ClaudeModelInfo,
  type EffortLevel,
  type ManualModelEntry,
  type ModelCatalogMode,
  type ModelDescriptor,
  type ModelMappingEntry,
  type PermissionModeId,
  type ProviderConfigPublic,
  type ProviderKind,
  type RuntimeDiagnosticsPublic,
  type SessionClaudeBinding,
  type ThinkingMode,
} from '../shared/types.js'

export interface ProbeStepClient {
  readonly level: 'L0' | 'L1' | 'L2' | 'L3'
  readonly ok: boolean
  readonly latencyMs: number
  readonly httpStatus?: number
  readonly category?: string
  readonly message: string
}

export interface ProbeReportClient {
  readonly providerId: string
  readonly modelId: string
  readonly overallOk: boolean
  readonly highestPassedLevel: 'none' | 'L0' | 'L1' | 'L2' | 'L3'
  readonly steps: readonly ProbeStepClient[]
  readonly probedAt: string
}

export interface StaleMappingWarningClient {
  readonly claudeModelId: string
  readonly providerModelId: string
  readonly message: string
}

export interface ClaudeModelCatalogResponse {
  readonly models: readonly ClaudeModelInfo[]
  readonly source: 'sdk-live' | 'sdk-verified-snapshot'
  readonly fetchedAt: string
  readonly refreshError?: string
}

export interface UpsertProviderPayload {
  /** Omit when creating a new custom provider to auto-generate a stable independent ID. */
  readonly id?: string
  readonly name?: string
  readonly kind?: ProviderKind
  readonly apiProtocol?: ApiProtocol
  readonly catalogMode?: ModelCatalogMode
  readonly baseUrl?: string
  readonly authHeaderMode?: AuthHeaderMode
  readonly enabled?: boolean
  readonly defaultModel?: string
  readonly selectedClaudeModelId?: string
  readonly modelMappings?: readonly ModelMappingEntry[]
  readonly subagentModel?: string | null
  readonly enable1MContext?: boolean
  readonly customModels?: readonly string[]
  readonly manualModels?: readonly ManualModelEntry[]
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly disableAdaptiveThinking?: boolean
  readonly apiKey?: string
}

export interface SessionBindingPatch {
  readonly providerId?: string
  readonly claudeModelId?: string
  readonly modelId?: string
  readonly actualModelId?: string
  readonly enable1MContext?: boolean
  readonly enableFileCheckpointing?: boolean
  readonly permissionMode?: PermissionModeId
  readonly effort?: EffortLevel | null
  readonly thinkingMode?: ThinkingMode | null
  readonly outputStyle?: string | null
}

export interface SessionBindingResponse {
  readonly binding: SessionClaudeBinding | null
  readonly visualStatus: ClaudeAgentVisualStatus
  readonly actualModelDisplayName?: string
}

async function requestJson<T>(subpath: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  headers.set('accept', 'application/json')
  if (init?.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(`${API_BASE_PATH}${subpath}`, {
    credentials: 'same-origin',
    ...init,
    headers,
  })
  const data = (await response.json()) as T & { error?: string }
  if (!response.ok) {
    throw new Error(data.error ?? `请求失败（HTTP ${String(response.status)}）`)
  }
  return data
}

export function fetchDiagnostics(): Promise<RuntimeDiagnosticsPublic> {
  return requestJson<RuntimeDiagnosticsPublic>('/status')
}

export function fetchClaudeModels(forceRefresh = false): Promise<ClaudeModelCatalogResponse> {
  const query = forceRefresh ? '?refresh=1' : ''
  return requestJson<ClaudeModelCatalogResponse>(`/claude-models${query}`)
}

export async function fetchProviders(): Promise<readonly ProviderConfigPublic[]> {
  const res = await requestJson<{ providers: ProviderConfigPublic[] }>('/providers')
  return res.providers
}

export async function saveProvider(payload: UpsertProviderPayload): Promise<ProviderConfigPublic> {
  const res = await requestJson<{ provider: ProviderConfigPublic }>('/providers', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  return res.provider
}

export async function clearProviderCredential(providerId: string): Promise<ProviderConfigPublic> {
  const res = await requestJson<{ provider: ProviderConfigPublic }>(
    `/providers/${encodeURIComponent(providerId)}/credential`,
    { method: 'DELETE' },
  )
  return res.provider
}

export async function resetProviderDefaults(providerId: string): Promise<ProviderConfigPublic> {
  const res = await requestJson<{ provider: ProviderConfigPublic }>(
    `/providers/${encodeURIComponent(providerId)}/reset`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  )
  return res.provider
}

export async function deleteProvider(providerId: string): Promise<void> {
  await requestJson<{ deleted: boolean }>(`/providers/${encodeURIComponent(providerId)}`, {
    method: 'DELETE',
  })
}

export async function fetchModels(
  providerId: string,
  forceRefresh = false,
): Promise<{
  readonly models: readonly ModelDescriptor[]
  readonly fetchedAt?: string
  readonly refreshError?: string
  readonly staleMappingWarnings?: readonly StaleMappingWarningClient[]
}> {
  const query = forceRefresh ? '?refresh=1' : ''
  return requestJson(`/providers/${encodeURIComponent(providerId)}/models${query}`)
}

export async function runProviderProbe(
  providerId: string,
  modelId: string,
  maxLevel: 'L0' | 'L1' | 'L2' | 'L3' = 'L3',
): Promise<ProbeReportClient> {
  return requestJson<ProbeReportClient>(`/providers/${encodeURIComponent(providerId)}/probe`, {
    method: 'POST',
    body: JSON.stringify({ modelId, maxLevel }),
  })
}

export async function fetchSessionBindingState(sessionId: string): Promise<SessionBindingResponse> {
  const res = await requestJson<{
    binding: SessionClaudeBinding | null
    visualStatus?: ClaudeAgentVisualStatus
    actualModelDisplayName?: string
  }>(`/sessions/${encodeURIComponent(sessionId)}/binding`)
  return {
    binding: res.binding,
    visualStatus: res.visualStatus ?? 'idle',
    ...(res.actualModelDisplayName !== undefined
      ? { actualModelDisplayName: res.actualModelDisplayName }
      : {}),
  }
}

export async function fetchSessionBinding(sessionId: string): Promise<SessionClaudeBinding | null> {
  const res = await fetchSessionBindingState(sessionId)
  return res.binding
}

export async function updateSessionBinding(
  sessionId: string,
  patch: SessionBindingPatch,
): Promise<SessionClaudeBinding> {
  const res = await requestJson<{ binding: SessionClaudeBinding }>(
    `/sessions/${encodeURIComponent(sessionId)}/binding`,
    {
      method: 'POST',
      body: JSON.stringify(patch),
    },
  )
  return res.binding
}

export async function createNewClaudeSession(payload: {
  readonly providerId: string
  readonly claudeModelId?: string
  readonly actualModelId?: string
  readonly enable1MContext?: boolean
  readonly effort?: EffortLevel
  readonly thinkingMode?: ThinkingMode
  readonly permissionMode?: PermissionModeId
}): Promise<{ readonly sessionId: string; readonly binding: SessionClaudeBinding }> {
  return requestJson<{ sessionId: string; binding: SessionClaudeBinding }>('/sessions/new', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export interface PluginPreferencesResponse {
  readonly preferences: {
    readonly defaultProviderId?: string
    readonly defaultClaudeModelId?: string
    readonly defaultActualModelId?: string
    readonly defaultThinkingMode?: ThinkingMode
    readonly defaultEffort?: EffortLevel | null
    readonly defaultPermissionMode: PermissionModeId
    readonly defaultEnable1MContext: boolean
    readonly defaultOutputStyle: string
    readonly defaultAgentTeamsEnabled: boolean
    readonly defaultEnableFileCheckpointing: boolean
    readonly preferChineseThinking: boolean
    readonly loadProjectClaudeSettings: boolean
    readonly allowAutoMemory: boolean
    readonly enabledSlashCommands: readonly string[]
  }
  readonly defaultEnabledSlashCommands: readonly string[]
}

export function fetchPreferences(): Promise<PluginPreferencesResponse> {
  return requestJson<PluginPreferencesResponse>('/preferences')
}

export function updatePreferences(patch: {
  readonly defaultProviderId?: string
  readonly defaultClaudeModelId?: string
  readonly defaultActualModelId?: string | null
  readonly defaultThinkingMode?: ThinkingMode
  readonly defaultEffort?: EffortLevel | null
  readonly defaultPermissionMode?: PermissionModeId
  readonly defaultEnable1MContext?: boolean
  readonly defaultOutputStyle?: string
  readonly defaultAgentTeamsEnabled?: boolean
  readonly defaultEnableFileCheckpointing?: boolean
  readonly preferChineseThinking?: boolean
  readonly loadProjectClaudeSettings?: boolean
  readonly allowAutoMemory?: boolean
  readonly enabledSlashCommands?: readonly string[]
}): Promise<PluginPreferencesResponse> {
  return requestJson<PluginPreferencesResponse>('/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export function fetchGlobalCapabilities(forceRefresh = false): Promise<ClaudeCapabilitiesSnapshot> {
  const query = forceRefresh ? '?refresh=1' : ''
  return requestJson<ClaudeCapabilitiesSnapshot>(`/capabilities${query}`)
}

export function fetchSessionCapabilities(sessionId: string): Promise<ClaudeCapabilitiesSnapshot> {
  return requestJson<ClaudeCapabilitiesSnapshot>(
    `/sessions/${encodeURIComponent(sessionId)}/capabilities`,
  )
}

export async function executeSessionCommand(sessionId: string, command: string): Promise<void> {
  await requestJson<{ submitted: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/command`, {
    method: 'POST',
    body: JSON.stringify({ command }),
  })
}

export async function reconnectSessionMcp(sessionId: string, serverName: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(serverName)}/reconnect`,
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export async function toggleSessionMcp(
  sessionId: string,
  serverName: string,
  enabled: boolean,
): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(serverName)}/toggle`,
    { method: 'POST', body: JSON.stringify({ enabled }) },
  )
}

export async function rewindSessionFiles(
  sessionId: string,
  userMessageId: string,
  dryRun = true,
): Promise<{
  readonly canRewind: boolean
  readonly error?: string
  readonly filesChanged?: readonly string[]
  readonly insertions?: number
  readonly deletions?: number
}> {
  const res = await requestJson<{
    result: {
      canRewind: boolean
      error?: string
      filesChanged?: string[]
      insertions?: number
      deletions?: number
    }
  }>(`/sessions/${encodeURIComponent(sessionId)}/rewind`, {
    method: 'POST',
    body: JSON.stringify({ userMessageId, dryRun }),
  })
  return res.result
}

export async function setSessionOutputStyle(
  sessionId: string,
  outputStyle: string,
): Promise<SessionClaudeBinding> {
  const res = await requestJson<{ binding: SessionClaudeBinding }>(
    `/sessions/${encodeURIComponent(sessionId)}/output-style`,
    {
      method: 'POST',
      body: JSON.stringify({ outputStyle }),
    },
  )
  return res.binding
}

export async function stopSessionTask(sessionId: string, taskId: string): Promise<void> {
  await requestJson<{ stopped: boolean }>(
    `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  )
}

export async function triggerManualBackup(): Promise<{ readonly id: string }> {
  const res = await requestJson<{ backup: { id: string } }>('/runtime/backup', {
    method: 'POST',
    body: JSON.stringify({}),
  })
  return res.backup
}
