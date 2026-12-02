/**
 * Native-aligned DSH `tool.call.toolview` renderers for Claude Code's PascalCase tool names
 * (`Bash`, `Read`, `Edit`, `MultiEdit`, `Write`, `Glob`, `Grep`, `TodoWrite`, `WebFetch`,
 * `WebSearch`, `Agent`, `Task`).
 *
 * Uses strictly official `@deepseek-ai/dsh-client-ui-primitives/client` components and
 * `--dsw-alias-*` design tokens without mutating Claude SDK tool names or Prompt Cache.
 */
import { DisclosureRow, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useState, type CSSProperties, type JSX } from 'react'

export const CLAUDE_NATIVE_TOOLVIEW_NAMES = [
  'Bash',
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'Glob',
  'Grep',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Task',
] as const

export type ClaudeToolViewName = (typeof CLAUDE_NATIVE_TOOLVIEW_NAMES)[number]

interface RawToolContentBlock {
  readonly type?: unknown
  readonly text?: unknown
}

interface RawToolBlock {
  readonly phase?: 'preparing' | 'start' | 'result'
  readonly kind?: string
  readonly name?: string
  readonly argsRaw?: string
  readonly args?: unknown
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly content?: readonly RawToolContentBlock[]
  readonly isError?: boolean
  readonly error?: { readonly reason?: string; readonly code?: string }
  readonly time?: number
  readonly callTime?: number | null
}

export interface ClaudeToolViewProps {
  readonly callId?: string
  readonly toolName?: string
  readonly phase?: 'preparing' | 'start' | 'result'
  readonly block?: RawToolBlock
  readonly cwd?: string
  readonly home?: string
  readonly openFile?: (path: string, options?: { readonly line?: number }) => void
}

const codeBoxStyle: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  borderRadius: '6px',
  border: '0.5px solid var(--dsw-alias-border-l1)',
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: '11.5px',
  lineHeight: '17px',
  overflowX: 'auto',
  maxHeight: '260px',
  overflowY: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  boxSizing: 'border-box',
  maxWidth: '100%',
}

const bodyWrapStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
  paddingTop: '6px',
  minWidth: 0,
  maxWidth: '100%',
}

const subtitleStyle: CSSProperties = {
  color: 'var(--dsw-alias-label-tertiary)',
  fontSize: '12px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: '100%',
}

const fileLinkStyle: CSSProperties = {
  color: 'var(--dsw-alias-label-primary)',
  textDecoration: 'underline',
  textDecorationColor: 'var(--dsw-alias-border-l2)',
  cursor: 'pointer',
  background: 'transparent',
  border: 'none',
  padding: 0,
  font: 'inherit',
  fontSize: '12px',
  textAlign: 'left',
  overflowWrap: 'anywhere',
}

function parseArgsObject(block: RawToolBlock | undefined): Record<string, unknown> {
  if (block === undefined) return {}
  const rawStr =
    typeof block.argsRaw === 'string'
      ? block.argsRaw
      : typeof block.call?.argsRaw === 'string'
        ? block.call.argsRaw
        : undefined
  if (rawStr !== undefined && rawStr.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawStr)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Partial JSON while streaming; fall through to inspecting block.args
    }
  }
  const args = block.args
  if (typeof args === 'object' && args !== null) {
    const record = args as Record<string, unknown>
    if (typeof record['raw'] === 'string') {
      try {
        const parsed: unknown = JSON.parse(record['raw'])
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // Ignore partial JSON
      }
    }
    if (
      typeof record['parsed'] === 'object' &&
      record['parsed'] !== null &&
      !Array.isArray(record['parsed'])
    ) {
      return record['parsed'] as Record<string, unknown>
    }
    if (!Array.isArray(args)) {
      return record
    }
  }
  return {}
}

function readStringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = args[key]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return undefined
}

function readNumberArg(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const v = args[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return undefined
}

function extractResultText(block: RawToolBlock | undefined): string {
  if (block === undefined) return ''
  if (block.content !== undefined) {
    const lines: string[] = []
    for (const item of block.content) {
      if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
        lines.push(item.text)
      }
    }
    if (lines.length > 0) return lines.join('\n')
  }
  if (typeof block.error?.reason === 'string' && block.error.reason.length > 0) {
    return block.error.reason
  }
  return ''
}

function formatRelativePath(path: string, cwd?: string, home?: string): string {
  if (cwd !== undefined && cwd.length > 0) {
    const normalizedCwd = cwd.endsWith('/') ? cwd : `${cwd}/`
    if (path.startsWith(normalizedCwd)) {
      return path.slice(normalizedCwd.length)
    }
  }
  if (home !== undefined && home.length > 0) {
    const normalizedHome = home.endsWith('/') ? home.slice(0, -1) : home
    if (path === normalizedHome) return '~'
    if (path.startsWith(`${normalizedHome}/`)) {
      return `~${path.slice(normalizedHome.length)}`
    }
  }
  return path
}

function formatDurationMs(block: RawToolBlock | undefined): string | undefined {
  if (
    block === undefined ||
    typeof block.time !== 'number' ||
    typeof block.callTime !== 'number' ||
    block.time < block.callTime
  ) {
    return undefined
  }
  const ms = block.time - block.callTime
  if (ms < 1000) return `${String(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function truncateText(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${String(text.length)} 字符）`
}

function renderDiffLines(oldStr: string, newStr: string): JSX.Element {
  const oldLines = oldStr.length > 0 ? oldStr.split('\n').slice(0, 40) : []
  const newLines = newStr.length > 0 ? newStr.split('\n').slice(0, 40) : []
  return (
    <div style={{ ...codeBoxStyle, padding: '6px 0' }}>
      {oldLines.map((line, i) => (
        <div
          key={`del-${String(i)}`}
          style={{
            padding: '0 10px',
            background: 'rgba(239, 68, 68, 0.10)',
            color: 'var(--dsw-alias-label-error)',
          }}
        >
          - {line}
        </div>
      ))}
      {newLines.map((line, i) => (
        <div
          key={`add-${String(i)}`}
          style={{
            padding: '0 10px',
            background: 'rgba(34, 197, 94, 0.10)',
            color: 'var(--dsw-alias-state-success-primary)',
          }}
        >
          + {line}
        </div>
      ))}
    </div>
  )
}

export function ClaudeToolView(props: ClaudeToolViewProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const toolName = props.toolName ?? props.block?.name ?? props.block?.call?.name ?? 'Tool'
  const phase = props.phase ?? (props.block?.kind === 'tool-result' ? 'result' : 'start')
  const running = phase === 'preparing' || phase === 'start'
  const isError = phase === 'result' && props.block?.isError === true
  const dotState: 'ongoing' | 'error' | 'done' = running ? 'ongoing' : isError ? 'error' : 'done'

  const args = parseArgsObject(props.block)
  const resultText = phase === 'result' ? extractResultText(props.block) : ''
  const duration = phase === 'result' ? formatDurationMs(props.block) : undefined

  let title = toolName
  let summary = ''
  let body: JSX.Element | null = null

  if (toolName === 'Bash') {
    const command = readStringArg(args, 'command') ?? ''
    const desc = readStringArg(args, 'description')
    title = desc ? `终端 · ${desc}` : '运行命令'
    summary = command ? `$ ${command}` : running ? '准备命令…' : ''
    body = (
      <div style={bodyWrapStyle}>
        {command ? <pre style={codeBoxStyle}>$ {command}</pre> : null}
        {resultText ? (
          <pre
            style={{
              ...codeBoxStyle,
              ...(isError ? { color: 'var(--dsw-alias-label-error)' } : {}),
            }}
          >
            {truncateText(resultText)}
          </pre>
        ) : running ? (
          <span style={subtitleStyle}>命令执行中…</span>
        ) : (
          <span style={subtitleStyle}>（无标准输出）</span>
        )}
      </div>
    )
  } else if (toolName === 'Read') {
    const filePath = readStringArg(args, 'file_path', 'path')
    const offset = readNumberArg(args, 'offset')
    const limit = readNumberArg(args, 'limit')
    const displayPath = filePath ? formatRelativePath(filePath, props.cwd, props.home) : ''
    title = '读取文件'
    summary = displayPath
      ? `${displayPath}${offset !== undefined ? `:${String(offset)}` : ''}${limit !== undefined ? ` (+${String(limit)} 行)` : ''}`
      : '读取中…'
    body = (
      <div style={bodyWrapStyle}>
        {filePath ? (
          <button
            type="button"
            style={fileLinkStyle}
            onClick={(e) => {
              e.stopPropagation()
              props.openFile?.(filePath, offset !== undefined ? { line: offset } : undefined)
            }}
          >
            {displayPath}
          </button>
        ) : null}
        {resultText ? <pre style={codeBoxStyle}>{truncateText(resultText)}</pre> : null}
      </div>
    )
  } else if (toolName === 'Edit' || toolName === 'MultiEdit') {
    const filePath = readStringArg(args, 'file_path', 'path')
    const displayPath = filePath ? formatRelativePath(filePath, props.cwd, props.home) : ''
    const oldStr = typeof args['old_string'] === 'string' ? args['old_string'] : ''
    const newStr = typeof args['new_string'] === 'string' ? args['new_string'] : ''
    const edits = Array.isArray(args['edits']) ? (args['edits'] as Record<string, unknown>[]) : []
    title = toolName === 'MultiEdit' ? '批量编辑文件' : '编辑文件'
    summary = displayPath || '修改文件中…'
    body = (
      <div style={bodyWrapStyle}>
        {filePath ? (
          <button
            type="button"
            style={fileLinkStyle}
            onClick={(e) => {
              e.stopPropagation()
              props.openFile?.(filePath)
            }}
          >
            {displayPath}
          </button>
        ) : null}
        {oldStr.length > 0 || newStr.length > 0
          ? renderDiffLines(oldStr, newStr)
          : edits
              .slice(0, 6)
              .map((ed, idx) => (
                <div key={String(idx)}>
                  {renderDiffLines(
                    typeof ed['old_string'] === 'string' ? ed['old_string'] : '',
                    typeof ed['new_string'] === 'string' ? ed['new_string'] : '',
                  )}
                </div>
              ))}
        {resultText && isError ? (
          <pre style={{ ...codeBoxStyle, color: 'var(--dsw-alias-label-error)' }}>
            {truncateText(resultText, 1200)}
          </pre>
        ) : null}
      </div>
    )
  } else if (toolName === 'Write') {
    const filePath = readStringArg(args, 'file_path', 'path')
    const content = typeof args['content'] === 'string' ? args['content'] : ''
    const lineCount = content.length > 0 ? content.split('\n').length : 0
    const displayPath = filePath ? formatRelativePath(filePath, props.cwd, props.home) : ''
    title = '写入文件'
    summary = displayPath
      ? `${displayPath}${lineCount > 0 ? ` · ${String(lineCount)} 行` : ''}`
      : '写入中…'
    body = (
      <div style={bodyWrapStyle}>
        {filePath ? (
          <button
            type="button"
            style={fileLinkStyle}
            onClick={(e) => {
              e.stopPropagation()
              props.openFile?.(filePath)
            }}
          >
            {displayPath}
          </button>
        ) : null}
        {content ? <pre style={codeBoxStyle}>{truncateText(content)}</pre> : null}
        {resultText && isError ? (
          <pre style={{ ...codeBoxStyle, color: 'var(--dsw-alias-label-error)' }}>
            {truncateText(resultText, 1200)}
          </pre>
        ) : null}
      </div>
    )
  } else if (toolName === 'Glob' || toolName === 'Grep') {
    const pattern = readStringArg(args, 'pattern') ?? ''
    const targetPath = readStringArg(args, 'path')
    const displayTarget = targetPath ? formatRelativePath(targetPath, props.cwd, props.home) : ''
    title = toolName === 'Glob' ? '文件匹配' : '代码搜索'
    summary = `${pattern}${displayTarget ? ` · ${displayTarget}` : ''}`
    body = (
      <div style={bodyWrapStyle}>
        {resultText ? (
          <pre style={codeBoxStyle}>{truncateText(resultText)}</pre>
        ) : running ? (
          <span style={subtitleStyle}>搜索中…</span>
        ) : (
          <span style={subtitleStyle}>无匹配结果</span>
        )}
      </div>
    )
  } else if (toolName === 'TodoWrite') {
    const rawTodos = Array.isArray(args['todos'])
      ? (args['todos'] as Record<string, unknown>[])
      : []
    const doneCount = rawTodos.filter((t) => t['status'] === 'completed').length
    title = '任务清单'
    summary =
      rawTodos.length > 0 ? `${String(doneCount)}/${String(rawTodos.length)} 已完成` : '更新进度'
    body = (
      <div style={bodyWrapStyle}>
        {rawTodos.map((item, idx) => {
          const text = typeof item['content'] === 'string' ? item['content'] : ''
          const status = item['status']
          const dot: 'done' | 'ongoing' | 'idle' =
            status === 'completed' ? 'done' : status === 'in_progress' ? 'ongoing' : 'idle'
          return (
            <div
              key={`${String(idx)}-${text.slice(0, 16)}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                color:
                  status === 'completed'
                    ? 'var(--dsw-alias-label-tertiary)'
                    : 'var(--dsw-alias-label-primary)',
                textDecoration: status === 'completed' ? 'line-through' : 'none',
              }}
            >
              <StateDot state={dot} size={6} />
              <span style={{ overflowWrap: 'anywhere' }}>{text}</span>
            </div>
          )
        })}
      </div>
    )
  } else if (toolName === 'WebFetch' || toolName === 'WebSearch') {
    const target = readStringArg(args, 'url', 'query') ?? ''
    title = toolName === 'WebFetch' ? '抓取网页' : '网页搜索'
    summary = target
    body = (
      <div style={bodyWrapStyle}>
        {target ? <div style={{ fontSize: '12px', overflowWrap: 'anywhere' }}>{target}</div> : null}
        {resultText ? <pre style={codeBoxStyle}>{truncateText(resultText)}</pre> : null}
      </div>
    )
  } else if (toolName === 'Agent' || toolName === 'Task') {
    const desc = readStringArg(args, 'description') ?? ''
    const subType = readStringArg(args, 'subagent_type')
    title = subType ? `子代理 · ${subType}` : '子代理任务'
    summary = desc || '执行子任务…'
    body = (
      <div style={bodyWrapStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          {subType ? <Tag tone="quiet">{subType}</Tag> : null}
          {desc ? <span style={{ fontSize: '12px' }}>{desc}</span> : null}
        </div>
        {resultText ? (
          <pre style={codeBoxStyle}>{truncateText(resultText)}</pre>
        ) : running ? (
          <span style={subtitleStyle}>子代理执行中…</span>
        ) : null}
      </div>
    )
  }

  return (
    <DisclosureRow
      icon={<StateDot state={dotState} size={6} />}
      title={title}
      running={running}
      collapsedContent={
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            minWidth: 0,
            maxWidth: '100%',
          }}
        >
          {summary ? <span style={subtitleStyle}>{summary}</span> : null}
          {duration ? (
            <span
              style={{
                flex: '0 0 auto',
                fontSize: '11px',
                color: 'var(--dsw-alias-label-tertiary)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {duration}
            </span>
          ) : null}
        </span>
      }
      keepContentWhenOpen
      expandable
      expandOnRowClick
      open={open}
      onToggle={() => {
        setOpen((prev) => !prev)
      }}
    >
      {body}
    </DisclosureRow>
  )
}
