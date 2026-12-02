/**
 * Native DSH Settings & Diagnostics panel for dsh-plugin-claude-agent.
 *
 * Built directly with official `@deepseek-ai/dsh-client-ui-primitives` and `--dsw-alias-*`
 * theme tokens so it matches DSH's light/dark theme seamlessly.
 *
 * Provider Architecture (2 Built-in Providers + Unlimited Independent Custom Providers):
 * 1. Built-in Providers (fixed 2 official presets, cannot be deleted):
 *    - DeepSeek Official: real full official Claude model selector passed verbatim (NO modelOverrides).
 *    - OpenCode Go: live `/v1/models` catalog (never fabricated) + user manual `modelOverrides` mappings
 *      with Issue #98812 multi-to-one ambiguity detection & stale model warnings.
 * 2. Custom Providers (unlimited independent configurations with stable generated IDs):
 *    - Add / edit / enable-disable / delete multiple independent custom providers.
 *    - Clean 3-layer configuration: Provider (URL/Key/Auth/Protocol/Headers/Compat),
 *      Model Catalog (auto `/v1/models` + manual models with separated displayName & actual ID),
 *      Claude Role Mapping (`modelMappings` -> `settings.modelOverrides`).
 *    - Honest protocol guard: non-Anthropic protocols (`openai-chat-completions`, `openai-responses`)
 *      are clearly labeled as unsupported for direct Claude Agent SDK execution.
 *
 * Security invariant: write-only API key inputs; raw secrets are never returned or stored in browser state.
 */
import {
  Button,
  DisclosureRow,
  Pill,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  useCallback,
  useEffect,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import {
  DEEPSEEK_FLASH_DISPLAY_NAME,
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_PRO_DISPLAY_NAME,
  DEEPSEEK_PRO_MODEL_ID,
  resolveModelDisplayName,
} from '../../shared/model-display.js'
import {
  OPENCODE_GO_PROVIDER_ID,
  type ApiProtocol,
  type AuthHeaderMode,
  type ClaudeModelInfo,
  type Context1MSupport,
  type ManualModelEntry,
  type ModelCatalogMode,
  type ModelDescriptor,
  type ModelMappingEntry,
  type ProviderConfigPublic,
  type RuntimeDiagnosticsPublic,
  type SdkSlashCommandInfo,
} from '../../shared/types.js'
import {
  clearProviderCredential,
  deleteProvider,
  fetchClaudeModels,
  fetchDiagnostics,
  fetchGlobalCapabilities,
  fetchModels,
  fetchPreferences,
  fetchProviders,
  resetProviderDefaults,
  runProviderProbe,
  saveProvider,
  triggerManualBackup,
  updatePreferences,
  type ProbeReportClient,
  type StaleMappingWarningClient,
} from '../api.js'

const panelStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '24px',
  padding: '4px 0 28px',
  width: '100%',
  maxWidth: '720px',
  minWidth: 0,
  boxSizing: 'border-box',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: 1.5,
}

const sectionBlockStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  minWidth: 0,
}

const sectionTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: '14px',
  lineHeight: '22px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-primary)',
}

const subtleGroupLabelStyle: CSSProperties = {
  fontSize: '12px',
  lineHeight: '18px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-tertiary)',
}

const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  padding: '12px 14px',
  borderRadius: 'var(--dsw-radius-xl, 12px)',
  border: '0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2))',
  background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1))',
  minWidth: 0,
  maxWidth: '100%',
  boxSizing: 'border-box',
}

const editorSurfaceStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '14px',
  padding: '14px 16px',
  borderRadius: 'var(--dsw-radius-xl, 12px)',
  border: '0.5px solid transparent',
  background: 'var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2))',
  minWidth: 0,
  maxWidth: '100%',
  boxSizing: 'border-box',
}

/**
 * Flat divider subsection inside a provider editor — matches official DSH `.fold` without nested cards.
 */
const subBoxStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  paddingTop: '12px',
  borderTop: '0.5px solid var(--dsw-alias-border-l2)',
  minWidth: 0,
  maxWidth: '100%',
}

const responsiveTwoColStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))',
  gap: '12px',
  minWidth: 0,
}

const responsiveAddRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '8px',
  alignItems: 'flex-end',
  minWidth: 0,
}

const responsiveFlexFieldStyle: CSSProperties = {
  flex: '1 1 200px',
  minWidth: 'min(200px, 100%)',
}

const labelStyle: CSSProperties = {
  display: 'block',
  fontSize: '12px',
  lineHeight: '18px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-secondary)',
  marginBottom: '6px',
}

const textInputStyle: CSSProperties = {
  width: '100%',
  maxWidth: '100%',
  minWidth: 0,
  height: '34px',
  padding: '0 10px',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  border: '0.5px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '20px',
  outline: 'none',
  boxSizing: 'border-box',
}

const selectStyle: CSSProperties = {
  width: '100%',
  maxWidth: '100%',
  minWidth: 0,
  height: '34px',
  padding: '0 10px',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  border: '0.5px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  outline: 'none',
  boxSizing: 'border-box',
}

const textareaStyle: CSSProperties = {
  width: '100%',
  minHeight: '64px',
  padding: '8px 10px',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  border: '0.5px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '12px',
  fontFamily: 'monospace',
  boxSizing: 'border-box',
  resize: 'vertical',
}

const dashedAddButtonStyle: CSSProperties = {
  width: '100%',
  height: '44px',
  padding: '0 14px',
  borderRadius: 'var(--dsw-radius-xl, 12px)',
  border: '1px dashed var(--dsw-alias-border-l3)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '14px',
  lineHeight: '22px',
  fontWeight: 400,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '6px',
  cursor: 'pointer',
  boxSizing: 'border-box',
}

const dangerTextButtonStyle: CSSProperties = {
  height: '28px',
  padding: '0 10px',
  borderRadius: 'var(--dsw-radius-sm, 6px)',
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error))',
  fontSize: '12px',
  lineHeight: '18px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
}

const editorFooterStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px 12px',
  paddingTop: '12px',
  borderTop: '0.5px solid var(--dsw-alias-border-l2)',
}

const foldToggleButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  marginLeft: '-4px',
  padding: '2px 4px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm, 6px)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '20px',
  fontWeight: 500,
  cursor: 'pointer',
}

const hintStyle: CSSProperties = {
  fontSize: '12px',
  lineHeight: '18px',
  color: 'var(--dsw-alias-label-tertiary)',
}

/**
 * Official DSH ModelsSection-style credential status dot + missing-key caption.
 */
function ProviderCredentialStatus({
  configured,
  enabled,
  unsupportedProtocol = false,
}: {
  readonly configured: boolean
  readonly enabled: boolean
  readonly unsupportedProtocol?: boolean
}): JSX.Element {
  const dotColor = unsupportedProtocol
    ? 'var(--dsw-alias-state-warn-label, #e5a93c)'
    : !enabled
      ? 'var(--dsw-alias-label-tertiary)'
      : configured
        ? 'var(--dsw-alias-state-success-primary, #30a46c)'
        : 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error))'

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        fontSize: '12px',
        lineHeight: '18px',
        flexShrink: 0,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          display: 'inline-block',
          width: '8px',
          height: '8px',
          borderRadius: '50%',
          background: dotColor,
          flexShrink: 0,
        }}
      />
      {!configured ? (
        <span
          style={{ color: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error))' }}
        >
          未配置 API 密钥
        </span>
      ) : !enabled ? (
        <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>已停用</span>
      ) : null}
    </span>
  )
}

/**
 * Official DSH ModelsSection-style flat collapsible section inside an editor surface.
 */
function FoldSection({
  title,
  open,
  onToggle,
  action,
  children,
}: {
  readonly title: string
  readonly open: boolean
  readonly onToggle: () => void
  readonly action?: ReactNode
  readonly children: ReactNode
}): JSX.Element {
  return (
    <div style={subBoxStyle}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          minHeight: '28px',
        }}
      >
        <button type="button" aria-expanded={open} onClick={onToggle} style={foldToggleButtonStyle}>
          <span>{title}</span>
          <span
            aria-hidden="true"
            style={{
              fontSize: '11px',
              color: 'var(--dsw-alias-label-tertiary)',
              marginLeft: '2px',
            }}
          >
            {open ? '▾' : '▸'}
          </span>
        </button>
        {action !== undefined ? <div style={{ flexShrink: 0 }}>{action}</div> : null}
      </div>
      {open ? children : null}
    </div>
  )
}

/**
 * Standard DSH toggle row: title + optional caption/tag on the left, Switch on the right.
 */
function ToggleRow({
  title,
  description,
  badge,
  checked,
  disabled,
  onChange,
}: {
  readonly title: string
  readonly description?: string
  readonly badge?: ReactNode
  readonly checked: boolean
  readonly disabled?: boolean
  readonly onChange: (next: boolean) => void
}): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        padding: '4px 0',
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: '13px',
              lineHeight: '20px',
              fontWeight: 500,
              color: 'var(--dsw-alias-label-primary)',
            }}
          >
            {title}
          </span>
          {badge ?? null}
        </div>
        {description !== undefined ? <span style={hintStyle}>{description}</span> : null}
      </div>
      <div style={{ flexShrink: 0 }}>
        <Switch
          checked={checked}
          onChange={onChange}
          label={title}
          {...(disabled !== undefined ? { disabled } : {})}
        />
      </div>
    </div>
  )
}

function describeDeepSeekRouteZh(claudeModelId: string): string {
  const lower = claudeModelId.toLowerCase()
  if (lower.includes('opus')) {
    return `服务端路由：Opus → ${DEEPSEEK_PRO_DISPLAY_NAME} (${DEEPSEEK_PRO_MODEL_ID})（1M Context / 384K 输出）`
  }
  if (lower.includes('haiku')) {
    return `服务端路由：Haiku → ${DEEPSEEK_FLASH_DISPLAY_NAME} (${DEEPSEEK_FLASH_MODEL_ID})（1M Context / 384K 输出）`
  }
  return `服务端路由：Sonnet → ${DEEPSEEK_FLASH_DISPLAY_NAME} (${DEEPSEEK_FLASH_MODEL_ID})（1M Context / 384K 输出）`
}

function render1MSupportTag(support: Context1MSupport): JSX.Element {
  if (support === 'supported') {
    return <Tag tone="success">已验证支持 1M Context</Tag>
  }
  if (support === 'unsupported') {
    return <Tag tone="warning">目标模型小于 1M</Tag>
  }
  return <Tag tone="neutral">1M 能力未验证</Tag>
}

function renderProtocolTag(protocol: ApiProtocol): JSX.Element {
  if (protocol === 'anthropic-messages') {
    return <Tag tone="info">Anthropic Messages</Tag>
  }
  if (protocol === 'openai-chat-completions') {
    return <Tag tone="warning">OpenAI Chat Completions · 暂不支持直连</Tag>
  }
  return <Tag tone="warning">OpenAI Responses · 暂不支持直连</Tag>
}

function formatExtraHeadersText(headers: Readonly<Record<string, string>> | undefined): string {
  if (headers === undefined) return ''
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
}

function parseExtraHeadersText(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const idx = trimmed.indexOf(':')
    if (idx <= 0) {
      throw new Error(`自定义请求头格式无效（需要 "Header-Name: value"）：${trimmed}`)
    }
    const key = trimmed.slice(0, idx).trim()
    const value = trimmed.slice(idx + 1).trim()
    if (key.length === 0 || value.length === 0) {
      throw new Error(`自定义请求头的键与值均不能为空：${trimmed}`)
    }
    result[key] = value
  }
  return result
}

function detectDraftAmbiguities(mappings: readonly ModelMappingEntry[]): readonly string[] {
  const byTarget = new Map<string, string[]>()
  for (const m of mappings) {
    const list = byTarget.get(m.providerModelId) ?? []
    if (!list.includes(m.claudeModelId)) list.push(m.claudeModelId)
    byTarget.set(m.providerModelId, list)
  }
  const warnings: string[] = []
  for (const [target, claudeIds] of byTarget.entries()) {
    if (claudeIds.length > 1) {
      warnings.push(
        `映射歧义警告（claude-code#98812）：${claudeIds.join('、')} 同时映射到同一个实际模型 "${target}"，建议保持一对一映射。`,
      )
    }
  }
  return warnings
}

interface ProviderCatalogState {
  readonly models: readonly ModelDescriptor[]
  readonly fetchedAt?: string
  readonly refreshError?: string
  readonly staleMappingWarnings: readonly StaleMappingWarningClient[]
  readonly loading: boolean
}

interface BuiltinProviderCardProps {
  readonly provider: ProviderConfigPublic
  readonly claudeModels: readonly ClaudeModelInfo[]
  readonly catalog: ProviderCatalogState | undefined
  readonly onRefreshCatalog: (providerId: string) => Promise<void>
  readonly onSaved: () => Promise<void>
}

function BuiltinProviderCard({
  provider,
  claudeModels,
  catalog,
  onRefreshCatalog,
  onSaved,
}: BuiltinProviderCardProps): JSX.Element {
  const isDeepSeek = provider.kind === 'deepseek'

  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(provider.baseUrlOverridden ? provider.baseUrl : '')
  const [selectedClaudeModelId, setSelectedClaudeModelId] = useState(
    provider.selectedClaudeModelId ?? claudeModels[0]?.id ?? 'claude-sonnet-5-5',
  )
  const [defaultActualModel, setDefaultActualModel] = useState(provider.defaultModel)
  const [subagentModel, setSubagentModel] = useState(provider.subagentModel ?? '')
  const [mappings, setMappings] = useState<ModelMappingEntry[]>([...provider.modelMappings])
  const [newMapClaudeId, setNewMapClaudeId] = useState(claudeModels[0]?.id ?? 'claude-sonnet-5-5')
  const [newMapTargetId, setNewMapTargetId] = useState('')
  const [enable1MContext, setEnable1MContext] = useState(provider.enable1MContext)
  const [enabled, setEnabled] = useState(provider.enabled)

  const [expanded, setExpanded] = useState(false)
  const [modelsOpen, setModelsOpen] = useState(true)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeReport, setProbeReport] = useState<ProbeReportClient | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setBaseUrl(provider.baseUrlOverridden ? provider.baseUrl : '')
    setSelectedClaudeModelId(
      provider.selectedClaudeModelId ?? claudeModels[0]?.id ?? 'claude-sonnet-5-5',
    )
    setDefaultActualModel(provider.defaultModel)
    setSubagentModel(provider.subagentModel ?? '')
    setMappings([...provider.modelMappings])
    setEnable1MContext(provider.enable1MContext)
    setEnabled(provider.enabled)
  }, [provider, claudeModels])

  const draftAmbiguities = isDeepSeek ? [] : detectDraftAmbiguities(mappings)

  const handleToggleEnabled = async (nextEnabled: boolean): Promise<void> => {
    setEnabled(nextEnabled)
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      await saveProvider({ id: provider.id, enabled: nextEnabled })
      await onSaved()
    } catch (err) {
      setEnabled(provider.enabled)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleAddOrUpdateMapping = (): void => {
    const target = newMapTargetId.trim()
    if (target.length === 0) {
      setError('请先选择或输入实际模型 ID，再添加到映射列表。')
      return
    }
    setError(null)
    setMappings((prev) => {
      const next = prev.filter((item) => item.claudeModelId !== newMapClaudeId)
      next.push({
        claudeModelId: newMapClaudeId,
        providerModelId: target,
        updatedAt: new Date().toISOString(),
      })
      return next
    })
    setNewMapTargetId('')
    setNotice(`已在草稿中添加映射 ${newMapClaudeId} → ${target}，请点击“保存配置”使其持久化生效。`)
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      await saveProvider({
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: baseUrl.trim(),
        authHeaderMode: provider.authHeaderMode,
        enabled,
        selectedClaudeModelId,
        ...(isDeepSeek
          ? { defaultModel: selectedClaudeModelId, modelMappings: [] }
          : { defaultModel: defaultActualModel.trim(), modelMappings: mappings }),
        subagentModel: subagentModel.trim() || null,
        enable1MContext,
        ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
      })
      setApiKey('')
      setNotice('配置已保存。新创建的会话将使用最新快照，已有历史会话配置保持不变。')
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleClearKey = async (): Promise<void> => {
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      await clearProviderCredential(provider.id)
      setApiKey('')
      setNotice('已清除已保存的 API Key。')
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async (): Promise<void> => {
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      await resetProviderDefaults(provider.id)
      setNotice('已恢复该内置供应商的默认配置（已保存的 API Key 保留不变）。')
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleProbe = async (): Promise<void> => {
    const activeMappedTarget = mappings.find(
      (m) => m.claudeModelId === selectedClaudeModelId,
    )?.providerModelId
    const probeModelId = isDeepSeek
      ? selectedClaudeModelId
      : (activeMappedTarget ?? defaultActualModel.trim())
    if (probeModelId.length === 0) {
      setError('请先配置目标模型或手动映射，再运行连接探针。')
      return
    }
    setProbing(true)
    setError(null)
    try {
      const report = await runProviderProbe(provider.id, probeModelId, 'L3')
      setProbeReport(report)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  const providerModels = catalog?.models ?? []
  const subagentSelectableModels: readonly { readonly id: string; readonly label: string }[] =
    (() => {
      const byId = new Map<string, string>()
      for (const pm of providerModels) {
        byId.set(pm.id, pm.displayName !== pm.id ? `${pm.displayName} (${pm.id})` : pm.id)
      }
      for (const m of mappings) {
        const target = m.providerModelId.trim()
        if (target.length > 0 && !byId.has(target)) {
          byId.set(target, target)
        }
      }
      const trimmedDefault = defaultActualModel.trim()
      if (trimmedDefault.length > 0 && !byId.has(trimmedDefault)) {
        byId.set(trimmedDefault, trimmedDefault)
      }
      const trimmedSub = subagentModel.trim()
      if (trimmedSub.length > 0 && !byId.has(trimmedSub)) {
        byId.set(trimmedSub, trimmedSub)
      }
      return [...byId.entries()].map(([id, label]) => ({ id, label }))
    })()
  return (
    <div style={expanded ? editorSurfaceStyle : cardStyle}>
      {/* Official DSH ModelsSection-style single-line header row */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '10px',
          minHeight: '28px',
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            minWidth: 0,
          }}
        >
          <span
            style={{
              fontSize: '14px',
              lineHeight: '22px',
              fontWeight: 500,
              color: 'var(--dsw-alias-label-primary)',
            }}
          >
            {provider.name}
          </span>
          <span style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
            {provider.id}
          </span>
          <ProviderCredentialStatus configured={provider.hasCredential} enabled={enabled} />
        </div>
        {!expanded ? (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setExpanded(true)
              }}
            >
              编辑
            </Button>
          </div>
        ) : null}
      </div>

      {!expanded && error ? (
        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>{error}</div>
      ) : null}

      {expanded ? (
        <>
          {/* Primary Field: Full-Width API Key (matches official DeepSeekModelsEditor) */}
          <div style={{ minWidth: 0 }}>
            <label style={labelStyle}>API 密钥</label>
            <input
              type="password"
              style={textInputStyle}
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value)
              }}
              placeholder={
                provider.hasCredential
                  ? `已安全保存 (${provider.credentialHint ?? '****'})，输入新密钥可覆盖`
                  : `输入 ${provider.name} API 密钥`
              }
              autoComplete="off"
            />
          </div>

          {/* Fold Section 1: Models & Role Mapping */}
          {isDeepSeek ? (
            <FoldSection
              title="模型"
              open={modelsOpen}
              onToggle={() => {
                setModelsOpen((prev) => !prev)
              }}
            >
              <div style={{ minWidth: 0 }}>
                <label style={labelStyle}>默认 Claude 模型身份（原样透传至 DeepSeek 服务端）</label>
                <select
                  value={selectedClaudeModelId}
                  onChange={(e) => {
                    setSelectedClaudeModelId(e.target.value)
                  }}
                  style={selectStyle}
                >
                  {claudeModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName} ({m.id})
                    </option>
                  ))}
                </select>
                <div style={{ ...hintStyle, marginTop: '6px' }}>
                  {describeDeepSeekRouteZh(selectedClaudeModelId)}（不生成本地{' '}
                  <code>modelOverrides</code>）。
                </div>
              </div>
            </FoldSection>
          ) : (
            <FoldSection
              title="模型与角色映射"
              open={modelsOpen}
              onToggle={() => {
                setModelsOpen((prev) => !prev)
              }}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={catalog?.loading === true}
                  onClick={() => void onRefreshCatalog(provider.id)}
                >
                  {catalog?.loading ? '获取中…' : '获取可用模型'}
                </Button>
              }
            >
              {catalog?.refreshError ? (
                <div style={{ color: 'var(--dsw-alias-label-error)', fontSize: '12px' }}>
                  {catalog.refreshError}
                </div>
              ) : null}

              {catalog?.staleMappingWarnings && catalog.staleMappingWarnings.length > 0 ? (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: '0.5px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-base)',
                    fontSize: '12px',
                    color: 'var(--dsw-alias-state-error-primary)',
                  }}
                >
                  {catalog.staleMappingWarnings.map((w) => (
                    <div key={w.claudeModelId}>{w.message}</div>
                  ))}
                </div>
              ) : null}

              {draftAmbiguities.length > 0 ? (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: '0.5px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-base)',
                    fontSize: '12px',
                  }}
                >
                  {draftAmbiguities.map((msg) => (
                    <div key={msg}>{msg}</div>
                  ))}
                </div>
              ) : null}

              <div style={{ minWidth: 0 }}>
                <label style={labelStyle}>默认 Claude 模型身份</label>
                <select
                  value={selectedClaudeModelId}
                  onChange={(e) => {
                    setSelectedClaudeModelId(e.target.value)
                  }}
                  style={selectStyle}
                >
                  {claudeModels.map((m) => {
                    const mapped = mappings.find((entry) => entry.claudeModelId === m.id)
                    return (
                      <option key={m.id} value={m.id}>
                        {m.displayName} ({m.id})
                        {mapped ? ` → ${mapped.providerModelId}` : '（未配置映射）'}
                      </option>
                    )
                  })}
                </select>
              </div>

              {mappings.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {mappings.map((entry) => (
                    <div
                      key={entry.claudeModelId}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        padding: '6px 10px',
                        borderRadius: '8px',
                        border: '0.5px solid var(--dsw-alias-border-l1)',
                        background: 'var(--dsw-alias-bg-base)',
                        fontSize: '12px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                          minWidth: 0,
                        }}
                      >
                        <code style={{ overflowWrap: 'anywhere' }}>{entry.claudeModelId}</code>
                        <span style={hintStyle}>→</span>
                        <strong style={{ overflowWrap: 'anywhere', fontWeight: 500 }}>
                          {resolveModelDisplayName(entry.providerModelId, {
                            provider,
                            claudeModels,
                          })}
                        </strong>
                        <span style={hintStyle}>
                          <code>{entry.providerModelId}</code>
                        </span>
                        {entry.claudeModelId === selectedClaudeModelId ? (
                          <Tag tone="solid">默认</Tag>
                        ) : null}
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setMappings((prev) =>
                            prev.filter((item) => item.claudeModelId !== entry.claudeModelId),
                          )
                        }}
                      >
                        移除
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={hintStyle}>
                  尚未配置角色映射，请从下方选择 Claude 身份与 OpenCode Go 实际模型后添加。
                </div>
              )}

              <div style={responsiveAddRowStyle}>
                <div style={responsiveFlexFieldStyle}>
                  <label style={labelStyle}>Claude 角色身份</label>
                  <select
                    value={newMapClaudeId}
                    onChange={(e) => {
                      setNewMapClaudeId(e.target.value)
                    }}
                    style={selectStyle}
                  >
                    {claudeModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName} ({m.id})
                      </option>
                    ))}
                  </select>
                </div>
                <div style={responsiveFlexFieldStyle}>
                  <label style={labelStyle}>目标实际模型</label>
                  {providerModels.length > 0 ? (
                    <select
                      value={newMapTargetId}
                      onChange={(e) => {
                        setNewMapTargetId(e.target.value)
                      }}
                      style={selectStyle}
                    >
                      <option value="">选择 OpenCode Go 实际模型</option>
                      {providerModels.map((pm) => (
                        <option key={pm.id} value={pm.id}>
                          {pm.displayName !== pm.id ? `${pm.displayName} (${pm.id})` : pm.id}
                          {pm.capabilities.maxContextTokens
                            ? ` · ${String(Math.round(pm.capabilities.maxContextTokens / 1000))}K`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      style={textInputStyle}
                      value={newMapTargetId}
                      onChange={(e) => {
                        setNewMapTargetId(e.target.value)
                      }}
                      placeholder="输入实际模型 ID 或点击获取可用模型"
                    />
                  )}
                </div>
                <Button size="sm" variant="outline" onClick={handleAddOrUpdateMapping}>
                  + 添加映射
                </Button>
              </div>
            </FoldSection>
          )}

          {/* Fold Section 2: Advanced Settings (default collapsed, matches official `高级设置 >`) */}
          <FoldSection
            title="高级设置"
            open={advancedOpen}
            onToggle={() => {
              setAdvancedOpen((prev) => !prev)
            }}
          >
            <div style={responsiveTwoColStyle}>
              <div style={{ minWidth: 0 }}>
                <label style={labelStyle}>API 地址（留空使用官方默认）</label>
                <input
                  type="url"
                  style={textInputStyle}
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value)
                  }}
                  placeholder={provider.defaultBaseUrl}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={labelStyle}>子代理 / 团队成员模型</label>
                {isDeepSeek ? (
                  <select
                    value={subagentModel}
                    onChange={(e) => {
                      setSubagentModel(e.target.value)
                    }}
                    style={selectStyle}
                  >
                    <option value="">跟随当前主模型（默认）</option>
                    <option value={DEEPSEEK_PRO_MODEL_ID}>
                      {DEEPSEEK_PRO_DISPLAY_NAME} ({DEEPSEEK_PRO_MODEL_ID})
                    </option>
                    <option value={DEEPSEEK_FLASH_MODEL_ID}>
                      {DEEPSEEK_FLASH_DISPLAY_NAME} ({DEEPSEEK_FLASH_MODEL_ID})
                    </option>
                  </select>
                ) : subagentSelectableModels.length > 0 ? (
                  <select
                    value={subagentModel}
                    onChange={(e) => {
                      setSubagentModel(e.target.value)
                    }}
                    style={selectStyle}
                  >
                    <option value="">跟随当前主模型（默认）</option>
                    {subagentSelectableModels.map((sm) => (
                      <option key={sm.id} value={sm.id}>
                        {sm.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    style={textInputStyle}
                    value={subagentModel}
                    onChange={(e) => {
                      setSubagentModel(e.target.value)
                    }}
                    placeholder="留空默认跟随当前会话主模型"
                  />
                )}
              </div>
            </div>

            <ToggleRow
              title={`启用 ${provider.name}`}
              description="关闭后新建会话不可选择该供应商，已有历史会话不受影响。"
              checked={enabled}
              disabled={saving}
              onChange={(next) => {
                void handleToggleEnabled(next)
              }}
            />

            <ToggleRow
              title="启用 1M Context"
              badge={render1MSupportTag(provider.context1MSupport)}
              description={
                isDeepSeek
                  ? '保留真实完整 Claude 模型身份，启用 1M 上下文窗口与 768K 自动压缩阈值。'
                  : '按实际模型能力独立判定；若目标模型不支持 1M，开启后不代表具备完整 1M 窗口。'
              }
              checked={enable1MContext}
              disabled={saving}
              onChange={setEnable1MContext}
            />
          </FoldSection>

          {notice ? (
            <div style={{ fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' }}>
              {notice}
            </div>
          ) : null}
          {error ? (
            <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>{error}</div>
          ) : null}

          {probeReport ? (
            <div style={subBoxStyle}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <StateDot state={probeReport.overallOk ? 'done' : 'warning'} />
                <strong style={{ fontSize: '12px', fontWeight: 500 }}>
                  连接探针结果（最高通过：{probeReport.highestPassedLevel} · 测试模型：
                  {probeReport.modelId}）
                </strong>
              </div>
              {probeReport.steps.map((step) => (
                <div
                  key={step.level}
                  style={{ fontSize: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}
                >
                  <Tag tone={step.ok ? 'success' : 'danger'}>{step.level}</Tag>
                  <span style={{ overflowWrap: 'anywhere' }}>
                    {step.ok ? '通过' : '失败'}（{step.latencyMs} ms）：{step.message}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {/* Official EditorFooter: secondary tools on left, Cancel + Primary Save on right */}
          <div style={editorFooterStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
              <Button
                size="sm"
                variant="ghost"
                disabled={probing}
                onClick={() => void handleProbe()}
              >
                {probing ? '探测中…' : '连接测试'}
              </Button>
              {provider.hasCredential ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void handleClearKey()}
                >
                  清除密钥
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void handleReset()}
              >
                恢复默认
              </Button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }}>
              <Button
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => {
                  setExpanded(false)
                }}
              >
                取消
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? '保存中…' : '保存'}
              </Button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}

interface CustomProviderEditorCardProps {
  /** Undefined when creating a brand-new custom provider; defined when editing an existing one. */
  readonly initialProvider?: ProviderConfigPublic
  readonly embedded?: boolean
  readonly claudeModels: readonly ClaudeModelInfo[]
  readonly catalog?: ProviderCatalogState
  readonly onRefreshCatalog: (providerId: string) => Promise<void>
  readonly onSaved: (saved: ProviderConfigPublic) => Promise<void>
  readonly onCancel: () => void
}

function CustomProviderEditorCard({
  initialProvider,
  embedded = false,
  claudeModels,
  catalog,
  onRefreshCatalog,
  onSaved,
  onCancel,
}: CustomProviderEditorCardProps): JSX.Element {
  const isCreate = initialProvider === undefined

  const [name, setName] = useState(initialProvider?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(initialProvider?.baseUrl ?? '')
  const [apiKey, setApiKey] = useState('')
  const [authHeaderMode, setAuthHeaderMode] = useState<AuthHeaderMode>(
    initialProvider?.authHeaderMode ?? 'api-key',
  )
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(
    initialProvider?.apiProtocol ?? 'anthropic-messages',
  )
  const [catalogMode, setCatalogMode] = useState<ModelCatalogMode>(
    initialProvider?.catalogMode ?? 'auto',
  )
  const [enabled, setEnabled] = useState(initialProvider?.enabled ?? true)
  const [disableAdaptiveThinking, setDisableAdaptiveThinking] = useState(
    initialProvider?.disableAdaptiveThinking ?? true,
  )
  const [enable1MContext, setEnable1MContext] = useState(initialProvider?.enable1MContext ?? false)
  const [extraHeadersText, setExtraHeadersText] = useState(
    formatExtraHeadersText(initialProvider?.extraHeaders),
  )

  const [manualModels, setManualModels] = useState<ManualModelEntry[]>(
    initialProvider?.manualModels ? [...initialProvider.manualModels] : [],
  )
  const [newManualId, setNewManualId] = useState('')
  const [newManualDisplayName, setNewManualDisplayName] = useState('')

  const [selectedClaudeModelId, setSelectedClaudeModelId] = useState(
    initialProvider?.selectedClaudeModelId ?? claudeModels[0]?.id ?? 'claude-sonnet-5-5',
  )
  const [defaultActualModel, setDefaultActualModel] = useState(initialProvider?.defaultModel ?? '')
  const [subagentModel, setSubagentModel] = useState(initialProvider?.subagentModel ?? '')
  const [mappings, setMappings] = useState<ModelMappingEntry[]>(
    initialProvider?.modelMappings ? [...initialProvider.modelMappings] : [],
  )
  const [newMapClaudeId, setNewMapClaudeId] = useState(claudeModels[0]?.id ?? 'claude-sonnet-5-5')
  const [newMapTargetId, setNewMapTargetId] = useState('')

  const [modelsOpen, setModelsOpen] = useState(true)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeReport, setProbeReport] = useState<ProbeReportClient | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const draftAmbiguities = detectDraftAmbiguities(mappings)
  const isAnthropicProtocol = apiProtocol === 'anthropic-messages'

  // Merge live dynamic catalog models + draft manual models for selection convenience
  const selectableModels: readonly { readonly id: string; readonly label: string }[] = (() => {
    const byId = new Map<string, string>()
    for (const pm of catalog?.models ?? []) {
      byId.set(pm.id, pm.displayName !== pm.id ? `${pm.displayName} (${pm.id})` : pm.id)
    }
    for (const mm of manualModels) {
      byId.set(
        mm.id,
        mm.displayName && mm.displayName !== mm.id ? `${mm.displayName} (${mm.id})` : mm.id,
      )
    }
    return [...byId.entries()].map(([id, label]) => ({ id, label }))
  })()

  const subagentSelectableModels: readonly { readonly id: string; readonly label: string }[] =
    (() => {
      const byId = new Map<string, string>()
      for (const sm of selectableModels) {
        byId.set(sm.id, sm.label)
      }
      for (const m of mappings) {
        const target = m.providerModelId.trim()
        if (target.length > 0 && !byId.has(target)) {
          byId.set(target, target)
        }
      }
      const trimmedDefault = defaultActualModel.trim()
      if (trimmedDefault.length > 0 && !byId.has(trimmedDefault)) {
        byId.set(trimmedDefault, trimmedDefault)
      }
      const trimmedSub = subagentModel.trim()
      if (trimmedSub.length > 0 && !byId.has(trimmedSub)) {
        byId.set(trimmedSub, trimmedSub)
      }
      return [...byId.entries()].map(([id, label]) => ({ id, label }))
    })()

  const handleAddManualModel = (): void => {
    const cleanId = newManualId.trim()
    if (cleanId.length === 0) {
      setError('请填写实际请求模型 ID（Model ID）。')
      return
    }
    const cleanName = newManualDisplayName.trim()
    setError(null)
    setManualModels((prev) => {
      const next = prev.filter((item) => item.id !== cleanId)
      next.push({
        id: cleanId,
        ...(cleanName.length > 0 ? { displayName: cleanName } : {}),
      })
      return next
    })
    if (defaultActualModel.trim().length === 0) {
      setDefaultActualModel(cleanId)
    }
    setNewManualId('')
    setNewManualDisplayName('')
    setNotice(`已添加手动模型：${cleanName ? `${cleanName} (${cleanId})` : cleanId}。`)
  }

  const handleAddMapping = (): void => {
    const target = newMapTargetId.trim()
    if (target.length === 0) {
      setError('请先选择或输入实际模型 ID，再添加到角色映射。')
      return
    }
    setError(null)
    setMappings((prev) => {
      const next = prev.filter((item) => item.claudeModelId !== newMapClaudeId)
      next.push({
        claudeModelId: newMapClaudeId,
        providerModelId: target,
        updatedAt: new Date().toISOString(),
      })
      return next
    })
    setNewMapTargetId('')
    setNotice(`已在草稿中添加角色映射 ${newMapClaudeId} → ${target}。`)
  }

  const handleSave = async (): Promise<void> => {
    const cleanName = name.trim()
    if (cleanName.length === 0) {
      setError('请填写自定义 Provider 名称。')
      return
    }
    const cleanUrl = baseUrl.trim()
    if (cleanUrl.length === 0) {
      setError('请填写自定义 Provider 的 API Base URL（HTTPS）。')
      return
    }

    let parsedHeaders: Record<string, string>
    try {
      parsedHeaders = parseExtraHeadersText(extraHeadersText)
    } catch (headerErr) {
      setError(headerErr instanceof Error ? headerErr.message : String(headerErr))
      return
    }

    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      const saved = await saveProvider({
        ...(initialProvider !== undefined ? { id: initialProvider.id } : {}),
        name: cleanName,
        kind: 'generic-anthropic',
        apiProtocol,
        catalogMode,
        baseUrl: cleanUrl,
        authHeaderMode,
        enabled,
        selectedClaudeModelId,
        defaultModel: defaultActualModel.trim(),
        modelMappings: mappings,
        subagentModel: subagentModel.trim() || null,
        manualModels,
        enable1MContext,
        disableAdaptiveThinking,
        extraHeaders: parsedHeaders,
        ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
      })
      setApiKey('')
      await onSaved(saved)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleClearKey = async (): Promise<void> => {
    if (initialProvider === undefined) return
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      const updated = await clearProviderCredential(initialProvider.id)
      setApiKey('')
      setNotice('已清除已保存的 API Key。')
      await onSaved(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleProbe = async (): Promise<void> => {
    if (initialProvider === undefined) {
      setError('请先保存该自定义 Provider，再运行连接探针。')
      return
    }
    const activeMappedTarget = mappings.find(
      (m) => m.claudeModelId === selectedClaudeModelId,
    )?.providerModelId
    const probeModelId =
      activeMappedTarget ?? (defaultActualModel.trim() || manualModels[0]?.id || '')
    if (probeModelId.length === 0) {
      setError('请先配置默认实际模型 ID 或角色映射，再运行连接探针。')
      return
    }
    setProbing(true)
    setError(null)
    try {
      const report = await runProviderProbe(initialProvider.id, probeModelId, 'L3')
      setProbeReport(report)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  return (
    <div
      style={
        embedded ? { display: 'flex', flexDirection: 'column', gap: '14px' } : editorSurfaceStyle
      }
    >
      {/* Standalone Create Header (matches official add-provider card) */}
      {!embedded ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span
              style={{
                fontSize: '14px',
                lineHeight: '22px',
                fontWeight: 500,
                color: 'var(--dsw-alias-label-primary)',
              }}
            >
              {isCreate ? '添加自定义供应商' : `编辑自定义供应商：${initialProvider.name}`}
            </span>
            {initialProvider !== undefined ? (
              <span style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                {initialProvider.id}
              </span>
            ) : null}
          </div>
          <div style={hintStyle}>
            连接兼容 Anthropic Messages 协议的自建或中转端点，需填写 API 地址、密钥和模型。
          </div>
        </div>
      ) : null}

      {/* Basic Connection Fields (exact 2-col + full-width label-above-input official layout) */}
      <div style={responsiveTwoColStyle}>
        <div style={{ minWidth: 0 }}>
          <label style={labelStyle}>显示名称</label>
          <input
            type="text"
            style={textInputStyle}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
            }}
            placeholder="例如：我的中转网关"
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <label style={labelStyle}>鉴权方式</label>
          <select
            style={selectStyle}
            value={authHeaderMode}
            onChange={(e) => {
              setAuthHeaderMode(e.target.value as AuthHeaderMode)
            }}
          >
            <option value="api-key">x-api-key</option>
            <option value="auth-token">Bearer Token</option>
          </select>
        </div>
      </div>

      <div style={responsiveTwoColStyle}>
        <div style={{ minWidth: 0 }}>
          <label style={labelStyle}>API 协议</label>
          <select
            style={selectStyle}
            value={apiProtocol}
            onChange={(e) => {
              setApiProtocol(e.target.value as ApiProtocol)
            }}
          >
            <option value="anthropic-messages">Anthropic Messages</option>
            <option value="openai-chat-completions">OpenAI Chat Completions（暂不支持直连）</option>
            <option value="openai-responses">OpenAI Responses（暂不支持直连）</option>
          </select>
        </div>
        <div style={{ minWidth: 0 }}>
          <label style={labelStyle}>API 地址</label>
          <input
            type="url"
            style={textInputStyle}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value)
            }}
            placeholder="https://gateway.example/anthropic"
          />
        </div>
      </div>

      {!isAnthropicProtocol ? (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: '8px',
            border: '0.5px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-base)',
            fontSize: '12px',
            color: 'var(--dsw-alias-label-error)',
          }}
        >
          Claude Agent SDK 仅原生支持 Anthropic Messages API（<code>/v1/messages</code>
          ）；本插件不内置 OpenAI 协议转换，保存为该协议仅用于配置记录，无法发起 Claude 对话。
        </div>
      ) : null}

      <div style={{ minWidth: 0 }}>
        <label style={labelStyle}>API 密钥</label>
        <input
          type="password"
          style={textInputStyle}
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value)
          }}
          placeholder={
            initialProvider?.hasCredential
              ? `已安全保存 (${initialProvider.credentialHint ?? '****'})，留空则保留原密钥`
              : '输入 API 密钥'
          }
          autoComplete="off"
        />
      </div>

      {/* Fold Section 1: Models & Claude Role Mapping (default open, official flat style) */}
      <FoldSection
        title="模型与角色映射"
        open={modelsOpen}
        onToggle={() => {
          setModelsOpen((prev) => !prev)
        }}
        action={
          initialProvider !== undefined && catalogMode === 'auto' ? (
            <Button
              size="sm"
              variant="outline"
              disabled={catalog?.loading === true}
              onClick={() => void onRefreshCatalog(initialProvider.id)}
            >
              {catalog?.loading ? '获取中…' : '获取可用模型'}
            </Button>
          ) : undefined
        }
      >
        {catalog?.refreshError && catalogMode === 'auto' ? (
          <div style={{ color: 'var(--dsw-alias-label-error)', fontSize: '12px' }}>
            {catalog.refreshError}
          </div>
        ) : null}

        {draftAmbiguities.length > 0 ? (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: '8px',
              border: '0.5px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              fontSize: '12px',
            }}
          >
            {draftAmbiguities.map((msg) => (
              <div key={msg}>{msg}</div>
            ))}
          </div>
        ) : null}

        {/* Default Claude Role & Fallback Model ID */}
        <div style={responsiveTwoColStyle}>
          <div style={{ minWidth: 0 }}>
            <label style={labelStyle}>默认 Claude 模型身份</label>
            <select
              value={selectedClaudeModelId}
              onChange={(e) => {
                setSelectedClaudeModelId(e.target.value)
              }}
              style={selectStyle}
            >
              {claudeModels.map((m) => {
                const mapped = mappings.find((entry) => entry.claudeModelId === m.id)
                return (
                  <option key={m.id} value={m.id}>
                    {m.displayName} ({m.id}){mapped ? ` → ${mapped.providerModelId}` : '（未映射）'}
                  </option>
                )
              })}
            </select>
          </div>
          <div style={{ minWidth: 0 }}>
            <label style={labelStyle}>默认兜底实际模型 ID</label>
            <input
              type="text"
              style={textInputStyle}
              value={defaultActualModel}
              onChange={(e) => {
                setDefaultActualModel(e.target.value)
              }}
              placeholder="例如：my-model-pro"
            />
          </div>
        </div>

        {/* Manual Models List */}
        {manualModels.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {manualModels.map((mm) => (
              <div
                key={mm.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: '0.5px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-base)',
                  fontSize: '12px',
                }}
              >
                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
                >
                  <strong style={{ fontWeight: 500 }}>
                    {mm.displayName?.trim() ||
                      resolveModelDisplayName(mm.id, {
                        ...(initialProvider !== undefined ? { provider: initialProvider } : {}),
                        claudeModels,
                      })}
                  </strong>
                  <span style={hintStyle}>
                    <code>{mm.id}</code>
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setManualModels((prev) => prev.filter((item) => item.id !== mm.id))
                  }}
                >
                  移除
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <div style={responsiveAddRowStyle}>
          <div style={responsiveFlexFieldStyle}>
            <label style={labelStyle}>手动模型 ID</label>
            <input
              type="text"
              style={textInputStyle}
              value={newManualId}
              onChange={(e) => {
                setNewManualId(e.target.value)
              }}
              placeholder="例如：my-model-pro"
            />
          </div>
          <div style={responsiveFlexFieldStyle}>
            <label style={labelStyle}>显示名称（可选）</label>
            <input
              type="text"
              style={textInputStyle}
              value={newManualDisplayName}
              onChange={(e) => {
                setNewManualDisplayName(e.target.value)
              }}
              placeholder="例如：主力编程模型"
            />
          </div>
          <Button size="sm" variant="outline" onClick={handleAddManualModel}>
            + 添加模型
          </Button>
        </div>

        {/* Role Mappings List */}
        {mappings.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {mappings.map((entry) => (
              <div
                key={entry.claudeModelId}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: '0.5px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-base)',
                  fontSize: '12px',
                }}
              >
                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
                >
                  <code>{entry.claudeModelId}</code>
                  <span style={hintStyle}>→</span>
                  <strong style={{ fontWeight: 500 }}>
                    {resolveModelDisplayName(entry.providerModelId, {
                      provider: {
                        kind: 'generic-anthropic',
                        manualModels,
                        ...(initialProvider?.catalogDisplayNames !== undefined
                          ? { catalogDisplayNames: initialProvider.catalogDisplayNames }
                          : {}),
                      },
                      claudeModels,
                    })}
                  </strong>
                  <span style={hintStyle}>
                    <code>{entry.providerModelId}</code>
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setMappings((prev) =>
                      prev.filter((item) => item.claudeModelId !== entry.claudeModelId),
                    )
                  }}
                >
                  移除
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <div style={responsiveAddRowStyle}>
          <div style={responsiveFlexFieldStyle}>
            <label style={labelStyle}>Claude 角色身份</label>
            <select
              value={newMapClaudeId}
              onChange={(e) => {
                setNewMapClaudeId(e.target.value)
              }}
              style={selectStyle}
            >
              {claudeModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.id})
                </option>
              ))}
            </select>
          </div>
          <div style={responsiveFlexFieldStyle}>
            <label style={labelStyle}>映射目标实际模型 ID</label>
            {selectableModels.length > 0 ? (
              <select
                value={newMapTargetId}
                onChange={(e) => {
                  setNewMapTargetId(e.target.value)
                }}
                style={selectStyle}
              >
                <option value="">选择已配置的实际模型</option>
                {selectableModels.map((sm) => (
                  <option key={sm.id} value={sm.id}>
                    {sm.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                style={textInputStyle}
                value={newMapTargetId}
                onChange={(e) => {
                  setNewMapTargetId(e.target.value)
                }}
                placeholder="输入实际模型 ID"
              />
            )}
          </div>
          <Button size="sm" variant="outline" onClick={handleAddMapping}>
            + 添加映射
          </Button>
        </div>
      </FoldSection>

      {/* Fold Section 2: Advanced Settings (default collapsed, flat on same surface, zero bare switches) */}
      <FoldSection
        title="高级设置"
        open={advancedOpen}
        onToggle={() => {
          setAdvancedOpen((prev) => !prev)
        }}
      >
        <div style={responsiveTwoColStyle}>
          <div style={{ minWidth: 0 }}>
            <label style={labelStyle}>模型目录模式</label>
            <SegmentedControl<ModelCatalogMode>
              id={`custom-catalog-mode-${initialProvider?.id ?? 'new'}`}
              label="模型目录模式"
              value={catalogMode}
              onChange={setCatalogMode}
              options={[
                { value: 'auto', label: '自动 + 手动' },
                { value: 'manual', label: '仅手动列表' },
              ]}
            />
          </div>
          <div style={{ minWidth: 0 }}>
            <label style={labelStyle}>子代理 / 团队成员模型</label>
            {subagentSelectableModels.length > 0 ? (
              <select
                value={subagentModel}
                onChange={(e) => {
                  setSubagentModel(e.target.value)
                }}
                style={selectStyle}
              >
                <option value="">跟随当前主模型（默认）</option>
                {subagentSelectableModels.map((sm) => (
                  <option key={sm.id} value={sm.id}>
                    {sm.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                style={textInputStyle}
                value={subagentModel}
                onChange={(e) => {
                  setSubagentModel(e.target.value)
                }}
                placeholder="留空默认跟随当前会话主模型"
              />
            )}
          </div>
        </div>

        <div style={{ minWidth: 0 }}>
          <label style={labelStyle}>专属自定义请求头（可选，每行一条 Key: Value）</label>
          <textarea
            style={textareaStyle}
            value={extraHeadersText}
            onChange={(e) => {
              setExtraHeadersText(e.target.value)
            }}
            placeholder={'X-Custom-Tenant: team-a\nX-Route-Tag: claude'}
          />
        </div>

        <ToggleRow
          title="启用该自定义 Provider"
          description="关闭后新建会话不可选择该供应商，已有历史会话不受影响。"
          checked={enabled}
          disabled={saving}
          onChange={setEnabled}
        />

        <ToggleRow
          title="禁用 Adaptive Thinking"
          description="兼容不支持自适应思考（adaptive thinking）的第三方上游接口。"
          checked={disableAdaptiveThinking}
          disabled={saving}
          onChange={setDisableAdaptiveThinking}
        />

        <ToggleRow
          title="启用 1M Context"
          description="仅在目标模型实际支持 1M 上下文窗口时开启。"
          checked={enable1MContext}
          disabled={saving}
          onChange={setEnable1MContext}
        />
      </FoldSection>

      {notice ? (
        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' }}>
          {notice}
        </div>
      ) : null}
      {error ? (
        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>{error}</div>
      ) : null}

      {probeReport ? (
        <div style={subBoxStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <StateDot state={probeReport.overallOk ? 'done' : 'warning'} />
            <strong style={{ fontSize: '12px', fontWeight: 500 }}>
              连接探针结果（最高通过：{probeReport.highestPassedLevel} · 测试模型：
              {probeReport.modelId}）
            </strong>
          </div>
          {probeReport.steps.map((step) => (
            <div
              key={step.level}
              style={{ fontSize: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}
            >
              <Tag tone={step.ok ? 'success' : 'danger'}>{step.level}</Tag>
              <span style={{ overflowWrap: 'anywhere' }}>
                {step.ok ? '通过' : '失败'}（{step.latencyMs} ms）：{step.message}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* Official EditorFooter: secondary tools on left, Cancel + Primary Save/Create on right */}
      <div style={editorFooterStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
          {initialProvider !== undefined ? (
            <Button size="sm" variant="ghost" disabled={probing} onClick={() => void handleProbe()}>
              {probing ? '探测中…' : '连接测试'}
            </Button>
          ) : null}
          {initialProvider?.hasCredential ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void handleClearKey()}
            >
              清除密钥
            </Button>
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }}>
          <Button size="sm" variant="outline" disabled={saving} onClick={onCancel}>
            取消
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? '保存中…' : isCreate ? '创建供应商' : '保存'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SettingsPanel(): JSX.Element {
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnosticsPublic | null>(null)
  const [providers, setProviders] = useState<readonly ProviderConfigPublic[]>([])
  const [claudeModels, setClaudeModels] = useState<readonly ClaudeModelInfo[]>([])
  const [claudeModelsSource, setClaudeModelsSource] = useState<string>('')
  const [claudeModelsError, setClaudeModelsError] = useState<string | null>(null)
  const [refreshingClaudeModels, setRefreshingClaudeModels] = useState(false)
  const [catalogs, setCatalogs] = useState<Record<string, ProviderCatalogState>>({})
  const [modelsOpen, setModelsOpen] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const [backupNotice, setBackupNotice] = useState<string | null>(null)

  // Multi-custom provider editor & delete confirmation state
  const [creatingCustom, setCreatingCustom] = useState(false)
  const [editingCustomId, setEditingCustomId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [customActionNotice, setCustomActionNotice] = useState<string | null>(null)
  const [customActionError, setCustomActionError] = useState<string | null>(null)
  const [customBusyId, setCustomBusyId] = useState<string | null>(null)

  const refreshProviderCatalog = useCallback(async (providerId: string, force = true) => {
    setCatalogs((prev) => ({
      ...prev,
      [providerId]: {
        models: prev[providerId]?.models ?? [],
        staleMappingWarnings: prev[providerId]?.staleMappingWarnings ?? [],
        ...(prev[providerId]?.fetchedAt !== undefined
          ? { fetchedAt: prev[providerId].fetchedAt }
          : {}),
        loading: true,
      },
    }))
    try {
      const res = await fetchModels(providerId, force)
      setCatalogs((prev) => ({
        ...prev,
        [providerId]: {
          models: res.models,
          ...(res.fetchedAt !== undefined ? { fetchedAt: res.fetchedAt } : {}),
          ...(res.refreshError !== undefined ? { refreshError: res.refreshError } : {}),
          staleMappingWarnings: res.staleMappingWarnings ?? [],
          loading: false,
        },
      }))
    } catch (err) {
      setCatalogs((prev) => ({
        ...prev,
        [providerId]: {
          models: prev[providerId]?.models ?? [],
          staleMappingWarnings: prev[providerId]?.staleMappingWarnings ?? [],
          refreshError: err instanceof Error ? err.message : String(err),
          loading: false,
        },
      }))
    }
  }, [])

  const reloadAll = useCallback(async () => {
    setLoading(true)
    setGlobalError(null)
    try {
      const [diag, provs, claudeCat] = await Promise.all([
        fetchDiagnostics(),
        fetchProviders(),
        fetchClaudeModels(false),
      ])
      setDiagnostics(diag)
      setProviders(provs)
      setClaudeModels(claudeCat.models)
      setClaudeModelsSource(claudeCat.source === 'sdk-live' ? 'SDK 实时目录' : 'SDK 已验证快照')
      setClaudeModelsError(claudeCat.refreshError ?? null)

      const openCode = provs.find((p) => p.id === OPENCODE_GO_PROVIDER_ID)
      if (openCode !== undefined) {
        void refreshProviderCatalog(openCode.id, false)
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [refreshProviderCatalog])

  useEffect(() => {
    void reloadAll()
  }, [reloadAll])

  const handleRefreshClaudeModels = async (): Promise<void> => {
    setRefreshingClaudeModels(true)
    setClaudeModelsError(null)
    try {
      const res = await fetchClaudeModels(true)
      setClaudeModels(res.models)
      setClaudeModelsSource(res.source === 'sdk-live' ? 'SDK 实时目录' : 'SDK 已验证快照')
      setClaudeModelsError(res.refreshError ?? null)
    } catch (err) {
      setClaudeModelsError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshingClaudeModels(false)
    }
  }

  const handleDeleteCustomProvider = async (prov: ProviderConfigPublic): Promise<void> => {
    setCustomBusyId(prov.id)
    setCustomActionError(null)
    setCustomActionNotice(null)
    try {
      await deleteProvider(prov.id)
      if (editingCustomId === prov.id) setEditingCustomId(null)
      setConfirmDeleteId(null)
      setCustomActionNotice(
        `已删除自定义 Provider「${prov.name}」（${prov.id}）。历史会话快照保持完整，如需恢复旧会话请重新配置或新建会话。`,
      )
      await reloadAll()
    } catch (err) {
      setCustomActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setCustomBusyId(null)
    }
  }

  const handleBackup = async (): Promise<void> => {
    setBackupNotice(null)
    try {
      const res = await triggerManualBackup()
      setBackupNotice(`状态备份已创建（ID：${res.id}，不含任何 API Key）。`)
    } catch (err) {
      setBackupNotice(`备份失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const builtinProviders = providers.filter((p) => p.isBuiltin)
  const customProviders = providers.filter((p) => !p.isBuiltin)

  const warmupLabel =
    diagnostics?.warmupState === 'ready'
      ? '已就绪'
      : diagnostics?.warmupState === 'warming'
        ? '后台预热中'
        : diagnostics?.warmupState === 'failed'
          ? '预热失败'
          : '待初始化'

  return (
    <div style={panelStyle}>
      {/* Official DSH-style Clean Page Header */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <h2
          style={{
            margin: 0,
            fontSize: '16px',
            lineHeight: '24px',
            fontWeight: 500,
            color: 'var(--dsw-alias-label-primary)',
          }}
        >
          Claude Code
        </h2>
        <div style={hintStyle}>
          纯直连（Native Direct）接入 Claude Agent
          SDK；新建会话自动沿用上次在输入框选择的模型、推理等级与 1M
          Context，历史会话快照保持独立隔离。
        </div>
      </div>

      {globalError ? (
        <div style={{ color: 'var(--dsw-alias-label-error)', fontSize: '12px' }}>
          加载配置失败：{globalError}
        </div>
      ) : null}

      {loading ? (
        <div style={hintStyle}>正在加载供应商与运行环境配置…</div>
      ) : (
        <>
          {/* ==================== 1. 供应商列表（1:1 对齐 DSH 官方模型页） ==================== */}
          <section style={sectionBlockStyle}>
            {/* Built-in Providers (Strictly 2 Official Presets) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={subtleGroupLabelStyle}>内置 Provider</div>
              {builtinProviders.map((provider) => (
                <BuiltinProviderCard
                  key={provider.id}
                  provider={provider}
                  claudeModels={claudeModels}
                  catalog={catalogs[provider.id]}
                  onRefreshCatalog={(id) => refreshProviderCatalog(id, true)}
                  onSaved={reloadAll}
                />
              ))}
            </div>

            {/* Custom Providers (Unlimited Independent Multi-Instance List) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
              <div style={subtleGroupLabelStyle}>自定义 Provider</div>

              {customActionNotice ? (
                <div style={{ fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' }}>
                  {customActionNotice}
                </div>
              ) : null}
              {customActionError ? (
                <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>
                  {customActionError}
                </div>
              ) : null}

              {customProviders.map((prov) => {
                const isEditing = editingCustomId === prov.id
                const isConfirmingDelete = confirmDeleteId === prov.id
                const isSupported = prov.apiProtocol === 'anthropic-messages'
                const isBusy = customBusyId === prov.id
                return (
                  <div key={prov.id} style={isEditing ? editorSurfaceStyle : cardStyle}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px',
                        flexWrap: 'wrap',
                        minWidth: 0,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                          minWidth: 0,
                          flex: '1 1 200px',
                        }}
                      >
                        <strong
                          style={{
                            fontSize: '14px',
                            lineHeight: '22px',
                            fontWeight: 500,
                            color: 'var(--dsw-alias-label-primary)',
                          }}
                        >
                          {prov.name}
                        </strong>
                        <span
                          style={{
                            fontSize: '12px',
                            color: 'var(--dsw-alias-label-tertiary)',
                            fontFamily: 'monospace',
                          }}
                        >
                          {prov.id}
                        </span>
                        <ProviderCredentialStatus
                          configured={prov.hasCredential}
                          enabled={prov.enabled}
                          unsupportedProtocol={!isSupported}
                        />
                        {!isSupported ? renderProtocolTag(prov.apiProtocol) : null}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          flexShrink: 0,
                        }}
                      >
                        {!isEditing ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => {
                              setCreatingCustom(false)
                              setConfirmDeleteId(null)
                              setEditingCustomId(prov.id)
                              if (prov.catalogMode === 'auto') {
                                void refreshProviderCatalog(prov.id, false)
                              }
                            }}
                          >
                            编辑
                          </Button>
                        ) : null}
                        {isConfirmingDelete ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={isBusy}
                              onClick={() => void handleDeleteCustomProvider(prov)}
                            >
                              {isBusy ? '删除中…' : '确认删除'}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => {
                                setConfirmDeleteId(null)
                              }}
                            >
                              取消
                            </Button>
                          </>
                        ) : (
                          <button
                            type="button"
                            style={dangerTextButtonStyle}
                            disabled={isBusy}
                            onClick={() => {
                              setConfirmDeleteId(prov.id)
                            }}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>

                    {isEditing ? (
                      <CustomProviderEditorCard
                        embedded
                        initialProvider={prov}
                        claudeModels={claudeModels}
                        {...(catalogs[prov.id] !== undefined ? { catalog: catalogs[prov.id] } : {})}
                        onRefreshCatalog={(id) => refreshProviderCatalog(id, true)}
                        onSaved={async (saved) => {
                          setEditingCustomId(null)
                          setCustomActionNotice(
                            `已保存自定义 Provider「${saved.name}」（ID: ${saved.id}）。新会话将使用最新快照，已有历史会话不受影响。`,
                          )
                          await reloadAll()
                        }}
                        onCancel={() => {
                          setEditingCustomId(null)
                        }}
                      />
                    ) : null}
                  </div>
                )
              })}

              {/* Official DSH Bottom Full-Width Dashed Add Trigger (Swaps Inline to Create Form) */}
              {creatingCustom ? (
                <CustomProviderEditorCard
                  claudeModels={claudeModels}
                  onRefreshCatalog={(id) => refreshProviderCatalog(id, true)}
                  onSaved={async (saved) => {
                    setCreatingCustom(false)
                    setEditingCustomId(null)
                    setCustomActionNotice(
                      `已新增自定义 Provider「${saved.name}」（ID: ${saved.id}）。`,
                    )
                    await reloadAll()
                  }}
                  onCancel={() => {
                    setCreatingCustom(false)
                  }}
                />
              ) : (
                <button
                  type="button"
                  style={dashedAddButtonStyle}
                  onClick={() => {
                    setCreatingCustom(true)
                    setEditingCustomId(null)
                    setConfirmDeleteId(null)
                    setCustomActionNotice(null)
                    setCustomActionError(null)
                  }}
                >
                  + 新增自定义 Provider
                </button>
              )}
            </div>
          </section>

          {/* ==================== 2. 会话与工作区偏好 ==================== */}
          <section style={sectionBlockStyle}>
            <h3 style={sectionTitleStyle}>会话与工作区偏好</h3>

            <div style={{ ...cardStyle, gap: '0px', padding: '4px 14px' }}>
              <div
                style={{
                  padding: '10px 0',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                }}
              >
                <ChineseThinkingPreferenceRow />
              </div>

              <div
                style={{
                  padding: '10px 0',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                }}
              >
                <ProjectClaudeSettingsRow />
              </div>

              <div style={{ padding: '10px 0' }}>
                <IsolatedAutoMemoryRow />
              </div>
            </div>
          </section>

          {/* ==================== 3. 底部折叠项：命令菜单、模型目录与运行诊断 ==================== */}
          <section style={{ ...sectionBlockStyle, gap: '8px' }}>
            <div style={{ ...cardStyle, gap: '0px', padding: '4px 14px' }}>
              <div
                style={{
                  padding: '6px 0',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                }}
              >
                <SlashCommandSettingsCard />
              </div>

              <div style={{ padding: '6px 0' }}>
                <DisclosureRow
                  icon={<StateDot state={claudeModels.length > 0 ? 'done' : 'idle'} />}
                  title={`Claude SDK 真实模型身份目录（${String(claudeModels.length)} 个 · ${claudeModelsSource || 'SDK'}）`}
                  open={modelsOpen}
                  expandable
                  expandOnRowClick
                  onToggle={() => {
                    setModelsOpen((prev) => !prev)
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      paddingTop: '8px',
                      paddingBottom: '4px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={hintStyle}>
                        Claude Agent SDK 内部支持的完整官方模型身份列表。
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={refreshingClaudeModels}
                        onClick={() => void handleRefreshClaudeModels()}
                      >
                        {refreshingClaudeModels ? '正在刷新…' : '刷新模型列表'}
                      </Button>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {claudeModels.map((m) => (
                        <Pill key={m.id}>
                          {m.displayName} · <code>{m.id}</code>
                        </Pill>
                      ))}
                    </div>
                    {claudeModelsError ? (
                      <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>
                        {claudeModelsError}
                      </div>
                    ) : null}
                  </div>
                </DisclosureRow>
              </div>
            </div>

            <div style={{ ...cardStyle, padding: '8px 14px' }}>
              <DisclosureRow
                icon={
                  <StateDot
                    state={
                      diagnostics?.runtimeReady
                        ? 'done'
                        : diagnostics?.warmupState === 'warming'
                          ? 'ongoing'
                          : 'warning'
                    }
                  />
                }
                title={`高级设置 · 运行环境诊断与状态备份（${warmupLabel}）`}
                open={diagOpen}
                expandable
                expandOnRowClick
                onToggle={() => {
                  setDiagOpen((prev) => !prev)
                }}
              >
                {diagnostics ? (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                      paddingTop: '8px',
                      paddingBottom: '4px',
                      fontSize: '12px',
                    }}
                  >
                    <div>
                      <strong>SDK 版本：</strong> {diagnostics.sdkVersion}（平台：
                      {diagnostics.platformTriple} / {diagnostics.libc}）
                    </div>
                    <div>
                      <strong>路由模式：</strong>{' '}
                      {diagnostics.routingMode === 'claude-only' ? '全局 Claude 模式' : '双轨模式'}
                    </div>
                    <div style={{ overflowWrap: 'anywhere' }}>
                      <strong>Runtime 状态：</strong>{' '}
                      {diagnostics.runtimeReady ? '已校验就绪' : '首次运行或预热中自动物化'}
                      {diagnostics.runtimePath ? `（${diagnostics.runtimePath}）` : ''}
                    </div>
                    <div style={{ overflowWrap: 'anywhere' }}>
                      <strong>持久化数据目录：</strong> <code>{diagnostics.dataDir}</code>
                    </div>
                    <div>
                      <strong>DSH 兼容等级：</strong> {diagnostics.dshCompatLevel}
                    </div>
                    {diagnostics.warmupError ? (
                      <div style={{ color: 'var(--dsw-alias-label-error)' }}>
                        预热错误：{diagnostics.warmupError}
                      </div>
                    ) : null}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        marginTop: '4px',
                      }}
                    >
                      <Button size="sm" variant="outline" onClick={() => void handleBackup()}>
                        立即创建状态备份
                      </Button>
                      {backupNotice ? <span style={hintStyle}>{backupNotice}</span> : null}
                    </div>
                  </div>
                ) : null}
              </DisclosureRow>
            </div>
          </section>
        </>
      )}
    </div>
  )
}

function ChineseThinkingPreferenceRow(): JSX.Element {
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    void fetchPreferences()
      .then((res) => {
        if (!mounted) return
        setEnabled(res.preferences.preferChineseThinking)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [])

  const handleToggle = async (next: boolean): Promise<void> => {
    setSaving(true)
    setStatus(null)
    try {
      const saved = await updatePreferences({ preferChineseThinking: next })
      setEnabled(saved.preferences.preferChineseThinking)
      setStatus(next ? '已开启，新启动会话将优先使用简体中文思考与回复。' : '已关闭。')
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 }}>
          <span
            style={{ fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
          >
            优先使用中文思考与回复
          </span>
          <span style={hintStyle}>
            通过 Claude SDK 原生 <code>settings.language</code>{' '}
            与固定系统提示词前缀引导模型以简体中文思考与回复（不影响 Prompt Cache；若需 100%
            强制译文可配合 DSH 原生「思考过程翻译」插件）。
          </span>
        </div>
        <Switch
          label="优先使用中文思考与回复"
          checked={enabled}
          disabled={saving}
          onChange={(checked) => {
            void handleToggle(checked)
          }}
        />
      </div>
      {status ? <div style={hintStyle}>{status}</div> : null}
    </div>
  )
}

function ProjectClaudeSettingsRow(): JSX.Element {
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    void fetchPreferences()
      .then((res) => {
        if (!mounted) return
        setEnabled(res.preferences.loadProjectClaudeSettings)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [])

  const handleToggle = async (next: boolean): Promise<void> => {
    setSaving(true)
    setStatus(null)
    try {
      const saved = await updatePreferences({ loadProjectClaudeSettings: next })
      setEnabled(saved.preferences.loadProjectClaudeSettings)
      setStatus(
        next
          ? '已开启，新启动会话将加载当前工作区 CLAUDE.md 与 .claude/skills、.claude/commands（不读取宿主 ~/.claude）。'
          : '已关闭，新启动会话将跳过工作区 .claude/ 配置。',
      )
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 }}>
          <span
            style={{ fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
          >
            加载项目工作区 .claude/ 配置与技能
          </span>
          <span style={hintStyle}>
            允许 Claude Code 读取当前代码仓库内的 <code>CLAUDE.md</code>、
            <code>.claude/skills/</code> 与 <code>.claude/commands/</code>（严格隔离宿主{' '}
            <code>~/.claude</code>，避免凭据越权）。
          </span>
        </div>
        <Switch
          label="加载项目工作区 .claude/ 配置与技能"
          checked={enabled}
          disabled={saving}
          onChange={(checked) => {
            void handleToggle(checked)
          }}
        />
      </div>
      {status ? <div style={hintStyle}>{status}</div> : null}
    </div>
  )
}

function IsolatedAutoMemoryRow(): JSX.Element {
  const [enabled, setEnabled] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<string | null>(null)

  useEffect(() => {
    let mounted = true
    void fetchPreferences()
      .then((res) => {
        if (!mounted) return
        setEnabled(res.preferences.allowAutoMemory)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [])

  const handleToggle = async (next: boolean): Promise<void> => {
    setSaving(true)
    setStatus(null)
    try {
      const saved = await updatePreferences({ allowAutoMemory: next })
      setEnabled(saved.preferences.allowAutoMemory)
      setStatus(
        next
          ? '已开启，新启动会话将在各自隔离的 CLAUDE_CONFIG_DIR 内启用自动记忆。'
          : '已关闭，新启动会话禁用自动记忆。',
      )
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 }}>
          <span
            style={{ fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
          >
            启用会话隔离自动记忆（Auto Memory）
          </span>
          <span style={hintStyle}>
            在每个会话独立的 <code>CLAUDE_CONFIG_DIR</code> 中开启 Claude Code
            自动记忆，适合长会话跨恢复持续记录上下文，且不同会话间互不串扰。
          </span>
        </div>
        <Switch
          label="启用会话隔离自动记忆"
          checked={enabled}
          disabled={saving}
          onChange={(checked) => {
            void handleToggle(checked)
          }}
        />
      </div>
      {status ? <div style={hintStyle}>{status}</div> : null}
    </div>
  )
}

function SlashCommandSettingsCard(): JSX.Element {
  const [open, setOpen] = useState(false)
  const [commands, setCommands] = useState<readonly SdkSlashCommandInfo[]>([])
  const [enabledSet, setEnabledSet] = useState<Set<string>>(() => new Set())
  const [defaultEnabled, setDefaultEnabled] = useState<readonly string[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (forceRefresh = false) => {
    setLoading(true)
    setError(null)
    try {
      const [caps, prefs] = await Promise.all([
        fetchGlobalCapabilities(forceRefresh),
        fetchPreferences(),
      ])
      const fixedCore = new Set(['plan', 'goal', 'compact', 'model'])
      const configurable = caps.slashCommands.filter(
        (cmd) => cmd.registeredInDshSlashMenu && !fixedCore.has(cmd.name),
      )
      setCommands(configurable)
      setEnabledSet(new Set(prefs.preferences.enabledSlashCommands))
      setDefaultEnabled(prefs.defaultEnabledSlashCommands)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  const handleToggle = (name: string, nextChecked: boolean): void => {
    setNotice(null)
    setEnabledSet((prev) => {
      const next = new Set(prev)
      if (nextChecked) {
        next.add(name)
      } else {
        next.delete(name)
      }
      return next
    })
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const selected = [...enabledSet].sort()
      const res = await updatePreferences({ enabledSlashCommands: selected })
      setEnabledSet(new Set(res.preferences.enabledSlashCommands))
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('relay-claude:slash-prefs-changed'))
      }
      setNotice(
        `已保存并同步 ${String(res.preferences.enabledSlashCommands.length)} 条扩展命令到会话输入框 / 菜单。`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const normalizedQuery = query.trim().toLowerCase()
  const filteredCommands =
    normalizedQuery.length === 0
      ? commands
      : commands.filter(
          (cmd) =>
            cmd.name.toLowerCase().includes(normalizedQuery) ||
            cmd.descriptionZh.toLowerCase().includes(normalizedQuery) ||
            cmd.description.toLowerCase().includes(normalizedQuery),
        )

  const activeCount = commands.filter((c) => enabledSet.has(c.name)).length

  return (
    <DisclosureRow
      icon={<StateDot state={activeCount > 0 ? 'done' : 'idle'} />}
      title={`会话 / 命令菜单开关（已启用 ${String(activeCount)} / ${String(commands.length)}）`}
      open={open}
      expandable
      expandOnRowClick
      onToggle={() => {
        setOpen((prev) => !prev)
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          paddingTop: '8px',
          paddingBottom: '4px',
        }}
      >
        <div style={hintStyle}>
          仅勾选开启的 Claude Code 扩展命令会出现在会话输入框 <code>/</code> 菜单的「Claude
          常用」分组中（<code>/goal</code>、<code>/plan</code>、<code>/compact</code> 与{' '}
          <code>/model</code> 已按 DSH 原生样式固定提供）。
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
          }}
        >
          <input
            type="text"
            style={{ ...textInputStyle, flex: '1 1 180px', width: 'auto' }}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
            }}
            placeholder="搜索命令名或中文说明…"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={saving || loading}
            onClick={() => {
              setEnabledSet(new Set(defaultEnabled))
              setNotice(null)
            }}
          >
            仅常用默认
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || loading}
            onClick={() => {
              setEnabledSet(new Set(commands.map((c) => c.name)))
              setNotice(null)
            }}
          >
            全部开启
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || loading}
            onClick={() => {
              setEnabledSet(new Set())
              setNotice(null)
            }}
          >
            全部关闭
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || loading}
            onClick={() => void load(true)}
          >
            刷新列表
          </Button>
          <Button size="sm" disabled={saving || loading} onClick={() => void handleSave()}>
            {saving ? '正在同步…' : '保存生效'}
          </Button>
        </div>

        {notice ? (
          <div style={{ fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' }}>
            {notice}
          </div>
        ) : null}
        {error ? (
          <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-error)' }}>{error}</div>
        ) : null}

        {loading ? (
          <div style={hintStyle}>正在读取 Claude SDK 命令目录…</div>
        ) : filteredCommands.length === 0 ? (
          <div style={hintStyle}>未找到匹配的 Slash Command（可点击「刷新列表」从 SDK 拉取）。</div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))',
              gap: '8px',
              maxHeight: '320px',
              overflowY: 'auto',
              padding: '2px',
            }}
          >
            {filteredCommands.map((cmd) => {
              const checked = enabledSet.has(cmd.name)
              return (
                <div
                  key={cmd.name}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    border: '0.5px solid var(--dsw-alias-border-l1)',
                    backgroundColor: 'var(--dsw-alias-bg-base)',
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '2px',
                      minWidth: 0,
                      flex: '1 1 auto',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <code style={{ fontSize: '12px', fontWeight: 600 }}>/{cmd.name}</code>
                      {cmd.terminalOnly ? <Tag tone="warning">终端受限</Tag> : null}
                    </div>
                    <span
                      style={{
                        fontSize: '11px',
                        color: 'var(--dsw-alias-label-secondary)',
                        lineHeight: 1.45,
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {cmd.descriptionZh}
                    </span>
                  </div>
                  <Switch
                    checked={checked}
                    onChange={(next) => {
                      handleToggle(cmd.name, next)
                    }}
                    label={`启用 /${cmd.name}`}
                    disabled={saving}
                  />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </DisclosureRow>
  )
}
