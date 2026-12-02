/**
 * Dynamic Claude Code Slash Command & Skill catalog with Simplified Chinese localization.
 *
 * Guarantees:
 * - Zero filtering: every single Slash Command returned by the live Claude Agent SDK
 *   `initializationResult().commands` is preserved verbatim (original name, aliases, argumentHint).
 * - Never translates command names, parameter syntax, model IDs, or technical identifiers.
 * - Translates English descriptions into natural, concise Simplified Chinese while preserving
 *   any description that is already Chinese or falling back cleanly to the original description
 *   for newly added/third-party commands without guessing their semantics.
 */
import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk'
import type { SdkSlashCommandInfo } from '../shared/types.js'

/** DSH `ctx.commands` strict syntax check (`packages/interaction/commands/src/index.ts`). */
export const DSH_COMMAND_NAME_REGEX = /^[a-z][a-z0-9_-]*$/u

/**
 * Core commands that map 1:1 to DSH's built-in official faces (icons + Chinese titles + aliases)
 * and are always available in every Claude session without requiring Settings toggles.
 */
export const FIXED_DSH_CORE_COMMANDS: readonly string[] = ['plan', 'goal', 'compact', 'model']

/**
 * Curated default set of verified Claude Code extended commands shown in the DSH `/` menu
 * under the `Claude 常用` section with official DSH linear icons.
 * Users can toggle additional verified SDK commands on or off in Settings -> Claude Code.
 */
export const DEFAULT_ENABLED_SLASH_COMMANDS: readonly string[] = [
  'simplify',
  'code-review',
  'verify',
  'init',
]

/**
 * SDK-advertised commands that are removed, terminal-only, Anthropic-first-party-only, or
 * internal server-launch hooks and therefore do not work meaningfully in DSH Web sessions.
 */
const UNSUPPORTED_IN_DSH_WEB_COMMANDS = new Set<string>([
  'agents',
  'color',
  'focus',
  'heapdump',
  'fast',
  'import',
  'advisor',
  'design',
  'design-sync',
  'design-consent',
  'design-revoke',
  'workflow-launch-exec',
])

const CJK_REGEX = /[\u4e00-\u9fff]/u

/**
 * Verified Simplified Chinese descriptions for built-in Claude Code v2.1.332 slash commands & skills.
 * Technical identifiers, flags, model IDs, and paths are kept verbatim in English.
 */
const BUILTIN_COMMAND_DESC_ZH: Readonly<Record<string, string>> = {
  plan: '进入或退出计划模式',
  goal: '设置或查看长期任务目标',
  compact: '压缩以上对话内容',
  model: '选择本会话使用的模型',
  'deep-research': '多路检索来源、交叉核验并生成带引用调研报告',
  dataviz: '构建图表、仪表盘或交互式可视化组件',
  'update-config': '通过 settings.json 配置 Claude Code 行为与规则',
  verify: '端到端运行并验证代码改动真正生效',
  debug: '开启当前会话调试日志并协助排查运行问题',
  'code-review': '审查当前分支或未提交代码变更的缺陷与规范',
  simplify: '审查改动代码以简化冗余并清理结构',
  batch: '规划大型批量改造并在隔离 worktree 中并行执行',
  'fewer-permission-prompts': '分析常见只读调用并向项目 .claude/settings.json 添加白名单',
  doctor: '检查 Claude Code 运行与配置健康度',
  loop: '按指定间隔循环执行提示词或命令（如 /loop 5m /foo）',
  'claude-api': '加载 Claude API / Anthropic SDK 权威参考文档',
  'workflow-authoring': '编写与调试 Claude Code Workflow 脚本的参考指南',
  run: '启动并驱动当前项目应用以实际验证改动效果',
  'run-skill-generator': '为当前项目生成或完善 run-<unit> 技能',
  'plugin-authoring': '创建或调试 Claude Code Mod / 插件',
  agents: '（已移除）请直接让 Claude 管理子代理或编辑 .claude/agents/',
  'auto-mode-setup': '引导配置 Auto Mode 环境规则与安全边界策略',
  autocompact: '查看或设置触发自动上下文压缩的 Token 阈值',
  clear: '清空当前上下文并开始新会话（旧会话保留在历史中）',
  color: '设置当前会话提示栏配色（仅本地终端生效）',
  config: '按 key=value 查看或修改当前会话配置项',
  'output-style': '列出可用的输出风格或切换当前输出风格',
  context: '展示当前上下文窗口 Token 占用明细',
  effort: '设置当前模型的思考强度（low | medium | high | xhigh | max）',
  fast: '切换 Fast Mode 开关（仅官方 Anthropic 支持）',
  focus: '切换简洁聚焦视图（仅本地终端生效）',
  heapdump: '导出当前运行时堆内存快照（仅本地终端诊断）',
  init: '扫描当前代码库并初始化项目根目录的 CLAUDE.md',
  mcp: '查看或管理当前会话已配置的 MCP 服务器',
  '__remote-workflow': '执行服务端下发的远端 Workflow 脚本（内部专用）',
  'workflow-launch-exec': '执行服务端发起的 Workflow 交接任务（内部专用）',
  'reload-plugins': '重新加载并激活当前会话中待生效的插件变更',
  'reload-skills': '重新扫描磁盘中新增或修改的 Skills 并在当前会话生效',
  rename: '重命名当前会话标题',
  'security-review': '对当前分支的待提交代码变更执行安全审计',
  usage: '查看当前会话的 Token 消耗与限流窗口状态',
  insights: '生成分析历史 Claude Code 会话使用模式的报告',
  recap: '立即生成当前会话的一句话进展摘要',
  'skill-doctor': '检查已加载但未使用的 Skills 及其上下文占用',
  'list-agents': '列出当前可通信的子代理、协作者与其他 Claude 会话',
  'team-onboarding': '团队协作与项目上手引导配置',
}

/**
 * Translate an SDK command description to Simplified Chinese while preserving
 * existing Chinese text and keeping unknown command descriptions intact (never guessing).
 */
export function localizeCommandDescription(name: string, rawDescription: string): string {
  const trimmed = rawDescription.trim()
  if (trimmed.length > 0 && CJK_REGEX.test(trimmed)) {
    return trimmed
  }
  const known = BUILTIN_COMMAND_DESC_ZH[name]
  if (known !== undefined) {
    return known
  }
  if (trimmed.length > 0) {
    return trimmed
  }
  return `执行 Claude Code 命令 /${name}`
}

/**
 * Normalize all Slash Commands returned by Claude Agent SDK `initializationResult().commands`
 * without dropping or filtering any item.
 */
export function normalizeSdkSlashCommands(
  rawCommands: readonly SlashCommand[],
  terminalCommandNames?: readonly string[],
): SdkSlashCommandInfo[] {
  const terminalSet = new Set(terminalCommandNames ?? [])
  const seen = new Set<string>()
  const result: SdkSlashCommandInfo[] = []

  for (const cmd of rawCommands) {
    const cmdName = cmd.name.trim()
    if (cmdName.length === 0 || seen.has(cmdName)) continue
    seen.add(cmdName)

    const rawDesc = typeof cmd.description === 'string' ? cmd.description.trim() : ''
    const argHint = typeof cmd.argumentHint === 'string' ? cmd.argumentHint.trim() : ''
    const isTerminalOnly = terminalSet.has(cmdName)
    const isRemoved = rawDesc.startsWith('(removed)')
    const eligibleForSlashMenu =
      DSH_COMMAND_NAME_REGEX.test(cmdName) &&
      !isTerminalOnly &&
      !isRemoved &&
      !UNSUPPORTED_IN_DSH_WEB_COMMANDS.has(cmdName)

    result.push({
      name: cmdName,
      description: rawDesc,
      descriptionZh: localizeCommandDescription(cmdName, rawDesc),
      argumentHint: argHint,
      ...(Array.isArray(cmd.aliases) && cmd.aliases.length > 0
        ? { aliases: [...cmd.aliases] }
        : {}),
      ...(cmd.builtin !== undefined ? { builtin: cmd.builtin } : {}),
      ...(isTerminalOnly ? { terminalOnly: true } : {}),
      registeredInDshSlashMenu: eligibleForSlashMenu,
    })
  }

  return result
}

/**
 * Build a concise, localized single-line description for DSH's `/` autocomplete menu,
 * preserving parameter syntax (`argumentHint`) and terminal-only markers.
 */
export function formatDshCommandDescription(cmd: SdkSlashCommandInfo): string {
  const parts: string[] = [cmd.descriptionZh]
  if (cmd.argumentHint.length > 0) {
    parts.push(`参数: ${cmd.argumentHint}`)
  }
  if (cmd.terminalOnly === true) {
    parts.push('（终端特性受限）')
  }
  return parts.join(' ')
}
