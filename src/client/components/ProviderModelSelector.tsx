/**
 * Native DSH Composer Model & Reasoning Effort Selector (`conversation.input.model` slot).
 *
 * 1:1 aligned with DSH `v0.2.3-alpha.3` official `ui-model-selection` (`ModelSelect`):
 * - Trigger button renders compactly: Claude icon + real active model name + 1M tag (when on)
 *   + reasoning effort label + native chevron down.
 * - Root menu (`MenuSurface`) uses DSH's two-level drill-down pattern:
 *   1. 模型          ─── <real active model name>  >  (drills into provider-grouped `MenuGroup` list)
 *   2. 推理等级      ─── <current effort>          >  (drills into effort list)
 *   3. 1M Context    ─── [Switch]                     (compact inline row above Agent Teams)
 *   4. 智能体团队协作 ─── (native `conversation.input.model.options` passthrough)
 * - Model sub-menu groups enabled providers via DSH native `MenuGroup` and displays pure real
 *   model names (e.g. `deepseek-v4-pro`, `deepseek-flash`, `deepseek-v4.1-flash`); detailed
 *   role/mapping snapshots live in the right-side Session Info Panel.
 * - Switching model / effort / 1M updates the current session AND saves as the last-used choice
 *   for future newly created sessions (matching DSH native behavior), without ever mutating
 *   any existing historical session snapshots.
 */
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  Input,
  MenuGroup,
  MenuSurface,
  StateDot,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DEEPSEEK_FLASH_DISPLAY_NAME,
  DEEPSEEK_FLASH_MODEL_ID,
  DEEPSEEK_PRO_DISPLAY_NAME,
  DEEPSEEK_PRO_MODEL_ID,
  resolveDeepSeekTargetDisplayName,
  resolveDeepSeekTargetModelId,
  resolveModelDisplayName,
} from '../../shared/model-display.js'
import type {
  ClaudeModelInfo,
  EffortLevel,
  ProviderConfigPublic,
  SessionClaudeBinding,
  ThinkingMode,
} from '../../shared/types.js'
import {
  fetchClaudeModels,
  fetchPreferences,
  fetchProviders,
  fetchSessionBindingState,
  updatePreferences,
  updateSessionBinding,
} from '../api.js'
import { ClaudeIcon } from './ClaudeIcon.js'

export type SlotRenderFn = (
  slotName: string,
  props?: Record<string, unknown>,
  options?: { readonly entryKey?: string },
) => ReactNode

export interface ProviderModelSelectorProps {
  readonly sessionId: string
  readonly renderSlot?: SlotRenderFn
}

type ActivePane =
  | { readonly kind: 'root' }
  | { readonly kind: 'model' }
  | { readonly kind: 'effort' }
  | { readonly kind: 'detail'; readonly key: string; readonly title?: string }

interface EffortChoice {
  readonly key: 'none' | EffortLevel
  readonly label: string
  readonly title: string
}

interface ModelMenuChoice {
  readonly key: string
  readonly providerId: string
  readonly providerKind: ProviderConfigPublic['kind']
  readonly claudeModelId: string
  readonly actualModelId?: string
  /** Raw target wire ID for display tooltips and DeepSeek ID-based active matching. */
  readonly targetModelId?: string
  /** Canonical DSH-style display name shown in trigger and model menu (display-only). */
  readonly displayName: string
  /** Optional disambiguation tag ONLY when two entries share the exact same displayName in one group. */
  readonly disambiguator?: string
}

interface ProviderModelGroup {
  readonly provider: ProviderConfigPublic
  readonly items: readonly ModelMenuChoice[]
  readonly emptyHint?: string
}

/**
 * Official DeepSeek thinking mode & effort levels:
 * https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/
 */
const DEEPSEEK_EFFORT_CHOICES: readonly EffortChoice[] = [
  { key: 'none', label: '关闭', title: 'thinking: disabled (关闭思考模式)' },
  { key: 'low', label: 'Low', title: 'DeepSeek output_config.effort: low' },
  { key: 'high', label: 'High', title: 'DeepSeek output_config.effort: high (默认)' },
  { key: 'max', label: 'Max', title: 'DeepSeek output_config.effort: max' },
]

const FULL_EFFORT_CHOICES: readonly EffortChoice[] = [
  { key: 'none', label: '关闭', title: 'thinking: disabled' },
  { key: 'low', label: 'Low', title: 'effort: low' },
  { key: 'medium', label: 'Medium', title: 'effort: medium' },
  { key: 'high', label: 'High', title: 'effort: high' },
  { key: 'xhigh', label: 'XHigh', title: 'effort: xhigh' },
  { key: 'max', label: 'Max', title: 'effort: max' },
]

function formatEffortDisplay(
  thinkingMode: ThinkingMode | undefined,
  effort: EffortLevel | null | undefined,
): string {
  if (thinkingMode === 'disabled') return '关闭'
  if (effort === undefined || effort === null) return 'High'
  if (effort === 'xhigh') return 'XHigh'
  return effort.charAt(0).toUpperCase() + effort.slice(1)
}

function shortClaudeRoleTag(claudeModelId: string): string {
  const lower = claudeModelId.toLowerCase()
  if (lower.includes('opus')) return 'Opus'
  if (lower.includes('haiku')) return 'Haiku'
  if (lower.includes('sonnet')) return 'Sonnet'
  return claudeModelId
}

const cellButtonStyle: CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '10px',
  width: '100%',
  minHeight: '34px',
  padding: '6px 10px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '20px',
  textAlign: 'left',
  cursor: 'pointer',
}

const optionRowStyle = (selected: boolean): CSSProperties => ({
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  width: '100%',
  minHeight: '32px',
  padding: '5px 8px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  background: selected
    ? 'var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover))'
    : 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '18px',
  textAlign: 'left',
  cursor: 'pointer',
})

const subPaneHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  padding: '2px 4px 6px',
  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
  marginBottom: '4px',
}

export function ProviderModelSelector({
  sessionId,
  renderSlot,
}: ProviderModelSelectorProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const loadSeqRef = useRef(0)
  const activeSessionIdRef = useRef(sessionId)
  activeSessionIdRef.current = sessionId

  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<ActivePane>({ kind: 'root' })
  const [searchQuery, setSearchQuery] = useState('')
  const [menuPos, setMenuPos] = useState<{
    readonly left: number
    readonly bottom: number
    readonly maxHeight: number
  }>({ left: 12, bottom: 72, maxHeight: 400 })
  const [providers, setProviders] = useState<readonly ProviderConfigPublic[]>([])
  const [claudeModels, setClaudeModels] = useState<readonly ClaudeModelInfo[]>([])
  const [binding, setBinding] = useState<SessionClaudeBinding | null>(null)
  const [lastProviderId, setLastProviderId] = useState<string | undefined>(undefined)
  const [lastClaudeModelId, setLastClaudeModelId] = useState<string | undefined>(undefined)
  const [lastActualModelId, setLastActualModelId] = useState<string | undefined>(undefined)
  const [lastThinkingMode, setLastThinkingMode] = useState<ThinkingMode | undefined>(undefined)
  const [lastEffort, setLastEffort] = useState<EffortLevel | null | undefined>(undefined)
  const [lastEnable1MContext, setLastEnable1MContext] = useState<boolean | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadData = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current
    const targetSessionId = sessionId
    try {
      const [provs, claudeCat, state, prefsRes] = await Promise.all([
        fetchProviders(),
        fetchClaudeModels(false),
        targetSessionId
          ? fetchSessionBindingState(targetSessionId)
          : Promise.resolve({ binding: null, visualStatus: 'idle' as const }),
        fetchPreferences().catch(() => null),
      ])
      if (loadSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSessionId) {
        return
      }
      setProviders(provs)
      setClaudeModels(claudeCat.models)
      setBinding(state.binding)
      if (prefsRes !== null) {
        setLastProviderId(prefsRes.preferences.defaultProviderId)
        setLastClaudeModelId(prefsRes.preferences.defaultClaudeModelId)
        setLastActualModelId(prefsRes.preferences.defaultActualModelId)
        setLastThinkingMode(prefsRes.preferences.defaultThinkingMode)
        setLastEffort(prefsRes.preferences.defaultEffort)
        setLastEnable1MContext(prefsRes.preferences.defaultEnable1MContext)
      }
    } catch (err) {
      if (loadSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSessionId) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [sessionId])

  useEffect(() => {
    loadSeqRef.current += 1
    setBinding(null)
    setError(null)
    setPane({ kind: 'root' })
    setSearchQuery('')
    setBusy(false)
    void loadData()
  }, [sessionId, loadData])

  const updateAnchorPosition = useCallback(() => {
    const el = triggerRef.current
    if (el === null || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const menuWidth =
      pane.kind === 'root'
        ? Math.min(268, Math.max(228, window.innerWidth - 24))
        : Math.min(296, Math.max(244, window.innerWidth - 24))
    const clampedLeft = Math.max(
      12,
      Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12),
    )
    const bottom = Math.max(12, window.innerHeight - rect.top + 8)
    const maxHeight = Math.max(220, Math.min(440, rect.top - 20))
    setMenuPos({ left: clampedLeft, bottom, maxHeight })
  }, [pane.kind])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    updateAnchorPosition()
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) === true) return
      if (menuRef.current?.contains(target) === true) return
      setOpen(false)
      setPane({ kind: 'root' })
      setSearchQuery('')
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (pane.kind !== 'root') {
          setPane({ kind: 'root' })
          setSearchQuery('')
        } else {
          setOpen(false)
        }
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', updateAnchorPosition)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', updateAnchorPosition)
    }
  }, [open, pane, updateAnchorPosition])

  const enabledProviders = useMemo(() => {
    const enabled = providers.filter((p) => p.enabled)
    return enabled.length > 0 ? enabled : providers
  }, [providers])

  const currentProvider = useMemo(
    () =>
      providers.find((p) => p.id === binding?.providerId) ??
      (lastProviderId !== undefined
        ? enabledProviders.find((p) => p.id === lastProviderId)
        : undefined) ??
      enabledProviders[0] ??
      providers[0],
    [providers, binding?.providerId, lastProviderId, enabledProviders],
  )

  const providerGroups = useMemo<readonly ProviderModelGroup[]>(() => {
    const opusModelId =
      claudeModels.find((m) => m.id.toLowerCase().includes('opus'))?.id ?? 'claude-opus-5-5'
    const sonnetModelId =
      claudeModels.find((m) => m.id.toLowerCase().includes('sonnet'))?.id ?? 'claude-sonnet-5-5'

    const groups: ProviderModelGroup[] = []
    for (const provider of enabledProviders) {
      if (provider.apiProtocol !== 'anthropic-messages') {
        continue
      }

      if (provider.kind === 'deepseek') {
        groups.push({
          provider,
          items: [
            {
              key: `${provider.id}::${opusModelId}`,
              providerId: provider.id,
              providerKind: provider.kind,
              claudeModelId: opusModelId,
              targetModelId: DEEPSEEK_PRO_MODEL_ID,
              displayName: DEEPSEEK_PRO_DISPLAY_NAME,
            },
            {
              key: `${provider.id}::${sonnetModelId}`,
              providerId: provider.id,
              providerKind: provider.kind,
              claudeModelId: sonnetModelId,
              targetModelId: DEEPSEEK_FLASH_MODEL_ID,
              displayName: DEEPSEEK_FLASH_DISPLAY_NAME,
            },
          ],
        })
        continue
      }

      const mappings =
        binding?.providerId === provider.id &&
        binding.manualMappings !== undefined &&
        binding.manualMappings.length > 0
          ? binding.manualMappings
          : provider.modelMappings

      if (mappings.length > 0) {
        const resolvedRows = mappings.map((entry) => ({
          entry,
          displayName: resolveModelDisplayName(entry.providerModelId, { provider, claudeModels }),
        }))
        const nameCounts = new Map<string, number>()
        for (const row of resolvedRows) {
          nameCounts.set(row.displayName, (nameCounts.get(row.displayName) ?? 0) + 1)
        }
        groups.push({
          provider,
          items: resolvedRows.map(({ entry, displayName }) => ({
            key: `${provider.id}::${entry.claudeModelId}::${entry.providerModelId}`,
            providerId: provider.id,
            providerKind: provider.kind,
            claudeModelId: entry.claudeModelId,
            actualModelId: entry.providerModelId,
            targetModelId: entry.providerModelId,
            displayName,
            ...((nameCounts.get(displayName) ?? 0) > 1
              ? { disambiguator: shortClaudeRoleTag(entry.claudeModelId) }
              : {}),
          })),
        })
        continue
      }

      // Custom Anthropic-compatible provider with manual models or direct Claude models
      if (provider.kind === 'generic-anthropic') {
        const manualModels = provider.manualModels
        if (manualModels.length > 0) {
          groups.push({
            provider,
            items: manualModels.map((m) => ({
              key: `${provider.id}::${sonnetModelId}::${m.id}`,
              providerId: provider.id,
              providerKind: provider.kind,
              claudeModelId: sonnetModelId,
              actualModelId: m.id,
              targetModelId: m.id,
              displayName: resolveModelDisplayName(m.id, { provider, claudeModels }),
            })),
          })
        } else {
          groups.push({
            provider,
            items: claudeModels.map((m) => ({
              key: `${provider.id}::${m.id}`,
              providerId: provider.id,
              providerKind: provider.kind,
              claudeModelId: m.id,
              targetModelId: m.id,
              displayName: resolveModelDisplayName(m.id, { provider, claudeModels }),
            })),
          })
        }
        continue
      }

      // OpenCode Go with no saved mappings yet
      groups.push({
        provider,
        items: [],
        emptyHint: '请先在「设置 → Claude Code」配置模型映射',
      })
    }
    return groups
  }, [enabledProviders, claudeModels, binding])

  const totalModelItems = useMemo(
    () => providerGroups.reduce((sum, g) => sum + g.items.length, 0),
    [providerGroups],
  )
  const showModelSearch = totalModelItems > 4

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!showModelSearch || q.length === 0) return providerGroups
    return providerGroups
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) =>
            item.displayName.toLowerCase().includes(q) ||
            (item.actualModelId?.toLowerCase().includes(q) ?? false) ||
            (item.targetModelId?.toLowerCase().includes(q) ?? false) ||
            item.claudeModelId.toLowerCase().includes(q) ||
            group.provider.name.toLowerCase().includes(q),
        ),
      }))
      .filter((group) => group.items.length > 0)
  }, [providerGroups, searchQuery, showModelSearch])

  const currentClaudeModelId =
    binding?.claudeModelId ??
    binding?.modelId ??
    (binding === null ? lastClaudeModelId : undefined) ??
    claudeModels[0]?.id ??
    'claude-sonnet-5-5'

  const currentActualModelId =
    binding?.actualModelId ?? (binding === null ? lastActualModelId : undefined)

  const currentRawTargetId = useMemo(() => {
    if (currentProvider?.kind === 'deepseek') {
      return resolveDeepSeekTargetModelId(currentClaudeModelId)
    }
    if (currentActualModelId !== undefined && currentActualModelId.trim().length > 0) {
      return currentActualModelId.trim()
    }
    const mapped = currentProvider?.modelMappings.find(
      (m) => m.claudeModelId === currentClaudeModelId,
    )
    if (mapped !== undefined) return mapped.providerModelId
    return currentClaudeModelId
  }, [currentProvider, currentClaudeModelId, currentActualModelId])

  const currentRealModelName = useMemo(() => {
    if (currentProvider?.kind === 'deepseek') {
      return resolveDeepSeekTargetDisplayName(currentClaudeModelId)
    }
    const opts = {
      ...(currentProvider !== undefined ? { provider: currentProvider } : {}),
      claudeModels,
    }
    if (currentActualModelId !== undefined && currentActualModelId.trim().length > 0) {
      return resolveModelDisplayName(currentActualModelId, opts)
    }
    const mapped = currentProvider?.modelMappings.find(
      (m) => m.claudeModelId === currentClaudeModelId,
    )
    if (mapped !== undefined) {
      return resolveModelDisplayName(mapped.providerModelId, opts)
    }
    return resolveModelDisplayName(currentClaudeModelId, opts)
  }, [currentProvider, currentClaudeModelId, currentActualModelId, claudeModels])

  const isDeepSeek = currentProvider?.kind === 'deepseek'
  const effortChoices = isDeepSeek ? DEEPSEEK_EFFORT_CHOICES : FULL_EFFORT_CHOICES
  const effectiveThinkingMode =
    binding?.thinkingMode ?? (binding === null ? lastThinkingMode : undefined)
  const effectiveEffort = binding?.effort ?? (binding === null ? lastEffort : undefined)
  const currentEffortKey: 'none' | EffortLevel =
    effectiveThinkingMode === 'disabled' ? 'none' : (effectiveEffort ?? 'high')
  const effortDisplay = formatEffortDisplay(effectiveThinkingMode, effectiveEffort)
  const current1MEnabled =
    binding?.enable1MContext ?? (binding === null ? lastEnable1MContext : undefined) ?? false

  const handleSelectModel = async (item: ModelMenuChoice): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const targetIsDeepSeek = item.providerKind === 'deepseek'
      const nextEffort: EffortLevel | undefined =
        targetIsDeepSeek && (effectiveEffort === 'medium' || effectiveEffort === 'xhigh')
          ? 'high'
          : undefined

      const sessionPatch = {
        ...(currentProvider?.id !== item.providerId ? { providerId: item.providerId } : {}),
        claudeModelId: item.claudeModelId,
        ...(item.actualModelId !== undefined ? { actualModelId: item.actualModelId } : {}),
        ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
      }

      const [updated] = await Promise.all([
        updateSessionBinding(sessionId, sessionPatch),
        // Remember as last-used choice for future newly created sessions (never mutates old sessions)
        updatePreferences({
          defaultProviderId: item.providerId,
          defaultClaudeModelId: item.claudeModelId,
          defaultActualModelId: item.actualModelId ?? null,
          ...(nextEffort !== undefined ? { defaultEffort: nextEffort } : {}),
        }).catch(() => null),
      ])

      setBinding(updated)
      setLastProviderId(item.providerId)
      setLastClaudeModelId(item.claudeModelId)
      setLastActualModelId(item.actualModelId)
      if (nextEffort !== undefined) setLastEffort(nextEffort)
      setOpen(false)
      setPane({ kind: 'root' })
      setSearchQuery('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleSelectEffort = async (choice: EffortChoice): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const sessionPatch =
        choice.key === 'none'
          ? { thinkingMode: 'disabled' as ThinkingMode, effort: null }
          : { thinkingMode: 'adaptive' as ThinkingMode, effort: choice.key }
      const prefsPatch =
        choice.key === 'none'
          ? { defaultThinkingMode: 'disabled' as ThinkingMode, defaultEffort: null }
          : { defaultThinkingMode: 'adaptive' as ThinkingMode, defaultEffort: choice.key }

      const [updated] = await Promise.all([
        updateSessionBinding(sessionId, sessionPatch),
        updatePreferences(prefsPatch).catch(() => null),
      ])

      setBinding(updated)
      setLastThinkingMode(prefsPatch.defaultThinkingMode)
      setLastEffort(prefsPatch.defaultEffort)
      setOpen(false)
      setPane({ kind: 'root' })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleToggle1MContext = async (nextEnabled: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const [updated] = await Promise.all([
        updateSessionBinding(sessionId, { enable1MContext: nextEnabled }),
        updatePreferences({ defaultEnable1MContext: nextEnabled }).catch(() => null),
      ])
      setBinding(updated)
      setLastEnable1MContext(nextEnabled)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const slotControls = {
    locked: busy,
    dismiss: () => {
      setOpen(false)
      setPane({ kind: 'root' })
      setSearchQuery('')
    },
    reportFailure: (message: string) => {
      setError(message)
    },
  }

  const menuNode =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            data-claude-model-menu="true"
            style={{
              position: 'fixed',
              left: `${String(menuPos.left)}px`,
              bottom: `${String(menuPos.bottom)}px`,
              width:
                pane.kind === 'root'
                  ? 'min(268px, calc(100vw - 24px))'
                  : 'min(296px, calc(100vw - 24px))',
              zIndex: 9999,
            }}
          >
            <MenuSurface
              role={pane.kind === 'detail' ? 'group' : 'menu'}
              aria-label={pane.kind === 'detail' ? (pane.title ?? '选项') : 'Claude Code 模型菜单'}
              style={{
                maxHeight: `${String(menuPos.maxHeight)}px`,
                overflowY: 'auto',
                padding: '6px',
                borderRadius: 'var(--dsw-radius-lg, 12px)',
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base))',
                boxShadow: 'var(--dsw-shadow-popover, 0 8px 28px rgba(0, 0, 0, 0.14))',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
              }}
            >
              {pane.kind === 'root' ? (
                <>
                  {/* 1. 模型 -> 二级菜单 */}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    style={cellButtonStyle}
                    onClick={() => {
                      setError(null)
                      setSearchQuery('')
                      setPane({ kind: 'model' })
                    }}
                  >
                    <span style={{ flex: '0 0 auto', fontWeight: 400 }}>模型</span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        minWidth: 0,
                        marginLeft: 'auto',
                        color: 'var(--dsw-alias-label-secondary)',
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {currentRealModelName}
                      </span>
                      <IconChevronRightOutlineRegular size={14} />
                    </span>
                  </button>

                  {/* 2. 推理等级 -> 二级菜单 */}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    style={cellButtonStyle}
                    onClick={() => {
                      setError(null)
                      setPane({ kind: 'effort' })
                    }}
                  >
                    <span style={{ flex: '0 0 auto', fontWeight: 400 }}>推理等级</span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        marginLeft: 'auto',
                        color: 'var(--dsw-alias-label-secondary)',
                      }}
                    >
                      <span>{effortDisplay}</span>
                      <IconChevronRightOutlineRegular size={14} />
                    </span>
                  </button>

                  {/* 3. 1M Context 紧凑开关（位于「推理等级」下面、「智能体团队协作」上面） */}
                  <div
                    role="menuitemcheckbox"
                    aria-checked={current1MEnabled}
                    style={{
                      ...cellButtonStyle,
                      cursor: 'default',
                    }}
                  >
                    <span style={{ flex: '0 0 auto', fontWeight: 400 }}>1M Context</span>
                    <Switch
                      label="启用 1M Context"
                      checked={current1MEnabled}
                      disabled={busy}
                      onChange={(checked) => {
                        void handleToggle1MContext(checked)
                      }}
                    />
                  </div>

                  {/* 4. DSH 原生子槽位扩展（如「智能体团队协作」） */}
                  {renderSlot !== undefined
                    ? renderSlot('conversation.input.model.options', {
                        ...slotControls,
                        openPane: (nextPane: { readonly key: string; readonly title?: string }) => {
                          setPane({
                            kind: 'detail',
                            key: nextPane.key,
                            ...(nextPane.title !== undefined ? { title: nextPane.title } : {}),
                          })
                        },
                      })
                    : null}
                </>
              ) : null}

              {pane.kind === 'model' ? (
                <>
                  <div style={subPaneHeaderStyle}>
                    <button
                      type="button"
                      onClick={() => {
                        setPane({ kind: 'root' })
                        setSearchQuery('')
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--dsw-alias-label-secondary)',
                        cursor: 'pointer',
                        fontSize: '12px',
                        padding: '2px 4px',
                      }}
                    >
                      ← 返回
                    </button>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 500,
                        color: 'var(--dsw-alias-label-primary)',
                      }}
                    >
                      模型
                    </span>
                    <span style={{ width: '36px' }} />
                  </div>

                  {showModelSearch ? (
                    <div
                      style={{
                        position: 'relative',
                        display: 'flex',
                        alignItems: 'center',
                        marginBottom: '4px',
                      }}
                    >
                      <Input
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value)
                        }}
                        placeholder="搜索模型…"
                        style={{ width: '100%', boxSizing: 'border-box', fontSize: '12px' }}
                      />
                      {searchQuery.length > 0 ? (
                        <button
                          type="button"
                          aria-label="清空搜索"
                          onClick={() => {
                            setSearchQuery('')
                          }}
                          style={{
                            position: 'absolute',
                            right: '6px',
                            border: 'none',
                            background: 'transparent',
                            color: 'var(--dsw-alias-label-tertiary)',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            padding: '2px',
                          }}
                        >
                          <IconCloseFillRegular size={14} />
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {filteredGroups.length === 0 ? (
                      <div
                        style={{
                          padding: '10px 8px',
                          fontSize: '12px',
                          color: 'var(--dsw-alias-label-tertiary)',
                          textAlign: 'center',
                        }}
                      >
                        未找到匹配模型
                      </div>
                    ) : (
                      filteredGroups.map((group) => (
                        <MenuGroup key={group.provider.id} label={group.provider.name}>
                          {group.items.length === 0 ? (
                            <div
                              style={{
                                padding: '6px 8px',
                                fontSize: '12px',
                                color: 'var(--dsw-alias-label-tertiary)',
                              }}
                            >
                              {group.emptyHint ?? '暂无可用模型'}
                            </div>
                          ) : (
                            group.items.map((item) => {
                              const selected =
                                currentProvider?.id === item.providerId &&
                                (item.providerKind === 'deepseek'
                                  ? resolveDeepSeekTargetModelId(currentClaudeModelId) ===
                                    item.targetModelId
                                  : item.actualModelId !== undefined
                                    ? currentActualModelId === item.actualModelId &&
                                      currentClaudeModelId === item.claudeModelId
                                    : currentClaudeModelId === item.claudeModelId)
                              const rawIdForTooltip = item.targetModelId ?? item.claudeModelId
                              return (
                                <button
                                  key={item.key}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={selected}
                                  disabled={busy}
                                  title={
                                    rawIdForTooltip !== item.displayName
                                      ? `${item.displayName} (${rawIdForTooltip})`
                                      : item.displayName
                                  }
                                  style={optionRowStyle(selected)}
                                  onClick={() => {
                                    void handleSelectModel(item)
                                  }}
                                >
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '6px',
                                      minWidth: 0,
                                    }}
                                  >
                                    <span
                                      style={{
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        fontWeight: selected ? 500 : 400,
                                      }}
                                    >
                                      {item.displayName}
                                    </span>
                                    {item.disambiguator !== undefined ? (
                                      <Tag tone="quiet">{item.disambiguator}</Tag>
                                    ) : null}
                                  </span>
                                  <span
                                    style={{
                                      flex: '0 0 auto',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      color: 'var(--dsw-alias-label-primary)',
                                    }}
                                  >
                                    {selected ? <IconCheckOutlineRegular size={14} /> : null}
                                  </span>
                                </button>
                              )
                            })
                          )}
                        </MenuGroup>
                      ))
                    )}
                  </div>
                </>
              ) : null}

              {pane.kind === 'effort' ? (
                <>
                  <div style={subPaneHeaderStyle}>
                    <button
                      type="button"
                      onClick={() => {
                        setPane({ kind: 'root' })
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--dsw-alias-label-secondary)',
                        cursor: 'pointer',
                        fontSize: '12px',
                        padding: '2px 4px',
                      }}
                    >
                      ← 返回
                    </button>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 500,
                        color: 'var(--dsw-alias-label-primary)',
                      }}
                    >
                      推理等级
                    </span>
                    <span style={{ width: '36px' }} />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    {effortChoices.map((choice) => {
                      const selected = currentEffortKey === choice.key
                      return (
                        <button
                          key={choice.key}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          disabled={busy}
                          title={choice.title}
                          style={optionRowStyle(selected)}
                          onClick={() => {
                            void handleSelectEffort(choice)
                          }}
                        >
                          <span style={{ fontWeight: selected ? 500 : 400 }}>{choice.label}</span>
                          <span style={{ display: 'inline-flex', alignItems: 'center' }}>
                            {selected ? <IconCheckOutlineRegular size={14} /> : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </>
              ) : null}

              {pane.kind === 'detail' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={subPaneHeaderStyle}>
                    <button
                      type="button"
                      onClick={() => {
                        setPane({ kind: 'root' })
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--dsw-alias-label-secondary)',
                        cursor: 'pointer',
                        fontSize: '12px',
                        padding: '2px 4px',
                      }}
                    >
                      ← 返回
                    </button>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 500,
                        color: 'var(--dsw-alias-label-primary)',
                      }}
                    >
                      {pane.title ?? '详情'}
                    </span>
                    <span style={{ width: '36px' }} />
                  </div>
                  {renderSlot !== undefined
                    ? renderSlot('conversation.input.model.pane', slotControls, {
                        entryKey: pane.key,
                      })
                    : null}
                  {pane.key === 'agent-team' ? (
                    <div
                      style={{
                        fontSize: '11px',
                        lineHeight: '16px',
                        color: 'var(--dsw-alias-label-tertiary)',
                        paddingTop: '6px',
                        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
                      }}
                    >
                      Claude Code 映射说明：启用后注入{' '}
                      <code>CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1</code> 与 <code>in-process</code>{' '}
                      队友模式；单层 Subagent 始终原生可用，但 Claude 内部队友任务不镜像至 DSH
                      原生共享任务板。
                    </div>
                  ) : null}
                </div>
              ) : null}

              {error !== null ? (
                <div
                  style={{
                    fontSize: '12px',
                    color: 'var(--dsw-alias-label-error)',
                    padding: '4px 6px',
                  }}
                >
                  {error}
                </div>
              ) : null}
            </MenuSurface>
          </div>,
          document.body,
        )
      : null

  return (
    <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        title={`${currentRealModelName}${currentRawTargetId !== currentRealModelName ? ` (${currentRawTargetId})` : ''}${current1MEnabled ? ' · 1M' : ''} · ${effortDisplay}`}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev
            if (next) {
              setPane({ kind: 'root' })
              setSearchQuery('')
              void loadData()
            }
            return next
          })
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          maxWidth: 'min(260px, 56vw)',
          minHeight: '30px',
          padding: '4px 10px',
          borderRadius: 'var(--dsw-radius-md, 8px)',
          border: 'none',
          background: open ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: '13px',
          lineHeight: '18px',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <ClaudeIcon size={14} />
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            fontWeight: 500,
          }}
        >
          {currentRealModelName}
        </span>
        {current1MEnabled ? <Tag tone="info">1M</Tag> : null}
        <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }}>
          {effortDisplay}
        </span>
        {busy ? (
          <StateDot state="ongoing" size={6} />
        ) : (
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              color: 'var(--dsw-alias-label-tertiary)',
              transform: open ? 'rotate(180deg)' : 'none',
              transition: 'transform 140ms ease',
            }}
          >
            <IconChevronDownOutlineRegular size={14} />
          </span>
        )}
      </button>
      {menuNode}
    </div>
  )
}
