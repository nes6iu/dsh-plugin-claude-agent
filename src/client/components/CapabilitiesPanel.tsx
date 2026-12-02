/**
 * Native DSH Right-Side Session Information & Capabilities Panel
 * (`conversation.session.panel.section` slot).
 *
 * Strictly adheres to DSH native `ui-session-panel` visual language:
 * - Flat section headings, compact key-value rows (`tabular-nums`), `0.5px` hairline dividers,
 *   and native `DisclosureRow` accordions — zero nested per-field cards, zero decorative charts.
 * - Reads strictly from the session's persisted `SessionClaudeBinding` snapshot and real live
 *   SDK telemetry; NEVER substitutes global defaults and NEVER fabricates missing metrics.
 */
import {
  Button,
  DisclosureRow,
  Input,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import {
  resolveDeepSeekTargetDisplayName,
  resolveDeepSeekTargetModelId,
  resolveModelDisplayName,
} from '../../shared/model-display.js'
import type {
  ClaudeCapabilitiesSnapshot,
  PermissionModeId,
  SdkMcpServerInfo,
  SdkSlashCommandInfo,
} from '../../shared/types.js'
import {
  executeSessionCommand,
  fetchSessionCapabilities,
  reconnectSessionMcp,
  rewindSessionFiles,
  setSessionOutputStyle,
  stopSessionTask,
  toggleSessionMcp,
} from '../api.js'

export interface CapabilitiesPanelProps {
  readonly sessionId: string
}

const rootStyle: CSSProperties = {
  width: '100%',
  maxWidth: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  overflowX: 'hidden',
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  fontSize: '12px',
  lineHeight: '18px',
  color: 'var(--dsw-alias-label-primary)',
}

const subHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '6px',
  fontSize: '11px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-tertiary)',
  paddingTop: '2px',
}

const kvListStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
  minWidth: 0,
}

const kvRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: '8px',
  minWidth: 0,
  fontSize: '12px',
  lineHeight: '18px',
}

const kvLabelStyle: CSSProperties = {
  flex: '0 0 auto',
  color: 'var(--dsw-alias-label-tertiary)',
  whiteSpace: 'nowrap',
}

const kvValueStyle: CSSProperties = {
  minWidth: 0,
  textAlign: 'right',
  color: 'var(--dsw-alias-label-primary)',
  fontVariantNumeric: 'tabular-nums',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
}

const dividerStyle: CSSProperties = {
  borderTop: '0.5px solid var(--dsw-alias-border-l1)',
  paddingTop: '8px',
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
  minWidth: 0,
}

const subtleTextStyle: CSSProperties = {
  fontSize: '11px',
  lineHeight: '16px',
  color: 'var(--dsw-alias-label-tertiary)',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
}

const disclosureBodyStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
  padding: '6px 0 4px 10px',
  borderLeft: '1px solid var(--dsw-alias-border-l1)',
  minWidth: 0,
}

function formatPermissionMode(mode: PermissionModeId | undefined): string {
  if (mode === 'plan') return 'Plan（只读规划）'
  if (mode === 'default') return '工作区审批（default）'
  if (mode === 'acceptEdits') return '自动应用编辑（acceptEdits）'
  if (mode === 'bypassPermissions') return '完全访问（bypass）'
  if (mode === 'dontAsk') return '静默拒绝（dontAsk）'
  return '未提供'
}

function formatNumber(n: number | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '未提供'
  return n.toLocaleString('en-US')
}

function mcpDotState(
  status: SdkMcpServerInfo['status'],
): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  if (status === 'connected') return 'done'
  if (status === 'failed') return 'error'
  if (status === 'needs-auth') return 'warning'
  if (status === 'pending') return 'ongoing'
  return 'idle'
}

function KvRow({
  label,
  value,
  muted = false,
}: {
  readonly label: string
  readonly value: string
  readonly muted?: boolean
}): JSX.Element {
  return (
    <div style={kvRowStyle}>
      <span style={kvLabelStyle}>{label}</span>
      <span
        style={{
          ...kvValueStyle,
          ...(muted ? { color: 'var(--dsw-alias-label-tertiary)' } : {}),
        }}
      >
        {value}
      </span>
    </div>
  )
}

export function CapabilitiesPanel({ sessionId }: CapabilitiesPanelProps): JSX.Element {
  const loadSeqRef = useRef(0)
  const activeSessionIdRef = useRef(sessionId)
  activeSessionIdRef.current = sessionId

  const [snapshot, setSnapshot] = useState<ClaudeCapabilitiesSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [openSection, setOpenSection] = useState<string | null>(null)
  const [usageOpen, setUsageOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [argInputs, setArgInputs] = useState<Record<string, string>>({})
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [rewindMsgId, setRewindMsgId] = useState('')
  const [rewindResult, setRewindResult] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current
    const targetSessionId = sessionId
    setLoading(true)
    setError(null)
    try {
      const data = await fetchSessionCapabilities(targetSessionId)
      if (loadSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSessionId) {
        return
      }
      setSnapshot(data)
    } catch (err) {
      if (loadSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSessionId) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (loadSeqRef.current === reqSeq && activeSessionIdRef.current === targetSessionId) {
        setLoading(false)
      }
    }
  }, [sessionId])

  useEffect(() => {
    loadSeqRef.current += 1
    setSnapshot(null)
    setNotice(null)
    setError(null)
    setRewindResult(null)
    setRewindMsgId('')
    setSearch('')
    setArgInputs({})
    setBusyAction(null)
    void refresh()
  }, [sessionId, refresh])

  const handleRunCommand = async (cmd: SdkSlashCommandInfo): Promise<void> => {
    const arg = (argInputs[cmd.name] ?? '').trim()
    const fullCmd = arg.length > 0 ? `/${cmd.name} ${arg}` : `/${cmd.name}`
    setBusyAction(`cmd:${cmd.name}`)
    setError(null)
    setNotice(null)
    try {
      await executeSessionCommand(sessionId, fullCmd)
      setNotice(`已发送命令 ${fullCmd}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleMcpReconnect = async (serverName: string): Promise<void> => {
    setBusyAction(`mcp-rec:${serverName}`)
    setError(null)
    setNotice(null)
    try {
      await reconnectSessionMcp(sessionId, serverName)
      setNotice(`已重连 MCP「${serverName}」`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleMcpToggle = async (server: SdkMcpServerInfo): Promise<void> => {
    const nextEnabled = server.status === 'disabled'
    setBusyAction(`mcp-tog:${server.name}`)
    setError(null)
    setNotice(null)
    try {
      await toggleSessionMcp(sessionId, server.name, nextEnabled)
      setNotice(`已${nextEnabled ? '启用' : '停用'} MCP「${server.name}」`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleOutputStyleChange = async (style: string): Promise<void> => {
    setBusyAction(`style:${style}`)
    setError(null)
    setNotice(null)
    try {
      await setSessionOutputStyle(sessionId, style)
      setNotice(`输出风格已切换为「${style}」`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleRewind = async (dryRun: boolean, targetMsgId?: string): Promise<void> => {
    const msgId = (targetMsgId ?? rewindMsgId).trim()
    if (msgId.length === 0) {
      setError('请先选择检查点或填写用户消息 UUID。')
      return
    }
    setBusyAction(dryRun ? `rewind-dry:${msgId}` : `rewind:${msgId}`)
    setError(null)
    setRewindResult(null)
    try {
      const res = await rewindSessionFiles(sessionId, msgId, dryRun)
      if (!res.canRewind) {
        setRewindResult(`不可回退：${res.error ?? '当前检查点无可用文件变更记录'}`)
      } else {
        const files = res.filesChanged?.join(', ') || '无变更文件'
        setRewindResult(
          `${dryRun ? '预演通过' : '已回退文件'}：${files}（+${String(res.insertions ?? 0)} / -${String(res.deletions ?? 0)}）`,
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopTask = async (taskId: string): Promise<void> => {
    setBusyAction(`stop-task:${taskId}`)
    setError(null)
    setNotice(null)
    try {
      await stopSessionTask(sessionId, taskId)
      setNotice(`已发送停止指令给任务「${taskId}」`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const snap = snapshot?.sessionSnapshot
  const isDeepSeek = snap?.providerKind === 'deepseek'
  const claudeRoleId = snap !== undefined ? (snap.claudeModelId ?? snap.modelId) : undefined
  const deepSeekMainTarget =
    claudeRoleId !== undefined ? resolveDeepSeekTargetModelId(claudeRoleId) : 'deepseek-flash'
  const deepSeekMainDisplay =
    claudeRoleId !== undefined
      ? resolveDeepSeekTargetDisplayName(claudeRoleId)
      : 'DeepSeek-V4.1-Flash'
  const resolvedActualDisplay =
    snapshot?.actualModelDisplayName ??
    (snap?.actualModelId !== undefined && snap.actualModelId.trim().length > 0
      ? resolveModelDisplayName(snap.actualModelId)
      : undefined)
  const routedModelText =
    snap === undefined
      ? '未提供'
      : isDeepSeek
        ? `${deepSeekMainDisplay}（${deepSeekMainTarget} · 服务端透传）`
        : snap.actualModelId && snap.actualModelId.trim().length > 0
          ? resolvedActualDisplay !== undefined && resolvedActualDisplay !== snap.actualModelId
            ? `${resolvedActualDisplay}（${snap.actualModelId}）`
            : snap.actualModelId
          : '未映射'
  const resolvedSubagentDisplay =
    snapshot?.subagentModelDisplayName ??
    (snap?.subagentModel !== undefined && snap.subagentModel.trim().length > 0
      ? resolveModelDisplayName(snap.subagentModel)
      : undefined)
  const subagentModelText =
    snap === undefined
      ? '未提供'
      : snap.subagentModel !== undefined && snap.subagentModel.trim().length > 0
        ? resolvedSubagentDisplay !== undefined && resolvedSubagentDisplay !== snap.subagentModel
          ? `${resolvedSubagentDisplay}（${snap.subagentModel} · 独立指定）`
          : `${snap.subagentModel}（独立指定）`
        : isDeepSeek
          ? `跟随主模型（${deepSeekMainDisplay}）`
          : resolvedActualDisplay !== undefined
            ? `跟随主模型（${resolvedActualDisplay}）`
            : '跟随主模型'
  const effortText =
    snap === undefined
      ? '未提供'
      : snap.thinkingMode === 'disabled'
        ? 'none（关闭）'
        : (snap.effort ?? '默认')
  const contextStateText =
    snap === undefined
      ? '未提供'
      : snapshot?.contextUsage !== undefined
        ? `${snap.enable1MContext ? '1M' : '标准'} · ${String(Math.round(snapshot.contextUsage.percentage))}%（${formatNumber(snapshot.contextUsage.totalTokens)}/${formatNumber(snapshot.contextUsage.maxTokens)}）`
        : snap.enable1MContext
          ? '1M Context 已启用'
          : '标准上下文'
  const providerLabel =
    snap === undefined
      ? '未提供'
      : snapshot?.providerDisplayName !== undefined
        ? `${snapshot.providerDisplayName} (${snap.providerId})`
        : snap.providerId

  const queryText = search.trim().toLowerCase()
  const filteredCommands = (snapshot?.slashCommands ?? []).filter((cmd) => {
    if (queryText.length === 0) return true
    return (
      cmd.name.toLowerCase().includes(queryText) ||
      cmd.descriptionZh.toLowerCase().includes(queryText) ||
      cmd.description.toLowerCase().includes(queryText)
    )
  })

  const toggleSection = (key: string): void => {
    setOpenSection((prev) => (prev === key ? null : key))
  }

  const agentTeams = snapshot?.agentTeams
  const usage = snapshot?.usageStats

  return (
    <div style={rootStyle}>
      {/* 1. Persisted Session Snapshot (flat compact key-value rows) */}
      <div style={subHeaderStyle}>
        <span>会话配置快照</span>
        <Button
          size="sm"
          variant="ghost"
          disabled={loading}
          onClick={() => {
            void refresh()
          }}
        >
          {loading ? '刷新中…' : '刷新'}
        </Button>
      </div>

      {snap !== undefined ? (
        <div style={kvListStyle}>
          <KvRow label="连接方式" value="Native Direct" />
          <KvRow label="Provider" value={providerLabel} />
          <KvRow label="Claude 模型角色" value={claudeRoleId ?? '未提供'} />
          <KvRow
            label="实际路由模型"
            value={routedModelText}
            muted={routedModelText === '未映射'}
          />
          <KvRow label="子代理 / 团队模型" value={subagentModelText} />
          <KvRow label="思考强度" value={effortText} />
          <KvRow label="Context 状态" value={contextStateText} />
          <KvRow label="权限模式" value={formatPermissionMode(snap.permissionMode)} />
        </div>
      ) : (
        <div style={subtleTextStyle}>
          {loading ? '正在读取当前会话快照…' : '当前会话尚未生成配置快照（发送首条消息后锁定）。'}
        </div>
      )}

      {notice ? (
        <div style={{ fontSize: '11px', color: 'var(--dsw-alias-state-success-primary)' }}>
          {notice}
        </div>
      ) : null}
      {error ? (
        <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-error)' }}>{error}</div>
      ) : null}

      {/* 2. Claude Code Runtime Features (compact native rows + on-demand Disclosures) */}
      <div style={dividerStyle}>
        <div style={subHeaderStyle}>
          <span>Claude Code 功能</span>
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            SDK {snapshot?.sdkVersion ?? '未提供'}
          </span>
        </div>

        <div style={kvListStyle}>
          <KvRow
            label="CLI 版本"
            value={
              snapshot?.claudeCodeVersion !== undefined
                ? `${snapshot.claudeCodeVersion}（${snapshot.runtimeActive === true ? '运行中' : '待启动'}）`
                : '未提供'
            }
            muted={snapshot?.claudeCodeVersion === undefined}
          />
          <KvRow
            label="Subagents / 团队"
            value={
              agentTeams === undefined
                ? '未提供'
                : agentTeams.enabled
                  ? `Agent Teams（${agentTeams.teammateMode ?? 'in-process'}）`
                  : agentTeams.nativeSubagentAvailable
                    ? '原生 Subagent 可用'
                    : '不可用'
            }
          />
        </div>

        {/* Commands Disclosure */}
        <DisclosureRow
          icon={
            <StateDot
              state={(snapshot?.slashCommands.length ?? 0) > 0 ? 'done' : 'idle'}
              size={6}
            />
          }
          title="命令"
          collapsedContent={
            <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }}>
              {snapshot ? `${String(snapshot.slashCommands.length)} 条` : '未提供'}
            </span>
          }
          keepContentWhenOpen
          expandable
          expandOnRowClick
          open={openSection === 'commands'}
          onToggle={() => {
            toggleSection('commands')
          }}
        >
          <div style={disclosureBodyStyle}>
            <Input
              style={{ width: '100%', boxSizing: 'border-box', fontSize: '12px' }}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
              }}
              placeholder="搜索 / 命令…"
            />
            {filteredCommands.length === 0 ? (
              <div style={subtleTextStyle}>无匹配命令</div>
            ) : (
              filteredCommands.slice(0, 20).map((cmd) => (
                <div
                  key={cmd.name}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '3px',
                    paddingBottom: '5px',
                    borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                    <code style={{ fontSize: '11px', fontWeight: 500 }}>/{cmd.name}</code>
                    {cmd.terminalOnly ? <Tag tone="neutral">终端专用</Tag> : null}
                    <div style={{ marginLeft: 'auto' }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={cmd.terminalOnly === true || busyAction !== null}
                        onClick={() => {
                          void handleRunCommand(cmd)
                        }}
                      >
                        {busyAction === `cmd:${cmd.name}` ? '执行中…' : '运行'}
                      </Button>
                    </div>
                  </div>
                  <div style={subtleTextStyle}>{cmd.descriptionZh}</div>
                  {cmd.argumentHint && !cmd.terminalOnly ? (
                    <Input
                      style={{ width: '100%', boxSizing: 'border-box', fontSize: '12px' }}
                      value={argInputs[cmd.name] ?? ''}
                      onChange={(e) => {
                        setArgInputs((prev) => ({ ...prev, [cmd.name]: e.target.value }))
                      }}
                      placeholder={`参数：${cmd.argumentHint}`}
                    />
                  ) : null}
                </div>
              ))
            )}
            {filteredCommands.length > 20 ? (
              <div style={subtleTextStyle}>
                仅展示前 20 条（共 {filteredCommands.length} 条），请输入关键字筛选。
              </div>
            ) : null}
          </div>
        </DisclosureRow>

        {/* Subagents & Agent Teams Disclosure */}
        {(() => {
          const activeTasks = snapshot?.activeTasks ?? []
          const runningTasksCount = activeTasks.filter((t) => t.status === 'running').length
          const subagentDot: 'ongoing' | 'done' | 'idle' =
            runningTasksCount > 0
              ? 'ongoing'
              : agentTeams?.enabled || (snapshot?.subagents.length ?? 0) > 0
                ? 'done'
                : 'idle'
          return (
            <DisclosureRow
              icon={<StateDot state={subagentDot} size={6} />}
              title="Subagents"
              collapsedContent={
                <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }}>
                  {runningTasksCount > 0
                    ? `${String(runningTasksCount)} 个运行中`
                    : snapshot
                      ? `${String(snapshot.subagents.length)} 个预设`
                      : '未提供'}
                </span>
              }
              keepContentWhenOpen
              expandable
              expandOnRowClick
              open={openSection === 'subagents'}
              onToggle={() => {
                toggleSection('subagents')
              }}
            >
              <div style={disclosureBodyStyle}>
                <div style={subtleTextStyle}>
                  {agentTeams?.enabled
                    ? `已通过 DSH「智能体团队协作」映射开启 Claude Code Agent Teams（in-process）${agentTeams.teamToolsObserved.length > 0 ? `，已加载工具：${agentTeams.teamToolsObserved.join(', ')}` : ''}。`
                    : '当前为原生单层 Subagent 模式（Agent 工具默认可用）；可在输入框模型菜单中开启「智能体团队协作」以启用实验性 Agent Teams。'}
                </div>

                {activeTasks.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <span style={kvLabelStyle}>活动任务（{activeTasks.length}）</span>
                    {activeTasks.map((task) => {
                      const taskDot: 'ongoing' | 'done' | 'error' | 'idle' =
                        task.status === 'running'
                          ? 'ongoing'
                          : task.status === 'completed'
                            ? 'done'
                            : task.status === 'failed'
                              ? 'error'
                              : 'idle'
                      const statusLabel =
                        task.status === 'running'
                          ? '运行中'
                          : task.status === 'completed'
                            ? '已完成'
                            : task.status === 'failed'
                              ? '失败'
                              : '已停止'
                      return (
                        <div
                          key={task.taskId}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '3px',
                            paddingBottom: '5px',
                            borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              minWidth: 0,
                            }}
                          >
                            <StateDot state={taskDot} size={6} />
                            <span
                              style={{
                                fontWeight: 500,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {task.description}
                            </span>
                            {task.subagentType ? <Tag tone="quiet">{task.subagentType}</Tag> : null}
                            <div style={{ marginLeft: 'auto', flexShrink: 0 }}>
                              {task.status === 'running' ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busyAction !== null}
                                  onClick={() => {
                                    void handleStopTask(task.taskId)
                                  }}
                                >
                                  {busyAction === `stop-task:${task.taskId}` ? '停止中…' : '停止'}
                                </Button>
                              ) : (
                                <span
                                  style={{
                                    fontSize: '11px',
                                    color: 'var(--dsw-alias-label-tertiary)',
                                  }}
                                >
                                  {statusLabel}
                                </span>
                              )}
                            </div>
                          </div>
                          <div style={subtleTextStyle}>
                            {task.toolUses !== undefined ? `${String(task.toolUses)} 次工具` : ''}
                            {task.totalTokens !== undefined
                              ? `${task.toolUses !== undefined ? ' · ' : ''}${formatNumber(task.totalTokens)} tokens`
                              : ''}
                            {task.durationMs !== undefined
                              ? ` · ${(task.durationMs / 1000).toFixed(1)}s`
                              : ''}
                          </div>
                          {task.summary ? <div style={subtleTextStyle}>{task.summary}</div> : null}
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {(snapshot?.subagents ?? []).length === 0 ? (
                  <div style={subtleTextStyle}>当前未发现额外子代理预设。</div>
                ) : (
                  (snapshot?.subagents ?? []).map((ag) => (
                    <div
                      key={ag.name}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '2px',
                        paddingBottom: '4px',
                        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontWeight: 500 }}>{ag.name}</span>
                        {ag.model ? <Tag tone="quiet">{ag.model}</Tag> : null}
                      </div>
                      <div style={subtleTextStyle}>{ag.descriptionZh ?? ag.description}</div>
                    </div>
                  ))
                )}
              </div>
            </DisclosureRow>
          )
        })()}

        {/* MCP Servers Disclosure */}
        {(() => {
          const liveMcps = snapshot?.mcpServers ?? []
          const discoveredMcps = snapshot?.configuredMcpServers ?? []
          const liveNames = new Set(liveMcps.map((m) => m.name))
          const forwardedCount = discoveredMcps.filter((m) => m.forwarded).length
          const pendingOrSkipped = discoveredMcps.filter((m) => !liveNames.has(m.name))
          const sourceLabel = (src: 'dsh-connectors' | 'workspace-mcp-json' | 'plugin-config') =>
            src === 'dsh-connectors'
              ? 'DSH 连接器'
              : src === 'workspace-mcp-json'
                ? '.mcp.json'
                : '插件配置'
          const dotState: 'done' | 'ongoing' | 'idle' = liveMcps.some(
            (m) => m.status === 'connected',
          )
            ? 'done'
            : forwardedCount > 0
              ? 'ongoing'
              : 'idle'
          const summaryText =
            snapshot === null
              ? '未提供'
              : liveMcps.length > 0
                ? `${String(liveMcps.filter((m) => m.status === 'connected').length)}/${String(liveMcps.length)} 已连接`
                : forwardedCount > 0
                  ? `${String(forwardedCount)} 个待接入`
                  : discoveredMcps.length > 0
                    ? `${String(discoveredMcps.length)} 个未转发`
                    : '未配置'

          return (
            <DisclosureRow
              icon={<StateDot state={dotState} size={6} />}
              title="MCP"
              collapsedContent={
                <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }}>
                  {summaryText}
                </span>
              }
              keepContentWhenOpen
              expandable
              expandOnRowClick
              open={openSection === 'mcp'}
              onToggle={() => {
                toggleSection('mcp')
              }}
            >
              <div style={disclosureBodyStyle}>
                {liveMcps.length === 0 && discoveredMcps.length === 0 ? (
                  <div style={subtleTextStyle}>
                    未发现外部 MCP。可在 DSH「插件 → 连接器 → 自定义 MCP 服务器」或项目{' '}
                    <code>.mcp.json</code> 中添加。
                  </div>
                ) : null}

                {liveMcps.map((srv) => (
                  <div
                    key={`live:${srv.name}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      paddingBottom: '5px',
                      borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                      <StateDot state={mcpDotState(srv.status)} size={7} />
                      <span
                        style={{
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {srv.name}
                      </span>
                      <span
                        style={{
                          marginLeft: 'auto',
                          fontSize: '11px',
                          color: 'var(--dsw-alias-label-tertiary)',
                        }}
                      >
                        {srv.status}
                        {srv.toolCount !== undefined ? ` · ${String(srv.toolCount)} 工具` : ''}
                      </span>
                    </div>
                    {srv.error ? (
                      <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-error)' }}>
                        {srv.error}
                      </div>
                    ) : null}
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => {
                          void handleMcpReconnect(srv.name)
                        }}
                      >
                        重连
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => {
                          void handleMcpToggle(srv)
                        }}
                      >
                        {srv.status === 'disabled' ? '启用' : '停用'}
                      </Button>
                    </div>
                  </div>
                ))}

                {pendingOrSkipped.map((item) => (
                  <div
                    key={`cfg:${item.name}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '2px',
                      paddingBottom: '5px',
                      borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                      <StateDot state={item.forwarded ? 'ongoing' : 'idle'} size={6} />
                      <span
                        style={{
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.name}
                      </span>
                      <span
                        style={{
                          marginLeft: 'auto',
                          fontSize: '11px',
                          color: 'var(--dsw-alias-label-tertiary)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {sourceLabel(item.source)} · {item.forwarded ? '启动后接入' : '已跳过'}
                      </span>
                    </div>
                    {item.skippedReason ? (
                      <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                        {item.skippedReason}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </DisclosureRow>
          )
        })()}

        {/* Context, Output Style & Checkpoints Disclosure */}
        <DisclosureRow
          icon={<StateDot state={snapshot?.contextUsage ? 'done' : 'idle'} size={6} />}
          title="上下文"
          collapsedContent={
            <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' }}>
              {snapshot?.contextUsage
                ? `${String(Math.round(snapshot.contextUsage.percentage))}%`
                : '未提供'}
            </span>
          }
          keepContentWhenOpen
          expandable
          expandOnRowClick
          open={openSection === 'context'}
          onToggle={() => {
            toggleSection('context')
          }}
        >
          <div style={disclosureBodyStyle}>
            {snapshot?.contextUsage ? (
              <>
                <KvRow
                  label="总占用"
                  value={`${formatNumber(snapshot.contextUsage.totalTokens)} / ${formatNumber(snapshot.contextUsage.maxTokens)}`}
                />
                {snapshot.contextUsage.categories.map((cat) => (
                  <KvRow
                    key={cat.id ?? cat.name}
                    label={cat.name}
                    value={formatNumber(cat.tokens)}
                    muted={cat.kind === 'free'}
                  />
                ))}
              </>
            ) : (
              <div style={subtleTextStyle}>
                当前暂无实时上下文明细（发送首条消息启动 Runtime 后可点击「刷新」获取）。
              </div>
            )}

            {(snapshot?.availableOutputStyles ?? []).length > 0 ? (
              <div
                style={{ display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '4px' }}
              >
                <span style={kvLabelStyle}>输出风格（{snapshot?.outputStyle ?? 'default'}）</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  {(snapshot?.availableOutputStyles ?? []).map((st) => (
                    <Button
                      key={st}
                      size="sm"
                      variant={st === snapshot?.outputStyle ? 'outline' : 'ghost'}
                      disabled={busyAction !== null || st === snapshot?.outputStyle}
                      onClick={() => {
                        void handleOutputStyleChange(st)
                      }}
                    >
                      {st}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            <div
              style={{ display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '4px' }}
            >
              <span style={kvLabelStyle}>
                文件检查点（{snapshot?.checkpointsEnabled ? '已开启' : '未开启'}
                {(snapshot?.checkpoints?.length ?? 0) > 0
                  ? ` · ${String(snapshot?.checkpoints?.length)} 个节点`
                  : ''}
                ）
              </span>
              {(snapshot?.checkpoints ?? []).length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {(snapshot?.checkpoints ?? []).slice(0, 8).map((cp) => (
                    <div
                      key={cp.userMessageId}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '3px',
                        paddingBottom: '4px',
                        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                      }}
                    >
                      <div
                        style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}
                      >
                        <Tag tone="quiet">#{cp.turn}</Tag>
                        <span
                          style={{
                            fontSize: '12px',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={cp.preview}
                        >
                          {cp.preview}
                        </span>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busyAction !== null || snapshot?.checkpointsEnabled !== true}
                          onClick={() => {
                            void handleRewind(true, cp.userMessageId)
                          }}
                        >
                          {busyAction === `rewind-dry:${cp.userMessageId}` ? '预演中…' : '预演'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busyAction !== null || snapshot?.checkpointsEnabled !== true}
                          onClick={() => {
                            void handleRewind(false, cp.userMessageId)
                          }}
                        >
                          {busyAction === `rewind:${cp.userMessageId}` ? '回退中…' : '回退到此轮前'}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={subtleTextStyle}>
                  发送消息后将自动记录可回退检查点，或可在下方手动输入消息 UUID。
                </div>
              )}
              <Input
                style={{ width: '100%', boxSizing: 'border-box', fontSize: '12px' }}
                value={rewindMsgId}
                onChange={(e) => {
                  setRewindMsgId(e.target.value)
                }}
                placeholder="手动输入用户消息 UUID（备用）"
              />
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busyAction !== null || snapshot?.checkpointsEnabled !== true}
                  onClick={() => {
                    void handleRewind(true)
                  }}
                >
                  预演
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busyAction !== null || snapshot?.checkpointsEnabled !== true}
                  onClick={() => {
                    void handleRewind(false)
                  }}
                >
                  回退文件
                </Button>
              </div>
              {rewindResult ? <div style={subtleTextStyle}>{rewindResult}</div> : null}
            </div>
          </div>
        </DisclosureRow>
      </div>

      {/* 3. Real Token Usage Stats (Independent Collapsible Disclosure) */}
      <div style={dividerStyle}>
        <DisclosureRow
          icon={<StateDot state={usage ? 'done' : 'idle'} size={6} />}
          title="用量统计"
          collapsedContent={
            <span
              style={{
                color: 'var(--dsw-alias-label-tertiary)',
                fontSize: '12px',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {usage ? `${String(usage.turnsWithUsage)} 轮` : '暂无数据'}
            </span>
          }
          keepContentWhenOpen
          expandable
          expandOnRowClick
          open={usageOpen}
          onToggle={() => {
            setUsageOpen((prev) => !prev)
          }}
        >
          <div style={disclosureBodyStyle}>
            {usage ? (
              <div style={kvListStyle}>
                <KvRow label="统计轮次" value={`${String(usage.turnsWithUsage)} 轮`} />
                <KvRow label="输入 Token" value={formatNumber(usage.inputTokens)} />
                <KvRow label="输出 Token" value={formatNumber(usage.outputTokens)} />
                <KvRow
                  label="缓存读取"
                  value={formatNumber(usage.cacheReadInputTokens)}
                  muted={usage.cacheReadInputTokens === undefined}
                />
                <KvRow
                  label="缓存写入"
                  value={formatNumber(usage.cacheCreationInputTokens)}
                  muted={usage.cacheCreationInputTokens === undefined}
                />
              </div>
            ) : (
              <div style={subtleTextStyle}>
                当前会话尚未产生真实用量记录（所有统计均来自实际返回的 Token 数据，不编造估算）。
              </div>
            )}
          </div>
        </DisclosureRow>
      </div>
    </div>
  )
}
