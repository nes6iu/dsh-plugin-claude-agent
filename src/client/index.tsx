/**
 * M9: Browser Client entry point for dsh-plugin-claude-agent (ADR-003).
 *
 * Contributes exclusively to official DSH UI Slots and CommandUi using official
 * `@deepseek-ai/dsh-client-ui-primitives` and `--dsw-alias-*` tokens:
 * - `conversation.input.model` (Native Provider & Model selector with child slots `.label`,
 *   `.options`, `.pane` preserving compatibility with third-party/official plugins)
 * - `commandUi` `/model` popupSelect command (fully localized in Simplified Chinese)
 * - `sidebar.session.row.leading` (Official Claude Code Spark icon identifying Claude sessions)
 * - `conversation.session.header.actions` (Read-only Claude Code mode + live visual status badge:
 *   idle / running / waiting_input / interrupted — NEVER a standalone config button)
 * - `conversation.session.panel.environment.row` (Session snapshot summary in Simplified Chinese)
 * - `conversation.session.panel.section` (Claude Code Capabilities Discovery & Operations panel)
 * - `settings.section` + `settings.section.icon` + `plugins.bundle.config` (Native Settings)
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  IconBrowseOutlineRegular,
  IconCheckCircleOutlineRegular,
  IconClockOutlineRegular,
  IconCodeOutlineRegular,
  IconDatabaseOutlineRegular,
  IconDataOutlineRegular,
  IconEnhanceOutlineRegular,
  IconFilesDiffOutlineRegular,
  IconFlatListOutlineRegular,
  IconGaugeOutlineRegular,
  IconHubOutlineRegular,
  IconInspectOutlineRegular,
  IconLayersOutlineRegular,
  IconListPenOutlineRegular,
  IconNewChatOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconPlayOutlineRegular,
  IconPluginPinwheelOutlineRegular,
  IconRefreshOutlineRegular,
  IconShieldOutlineRegular,
  IconSlidersTwoOutlineRegular,
  StateDot,
  Tag,
  type IconProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useEffect, useState, type ComponentType, type JSX, type ReactNode } from 'react'
import {
  resolveDeepSeekTargetDisplayName,
  resolveDeepSeekTargetModelId,
  resolveModelDisplayName,
} from '../shared/model-display.js'
import {
  CLAUDE_PRESET_ID,
  CLAUDE_SDK_PINNED_VERSION,
  DEFAULT_DISPLAY_NAME,
  PLUGIN_NAME,
  type ClaudeAgentVisualStatus,
  type SdkSlashCommandInfo,
  type SessionClaudeBinding,
} from '../shared/types.js'
import {
  fetchClaudeModels,
  fetchDiagnostics,
  fetchGlobalCapabilities,
  fetchPreferences,
  fetchProviders,
  fetchSessionBindingState,
  updatePreferences,
  updateSessionBinding,
} from './api.js'
import { CapabilitiesPanel } from './components/CapabilitiesPanel.js'
import { ClaudeIcon } from './components/ClaudeIcon.js'
import {
  CLAUDE_NATIVE_TOOLVIEW_NAMES,
  ClaudeToolView,
  type ClaudeToolViewProps,
} from './components/ClaudeToolViews.js'
import { ProviderModelSelector, type SlotRenderFn } from './components/ProviderModelSelector.js'
import { SettingsPanel } from './components/SettingsPanel.js'

export const name = `${PLUGIN_NAME}-client`
export const inject = ['slots'] as const

const SETTINGS_SECTION_ID = PLUGIN_NAME
const SLASH_PREFS_CHANGED_EVENT = 'relay-claude:slash-prefs-changed'
const FIXED_CORE_SLASH_COMMANDS = new Set(['plan', 'goal', 'compact', 'model'])
const DEFAULT_CLAUDE_EXTENDED_COMMANDS: readonly string[] = [
  'simplify',
  'code-review',
  'verify',
  'init',
]

interface ClaudeExtendedCommandFace {
  readonly label: string
  readonly description: string
  readonly icon: ComponentType<IconProps>
}

/**
 * Official DSH linear icons & concise Chinese labels for verified Claude Code extended commands.
 * All icons come directly from `@deepseek-ai/dsh-client-ui-primitives/client` for 1:1 visual parity.
 */
const CLAUDE_EXTENDED_COMMAND_FACES: Readonly<Record<string, ClaudeExtendedCommandFace>> = {
  simplify: {
    label: '简化代码',
    description: '审查改动并简化冗余逻辑',
    icon: IconEnhanceOutlineRegular,
  },
  'code-review': {
    label: '代码审查',
    description: '审查当前分支或未提交代码变更',
    icon: IconFilesDiffOutlineRegular,
  },
  verify: {
    label: '实测验证',
    description: '端到端运行并验证改动生效',
    icon: IconCheckCircleOutlineRegular,
  },
  init: {
    label: '初始化文档',
    description: '扫描代码库并生成 CLAUDE.md',
    icon: IconListPenOutlineRegular,
  },
  'security-review': {
    label: '安全审计',
    description: '审计当前分支待提交代码的安全风险',
    icon: IconShieldOutlineRegular,
  },
  'deep-research': {
    label: '深度调研',
    description: '多路检索来源并生成带引用调研报告',
    icon: IconBrowseOutlineRegular,
  },
  recap: {
    label: '进展摘要',
    description: '生成当前会话的一句话进展摘要',
    icon: IconFlatListOutlineRegular,
  },
  clear: {
    label: '清空上下文',
    description: '清空当前上下文并开始新会话',
    icon: IconNewChatOutlineRegular,
  },
  context: {
    label: '上下文占用',
    description: '展示当前上下文窗口 Token 占用明细',
    icon: IconGaugeOutlineRegular,
  },
  usage: {
    label: '用量统计',
    description: '查看当前会话 Token 消耗与限流状态',
    icon: IconDatabaseOutlineRegular,
  },
  mcp: {
    label: 'MCP 服务',
    description: '查看或管理当前会话已配置的 MCP 服务器',
    icon: IconHubOutlineRegular,
  },
  'output-style': {
    label: '输出风格',
    description: '列出或切换当前会话的输出风格',
    icon: IconPersonalizationOutlineRegular,
  },
  effort: {
    label: '推理等级',
    description: '设置当前模型的思考强度',
    icon: IconSlidersTwoOutlineRegular,
  },
  debug: {
    label: '调试诊断',
    description: '开启调试日志并协助排查运行问题',
    icon: IconInspectOutlineRegular,
  },
  batch: {
    label: '批量改造',
    description: '规划大型批量改造并在隔离 worktree 并行执行',
    icon: IconLayersOutlineRegular,
  },
  loop: {
    label: '定时循环',
    description: '按指定间隔循环执行提示词或命令',
    icon: IconClockOutlineRegular,
  },
  run: {
    label: '运行应用',
    description: '启动并驱动当前项目以验证改动效果',
    icon: IconPlayOutlineRegular,
  },
  'reload-skills': {
    label: '重载技能',
    description: '重新扫描磁盘中新增或修改的 Skills',
    icon: IconRefreshOutlineRegular,
  },
  'reload-plugins': {
    label: '重载插件',
    description: '重新激活待生效的插件变更',
    icon: IconPluginPinwheelOutlineRegular,
  },
}

interface GenericSlotsService {
  inject(slotName: string, callback: () => (() => void) | undefined): () => void
  register(
    descriptor: Record<string, unknown>,
    component: (props: Record<string, unknown>) => ReactNode,
  ): () => void
}

interface GenericCommandUiService {
  register(contribution: {
    name: string
    label: () => string
    description: () => string
    icon?: ComponentType<IconProps>
    available: (session: { sessionId: string }) => boolean
    ui: {
      kind: 'popupSelect'
      searchLabels: () => { placeholder: string; empty: string; noResults: string }
      options: (session: { sessionId: string }) => Promise<
        Array<{
          id: string
          label: string
          detail?: string
          group?: { name: string; label: string }
          active?: boolean
        }>
      >
      onSelect: (option: { id: string }, session: { sessionId: string }) => Promise<void>
    }
  }): () => void
}

interface GenericInputTriggerCandidate {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly icon?: ComponentType<IconProps>
  readonly section?: string
}

interface GenericInputTriggerService {
  registerSource(source: {
    readonly trigger: '/' | '@'
    readonly name: string
    readonly order?: number
    readonly showGroupTitle?: boolean
    warm?: () => void
    candidates: (
      session: { readonly sessionId: string },
      req: {
        readonly query: string
        readonly position: 'leading' | 'inline'
        readonly drilled: boolean
        readonly signal?: AbortSignal
      },
    ) => Promise<readonly GenericInputTriggerCandidate[]>
    onPick: (pick: {
      readonly candidate: GenericInputTriggerCandidate
    }) => { readonly text: string } | undefined
  }): () => void
}

function shouldRenderForClaudeSession(props: Record<string, unknown>): boolean {
  const session = props['session'] as
    | { agentPreset?: unknown; header?: { agentPreset?: unknown } }
    | undefined
  const preset = props['agentPreset'] ?? session?.agentPreset ?? session?.header?.agentPreset
  if (preset === undefined || preset === null || preset === '') return true
  return preset === CLAUDE_PRESET_ID
}

function extractSessionId(props: Record<string, unknown>): string | undefined {
  const direct = props['sessionId']
  if (typeof direct === 'string' && direct.length > 0) return direct
  const session = props['session'] as { id?: unknown } | undefined
  if (typeof session?.id === 'string' && session.id.length > 0) return session.id
  return undefined
}

function visualStatusMeta(status: ClaudeAgentVisualStatus): {
  readonly dot: 'idle' | 'ongoing' | 'warning' | 'error'
  readonly label: string
} {
  if (status === 'compacting') return { dot: 'ongoing', label: '正在压缩上下文' }
  if (status === 'running') return { dot: 'ongoing', label: '执行中' }
  if (status === 'waiting_input') return { dot: 'warning', label: '等待用户输入' }
  if (status === 'interrupted') return { dot: 'error', label: '已中断' }
  return { dot: 'idle', label: '待命' }
}

function resolveRealBindingModelName(
  binding: SessionClaudeBinding | null,
  serverDisplayName?: string,
): string | undefined {
  if (serverDisplayName !== undefined && serverDisplayName.trim().length > 0) {
    return serverDisplayName.trim()
  }
  if (binding === null) return undefined
  const claudeId = binding.claudeModelId ?? binding.modelId
  if (binding.providerKind === 'deepseek' || binding.providerId === 'deepseek') {
    return resolveDeepSeekTargetDisplayName(claudeId)
  }
  if (binding.actualModelId !== undefined && binding.actualModelId.trim().length > 0) {
    return resolveModelDisplayName(binding.actualModelId)
  }
  return resolveModelDisplayName(claudeId)
}

/**
 * Read-only Claude Code mode & runtime status indicator in the conversation header.
 * Strictly identifies Claude Code Agent mode and execution state — never acts as a
 * standalone plugin settings button.
 */
function SessionHeaderStatusBadge({ sessionId }: { readonly sessionId: string }): JSX.Element {
  const [binding, setBinding] = useState<SessionClaudeBinding | null>(null)
  const [visualStatus, setVisualStatus] = useState<ClaudeAgentVisualStatus>('idle')
  const [serverDisplayName, setServerDisplayName] = useState<string | undefined>(undefined)

  useEffect(() => {
    let mounted = true
    setBinding(null)
    setVisualStatus('idle')
    setServerDisplayName(undefined)
    const load = (): void => {
      void fetchSessionBindingState(sessionId)
        .then((res) => {
          if (!mounted) return
          setBinding(res.binding)
          setVisualStatus(res.visualStatus)
          setServerDisplayName(res.actualModelDisplayName)
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, 4000)
    return () => {
      mounted = false
      window.clearInterval(timer)
    }
  }, [sessionId])

  const statusInfo = visualStatusMeta(visualStatus)
  const realModelName = resolveRealBindingModelName(binding, serverDisplayName)

  return (
    <span
      title={`${DEFAULT_DISPLAY_NAME} Runtime 状态：${statusInfo.label}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '2px 8px',
        borderRadius: '999px',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '11px',
        userSelect: 'none',
        maxWidth: 'min(260px, 42vw)',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
      }}
    >
      <ClaudeIcon size={12} />
      <StateDot state={statusInfo.dot} size={7} />
      <span style={{ flex: '0 0 auto' }}>{statusInfo.label}</span>
      {realModelName ? (
        <span style={{ opacity: 0.85, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          · {realModelName}
        </span>
      ) : null}
      {binding?.enable1MContext ? <Tag tone="info">1M</Tag> : null}
    </span>
  )
}

/**
 * Compact 1-line runtime environment identifier under DSH's built-in "Environment" section.
 * Detailed persisted session snapshot, capabilities, and collapsible usage live in the
 * dedicated `Claude Code` section below so nothing is duplicated.
 */
function EnvironmentPanelRow(): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        fontSize: '12px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
        minWidth: 0,
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          minWidth: 0,
          color: 'var(--dsw-alias-label-primary)',
        }}
      >
        <ClaudeIcon size={13} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {DEFAULT_DISPLAY_NAME}
        </span>
      </span>
      <span
        style={{
          flex: '0 0 auto',
          fontSize: '11px',
          color: 'var(--dsw-alias-label-tertiary)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        Native Direct · SDK {CLAUDE_SDK_PINNED_VERSION}
      </span>
    </div>
  )
}

export function apply(ctx: Context): void {
  const getSvc = (scope: Context, key: string): unknown =>
    (scope as unknown as { get?(k: string): unknown }).get?.(key)

  const slots = getSvc(ctx, 'slots') as GenericSlotsService | undefined
  if (slots !== undefined) {
    const mountSlot = (slotName: string, registerFn: () => (() => void) | undefined): void => {
      ctx.effect(() => slots.inject(slotName, registerFn))
    }

    // 1. Primary composer model seat (replaces officially disabled `ui-model-selection`)
    mountSlot('conversation.input.model', () =>
      slots.register(
        {
          name: 'conversation.input.model',
          children: {
            'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
            'conversation.input.model.options': { kind: 'list', scope: 'session' },
            'conversation.input.model.pane': { kind: 'keyed', scope: 'session' },
          },
        },
        (props) => {
          const sessionId = extractSessionId(props)
          if (sessionId === undefined) return null
          const renderSlot =
            typeof props['renderSlot'] === 'function'
              ? (props['renderSlot'] as SlotRenderFn)
              : undefined
          return (
            <ProviderModelSelector
              sessionId={sessionId}
              {...(renderSlot !== undefined ? { renderSlot } : {})}
            />
          )
        },
      ),
    )

    // 2. Sidebar session leading icon (official Claude Spark mark)
    mountSlot('sidebar.session.row.leading', () =>
      slots.register(
        { name: 'sidebar.session.row.leading', id: `${PLUGIN_NAME}-sidebar-icon`, order: 10 },
        (props) => {
          if (!shouldRenderForClaudeSession(props)) return null
          return <ClaudeIcon size={14} />
        },
      ),
    )

    // 3. Conversation header Claude mode & runtime status badge (read-only indicator)
    mountSlot('conversation.session.header.actions', () =>
      slots.register(
        {
          name: 'conversation.session.header.actions',
          id: `${PLUGIN_NAME}-header-badge`,
          order: -11,
          label: DEFAULT_DISPLAY_NAME,
        },
        (props) => {
          if (!shouldRenderForClaudeSession(props)) return null
          const sessionId = extractSessionId(props)
          if (sessionId === undefined) return null
          return <SessionHeaderStatusBadge sessionId={sessionId} />
        },
      ),
    )

    // 4. Right-side session environment panel row (compact 1-line summary)
    mountSlot('conversation.session.panel.environment.row', () =>
      slots.register(
        {
          name: 'conversation.session.panel.environment.row',
          id: `${PLUGIN_NAME}-env-row`,
          order: 20,
        },
        (props) => {
          if (!shouldRenderForClaudeSession(props)) return null
          if (extractSessionId(props) === undefined) return null
          return <EnvironmentPanelRow />
        },
      ),
    )

    // 5. Right-side session panel section: Claude Code Session Info & Capabilities
    const capabilitiesSectionId = `${PLUGIN_NAME}-capabilities`
    mountSlot('conversation.session.panel.section', () =>
      slots.register(
        {
          name: 'conversation.session.panel.section',
          id: capabilitiesSectionId,
          order: 50,
          label: DEFAULT_DISPLAY_NAME,
        },
        (props) => {
          if (!shouldRenderForClaudeSession(props)) return null
          const sessionId = extractSessionId(props)
          if (sessionId === undefined) return null
          return <CapabilitiesPanel sessionId={sessionId} />
        },
      ),
    )

    // 5b. DSH v0.2.3-alpha.3 native section header trailing control (`section.actions`)
    mountSlot('conversation.session.panel.section.actions', () =>
      slots.register(
        {
          name: 'conversation.session.panel.section.actions',
          key: capabilitiesSectionId,
        },
        (props) => {
          if (!shouldRenderForClaudeSession(props)) return null
          return (
            <span
              style={{
                fontSize: '11px',
                color: 'var(--dsw-alias-label-tertiary)',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              SDK {CLAUDE_SDK_PINNED_VERSION}
            </span>
          )
        },
      ),
    )

    // 6. Dedicated Settings section & icon (both are list slots -> matching options.id)
    mountSlot('settings.section', () =>
      slots.register(
        {
          name: 'settings.section',
          id: SETTINGS_SECTION_ID,
          label: DEFAULT_DISPLAY_NAME,
          order: 45,
        },
        () => <SettingsPanel />,
      ),
    )

    mountSlot('settings.section.icon', () =>
      slots.register(
        {
          name: 'settings.section.icon',
          id: SETTINGS_SECTION_ID,
        },
        (props) => {
          const size = typeof props['size'] === 'number' ? props['size'] : 16
          return <ClaudeIcon size={size} />
        },
      ),
    )

    // 7. Plugin bundle config view (keyed slot -> Option B deduplicated summary & status overview)
    mountSlot('plugins.bundle.config', () =>
      slots.register(
        {
          name: 'plugins.bundle.config',
          key: PLUGIN_NAME,
        },
        (props) => {
          if (props['view'] === 'summary') {
            return <span>Claude Code 直连供应商、模型映射、MCP 桥接与运行环境插件</span>
          }
          return (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                fontSize: '13px',
                lineHeight: '20px',
                color: 'var(--dsw-alias-label-secondary)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  color: 'var(--dsw-alias-label-primary)',
                  fontWeight: 500,
                }}
              >
                <ClaudeIcon size={16} />
                <span>{DEFAULT_DISPLAY_NAME}</span>
                <Tag tone="quiet">SDK {CLAUDE_SDK_PINNED_VERSION}</Tag>
                <Tag tone="quiet">Native Direct</Tag>
              </div>
              <div>
                完整的供应商管理（DeepSeek 官方、OpenCode Go 与自定义 Provider）、API
                Key、模型映射、中文思考偏好与运行环境诊断已统一收敛至{' '}
                <strong style={{ color: 'var(--dsw-alias-label-primary)' }}>
                  设置 → Claude Code
                </strong>
                ，避免两处重复配置。
              </div>
              <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                第三方 MCP 服务器可直接在 DSH「插件 → 连接器 → 自定义 MCP 服务器」或项目{' '}
                <code>.mcp.json</code> 中配置，Claude Code 会话将自动桥接。
              </div>
            </div>
          )
        },
      ),
    )
    // 8. Native-aligned `tool.call.toolview` renderers for Claude Code PascalCase tools
    for (const toolName of CLAUDE_NATIVE_TOOLVIEW_NAMES) {
      mountSlot('tool.call.toolview', () =>
        slots.register(
          {
            name: 'tool.call.toolview',
            key: toolName,
          },
          (props) => (
            <ClaudeToolView
              {...(props as unknown as ClaudeToolViewProps)}
              toolName={typeof props['toolName'] === 'string' ? props['toolName'] : toolName}
            />
          ),
        ),
      )
    }
  }

  // 9. Register `/model` popupSelect command (pure third-party real model names in Simplified Chinese)
  const mountModelCommand = (scope: Context, commandUi: GenericCommandUiService): void => {
    const MAX_TRACKED_SESSIONS = 64
    const selectionLookupBySession = new Map<
      string,
      Map<string, { providerId: string; claudeModelId: string; actualModelId?: string }>
    >()
    const setSessionLookup = (
      sessionId: string,
      lookup: Map<string, { providerId: string; claudeModelId: string; actualModelId?: string }>,
    ): void => {
      if (selectionLookupBySession.has(sessionId)) {
        selectionLookupBySession.delete(sessionId)
      } else if (selectionLookupBySession.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = selectionLookupBySession.keys().next().value
        if (oldestKey !== undefined) {
          selectionLookupBySession.delete(oldestKey)
        }
      }
      selectionLookupBySession.set(sessionId, lookup)
    }

    const disposeCommand = commandUi.register({
      name: 'model',
      label: () => '模型',
      description: () => '选择本会话使用的模型',
      icon: IconDataOutlineRegular,
      available: () => true,
      ui: {
        kind: 'popupSelect',
        searchLabels: () => ({
          placeholder: '搜索当前供应商可用模型…',
          empty: '暂无可选模型，请先在「设置 → Claude Code」完成供应商与映射配置。',
          noResults: '未找到匹配的模型',
        }),
        options: async (session) => {
          const [providers, claudeCatalog, state] = await Promise.all([
            fetchProviders(),
            fetchClaudeModels(false),
            fetchSessionBindingState(session.sessionId).catch(() => ({
              binding: null,
              visualStatus: 'idle' as const,
            })),
          ])
          const sessionLookup = new Map<
            string,
            { providerId: string; claudeModelId: string; actualModelId?: string }
          >()
          const binding = state.binding
          const activeProvider =
            providers.find((p) => p.id === binding?.providerId) ??
            providers.find((p) => p.enabled) ??
            providers[0]
          if (activeProvider === undefined) {
            setSessionLookup(session.sessionId, sessionLookup)
            return []
          }

          const activeClaudeId = binding?.claudeModelId ?? binding?.modelId
          const rows: Array<{
            id: string
            label: string
            detail?: string
            group?: { name: string; label: string }
            active?: boolean
          }> = []

          if (activeProvider.kind === 'deepseek') {
            const seenTargets = new Set<string>()
            for (const m of claudeCatalog.models) {
              const target = resolveDeepSeekTargetModelId(m.id)
              if (seenTargets.has(target)) continue
              seenTargets.add(target)
              const rowId = `deepseek::${m.id}`
              sessionLookup.set(rowId, { providerId: activeProvider.id, claudeModelId: m.id })
              const activeTarget =
                activeClaudeId !== undefined
                  ? resolveDeepSeekTargetModelId(activeClaudeId)
                  : undefined
              rows.push({
                id: rowId,
                label: resolveDeepSeekTargetDisplayName(m.id),
                group: { name: activeProvider.id, label: activeProvider.name },
                ...(activeTarget !== undefined && activeTarget === target ? { active: true } : {}),
              })
            }
          } else {
            const mappings = binding?.manualMappings ?? activeProvider.modelMappings
            const seenActual = new Set<string>()
            for (const entry of mappings) {
              const actual = entry.providerModelId.trim()
              if (actual.length === 0 || seenActual.has(actual)) continue
              seenActual.add(actual)
              const rowId = `${activeProvider.id}::${entry.claudeModelId}`
              sessionLookup.set(rowId, {
                providerId: activeProvider.id,
                claudeModelId: entry.claudeModelId,
                actualModelId: actual,
              })
              rows.push({
                id: rowId,
                label: resolveModelDisplayName(actual, {
                  provider: activeProvider,
                  claudeModels: claudeCatalog.models,
                }),
                group: { name: activeProvider.id, label: activeProvider.name },
                ...(activeClaudeId === entry.claudeModelId ? { active: true } : {}),
              })
            }
          }
          setSessionLookup(session.sessionId, sessionLookup)
          return rows
        },
        onSelect: async (option, session) => {
          const picked = selectionLookupBySession.get(session.sessionId)?.get(option.id)
          if (picked === undefined) {
            throw new Error('所选模型已失效，请重新打开 /model 选择。')
          }
          await updateSessionBinding(session.sessionId, {
            claudeModelId: picked.claudeModelId,
            ...(picked.actualModelId !== undefined ? { actualModelId: picked.actualModelId } : {}),
          })
          void updatePreferences({
            defaultProviderId: picked.providerId,
            defaultClaudeModelId: picked.claudeModelId,
            defaultActualModelId: picked.actualModelId ?? null,
          }).catch(() => undefined)
        },
      },
    })
    scope.effect(() => () => {
      selectionLookupBySession.clear()
      disposeCommand()
    })
  }

  const immediateCommandUi = getSvc(ctx, 'commandUi') as GenericCommandUiService | undefined
  if (immediateCommandUi !== undefined && typeof immediateCommandUi.register === 'function') {
    mountModelCommand(ctx, immediateCommandUi)
  } else {
    const injectable = ctx as unknown as {
      inject?: (deps: readonly string[], cb: (child: Context) => void) => () => void
    }
    if (typeof injectable.inject === 'function') {
      injectable.inject(['commandUi'], (childCtx) => {
        const svc = getSvc(childCtx, 'commandUi') as GenericCommandUiService | undefined
        if (svc !== undefined && typeof svc.register === 'function') {
          mountModelCommand(childCtx, svc)
        }
      })
    }
  }

  // 10. Register curated Claude Code extended `/` commands via official `ctx.inputTriggers`
  // with native DSH linear icons, Chinese titles, and argument-friendly `/cmd ` pick insertion.
  const mountClaudeCommandsTrigger = (
    scope: Context,
    inputTriggers: GenericInputTriggerService,
  ): void => {
    interface CachedSlashCatalog {
      readonly enabledNames: readonly string[]
      readonly byName: ReadonlyMap<string, SdkSlashCommandInfo>
      readonly routingMode: 'claude-only' | 'dual-track'
      readonly loadedAt: number
    }
    const CACHE_TTL_MS = 15_000
    let cached: CachedSlashCatalog | null = null
    let inflight: Promise<CachedSlashCatalog> | null = null

    const loadCatalog = async (): Promise<CachedSlashCatalog> => {
      if (cached !== null && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
        return cached
      }
      if (inflight !== null) return inflight
      inflight = Promise.all([
        fetchPreferences().catch(() => null),
        fetchGlobalCapabilities(false).catch(() => null),
        fetchDiagnostics().catch(() => null),
      ])
        .then(([prefsRes, capsRes, diagRes]) => {
          const enabledNames =
            prefsRes?.preferences.enabledSlashCommands ?? DEFAULT_CLAUDE_EXTENDED_COMMANDS
          const byName = new Map<string, SdkSlashCommandInfo>()
          for (const cmd of capsRes?.slashCommands ?? []) {
            byName.set(cmd.name, cmd)
          }
          const next: CachedSlashCatalog = {
            enabledNames,
            byName,
            routingMode: diagRes?.routingMode === 'dual-track' ? 'dual-track' : 'claude-only',
            loadedAt: Date.now(),
          }
          cached = next
          return next
        })
        .finally(() => {
          inflight = null
        })
      return inflight
    }

    const invalidateCache = (): void => {
      cached = null
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(SLASH_PREFS_CHANGED_EVENT, invalidateCache)
    }

    const disposeSource = inputTriggers.registerSource({
      trigger: '/',
      name: 'claude-commands',
      order: 1.5,
      showGroupTitle: false,
      warm: () => {
        void loadCatalog().catch(() => undefined)
      },
      candidates: async (session, req) => {
        if (req.position !== 'leading') return []
        const isAborted = (): boolean => req.signal?.aborted === true
        const data = await loadCatalog()
        if (isAborted()) return []
        if (data.routingMode === 'dual-track') {
          const state = await fetchSessionBindingState(session.sessionId).catch(() => null)
          if (isAborted() || state === null || state.binding === null) return []
        }

        const q = req.query.trim().toLowerCase()
        const rows: GenericInputTriggerCandidate[] = []
        const seen = new Set<string>()

        for (const cmdName of data.enabledNames) {
          if (FIXED_CORE_SLASH_COMMANDS.has(cmdName) || seen.has(cmdName)) continue
          const discovered = data.byName.get(cmdName)
          if (discovered !== undefined && !discovered.registeredInDshSlashMenu) continue
          const face = CLAUDE_EXTENDED_COMMAND_FACES[cmdName]
          seen.add(cmdName)

          const label = face?.label ?? cmdName
          const description = face?.description ?? discovered?.descriptionZh ?? ''
          const icon = face?.icon ?? IconCodeOutlineRegular

          if (q.length > 0) {
            const matched =
              cmdName.toLowerCase().includes(q) ||
              label.toLowerCase().includes(q) ||
              description.toLowerCase().includes(q)
            if (!matched) continue
          }

          rows.push({
            name: cmdName,
            ...(label !== cmdName ? { label } : {}),
            ...(description.length > 0 ? { description } : {}),
            icon,
            ...(q.length === 0 ? { section: 'Claude 常用' } : {}),
          })
        }
        return rows
      },
      onPick: ({ candidate }) => ({ text: `/${candidate.name} ` }),
    })

    scope.effect(() => () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(SLASH_PREFS_CHANGED_EVENT, invalidateCache)
      }
      disposeSource()
    })
  }

  const immediateInputTriggers = getSvc(ctx, 'inputTriggers') as
    | GenericInputTriggerService
    | undefined
  if (
    immediateInputTriggers !== undefined &&
    typeof immediateInputTriggers.registerSource === 'function'
  ) {
    mountClaudeCommandsTrigger(ctx, immediateInputTriggers)
  } else {
    const injectable = ctx as unknown as {
      inject?: (deps: readonly string[], cb: (child: Context) => void) => () => void
    }
    if (typeof injectable.inject === 'function') {
      injectable.inject(['inputTriggers'], (childCtx) => {
        const svc = getSvc(childCtx, 'inputTriggers') as GenericInputTriggerService | undefined
        if (svc !== undefined && typeof svc.registerSource === 'function') {
          mountClaudeCommandsTrigger(childCtx, svc)
        }
      })
    }
  }
}
