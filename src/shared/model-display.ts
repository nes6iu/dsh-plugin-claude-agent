/**
 * Unified DSH-standard model display name resolver (display-only; NEVER mutates wire model IDs).
 *
 * Strictly follows a 4-tier priority order:
 * 1. User-defined manual display name (`provider.manualModels[].displayName`)
 * 2. Upstream `/v1/models` readable `name` / `display_name` (when not a raw all-lowercase slug)
 * 3. Built-in official DSH/Claude mappings:
 *    - `deepseek-flash` -> `DeepSeek-V4.1-Flash` (aligned with DSH `dsh-llm-deepseek/src/models.ts`)
 *    - `deepseek-v4-pro` -> `DeepSeek-V4-Pro` (aligned with DSH `dsh-llm-deepseek/src/models.ts`)
 *    - Official Claude catalog `displayName`
 * 4. Smart token-aware slug formatter fallback for raw lowercase IDs (e.g.
 *    `deepseek-v4.1-flash-1017` -> `DeepSeek V4.1 Flash 1017`, `glm-5.1` -> `GLM 5.1`,
 *    `kimi-k2.5` -> `Kimi K2.5`, `minimax-m2.7` -> `MiniMax M2.7`).
 *
 * Invariant: all API requests, `settings.modelOverrides`, `actualModelId`, and
 * `CLAUDE_CODE_SUBAGENT_MODEL` continue to use the exact raw wire model ID.
 */
import type { ClaudeModelInfo, ProviderConfigPublic } from './types.js'

export const DEEPSEEK_PRO_MODEL_ID = 'deepseek-v4-pro'
export const DEEPSEEK_FLASH_MODEL_ID = 'deepseek-flash'

/** Official DSH display names from `@deepseek-ai/dsh-llm-deepseek/src/models.ts`. */
export const DEEPSEEK_PRO_DISPLAY_NAME = 'DeepSeek-V4-Pro'
export const DEEPSEEK_FLASH_DISPLAY_NAME = 'DeepSeek-V4.1-Flash'

/** Built-in canonical display names for known official model IDs (lowercase-keyed). */
const KNOWN_MODEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [DEEPSEEK_FLASH_MODEL_ID]: DEEPSEEK_FLASH_DISPLAY_NAME,
  [DEEPSEEK_PRO_MODEL_ID]: DEEPSEEK_PRO_DISPLAY_NAME,
  'deepseek-chat': 'DeepSeek Chat',
  'deepseek-reasoner': 'DeepSeek Reasoner',
}

/** Brand, model family, and acronym capitalization dictionary (lowercase-keyed). */
const TOKEN_CANONICAL_MAP: Readonly<Record<string, string>> = {
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gpt: 'GPT',
  glm: 'GLM',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  qwen: 'Qwen',
  qwq: 'QwQ',
  qvq: 'QvQ',
  gemini: 'Gemini',
  gemma: 'Gemma',
  llama: 'Llama',
  mistral: 'Mistral',
  mixtral: 'Mixtral',
  codestral: 'Codestral',
  devstral: 'Devstral',
  mimo: 'MiMo',
  nemotron: 'Nemotron',
  doubao: 'Doubao',
  hunyuan: 'Hunyuan',
  ernie: 'ERNIE',
  grok: 'Grok',
  yi: 'Yi',
  step: 'Step',
  seed: 'Seed',
  baichuan: 'Baichuan',
  moonshot: 'Moonshot',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  ai: 'AI',
  vl: 'VL',
  it: 'IT',
  moe: 'MoE',
  fp8: 'FP8',
  bf16: 'BF16',
  oss: 'OSS',
  api: 'API',
  ocr: 'OCR',
  hd: 'HD',
  xl: 'XL',
  xxl: 'XXL',
}

/** Versioned family prefixes such as `qwen3`, `glm4.5`, `llama3.3`. */
const VERSIONED_PREFIX_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^deepseek(\d+(?:\.\d+)?)$/u, 'DeepSeek'],
  [/^qwen(\d+(?:\.\d+)?)$/u, 'Qwen'],
  [/^glm(\d+(?:\.\d+)?)$/u, 'GLM'],
  [/^llama(\d+(?:\.\d+)?)$/u, 'Llama'],
  [/^gpt(\d+(?:\.\d+)?)$/u, 'GPT'],
  [/^claude(\d+(?:\.\d+)?)$/u, 'Claude'],
  [/^gemini(\d+(?:\.\d+)?)$/u, 'Gemini'],
  [/^grok(\d+(?:\.\d+)?)$/u, 'Grok'],
  [/^yi(\d+(?:\.\d+)?)$/u, 'Yi'],
  [/^step(\d+(?:\.\d+)?)$/u, 'Step'],
]

/**
 * Resolve the raw wire DeepSeek target model ID routed by DeepSeek's Anthropic endpoint.
 */
export function resolveDeepSeekTargetModelId(
  claudeModelId: string,
): typeof DEEPSEEK_PRO_MODEL_ID | typeof DEEPSEEK_FLASH_MODEL_ID {
  return claudeModelId.toLowerCase().includes('opus')
    ? DEEPSEEK_PRO_MODEL_ID
    : DEEPSEEK_FLASH_MODEL_ID
}

/**
 * Resolve the official DSH display name for DeepSeek's server-routed target model.
 */
export function resolveDeepSeekTargetDisplayName(
  claudeModelId: string,
): typeof DEEPSEEK_PRO_DISPLAY_NAME | typeof DEEPSEEK_FLASH_DISPLAY_NAME {
  return claudeModelId.toLowerCase().includes('opus')
    ? DEEPSEEK_PRO_DISPLAY_NAME
    : DEEPSEEK_FLASH_DISPLAY_NAME
}

/**
 * Returns true when a candidate string looks like a raw all-lowercase machine slug
 * (no whitespace and no uppercase ASCII letters, containing at least one lowercase letter).
 */
export function isRawLowercaseSlug(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  if (/\s/u.test(trimmed)) return false
  if (/[A-Z]/u.test(trimmed)) return false
  return /[a-z]/u.test(trimmed)
}

function formatSlugToken(rawToken: string): string {
  if (rawToken.length === 0) return ''
  const lower = rawToken.toLowerCase()

  const exact = TOKEN_CANONICAL_MAP[lower]
  if (exact !== undefined) return exact

  for (const [pattern, brand] of VERSIONED_PREFIX_PATTERNS) {
    const match = pattern.exec(lower)
    if (match?.[1] !== undefined) {
      return `${brand}${match[1]}`
    }
  }

  // Single-letter version / series identifiers: v4, v4.1, k2.5, m2.7, r1
  const seriesMatch = /^([vkmr])(\d+(?:\.\d+)?)$/u.exec(lower)
  if (seriesMatch?.[1] !== undefined && seriesMatch[2] !== undefined) {
    return `${seriesMatch[1].toUpperCase()}${seriesMatch[2]}`
  }

  // Parameter / context sizes: 70b, 235b, a22b, 128k, 1m
  const activeParamMatch = /^a(\d+(?:\.\d+)?)b$/u.exec(lower)
  if (activeParamMatch?.[1] !== undefined) {
    return `A${activeParamMatch[1]}B`
  }
  const unitMatch = /^(\d+(?:\.\d+)?)([bkm])$/u.exec(lower)
  if (unitMatch?.[1] !== undefined && unitMatch[2] !== undefined) {
    return `${unitMatch[1]}${unitMatch[2].toUpperCase()}`
  }

  // Pure numeric / dotted version / date token (e.g. `5.1`, `1017`, `20250514`)
  if (/^\d+(?:\.\d+)*$/u.test(rawToken)) {
    return rawToken
  }

  // Preserve mixed-case tokens that are already formatted (e.g. `OpenAI`, `v4Pro`)
  if (/[A-Z]/u.test(rawToken)) {
    return rawToken
  }

  return rawToken.charAt(0).toUpperCase() + rawToken.slice(1)
}

function formatSlugSegment(segment: string): string {
  const lower = segment.toLowerCase()
  const known = KNOWN_MODEL_DISPLAY_NAMES[lower]
  if (known !== undefined) return known

  const rawTokens = segment.split(/[-_]+/u).filter((t) => t.length > 0)
  if (rawTokens.length === 0) return segment

  const formatted = rawTokens.map(formatSlugToken)

  // Format Claude version pairs like `claude-sonnet-5-5` -> `Claude Sonnet 5.5`
  const major = formatted[2]
  const minor = formatted[3]
  if (
    formatted.length >= 4 &&
    formatted[0] === 'Claude' &&
    (formatted[1] === 'Opus' || formatted[1] === 'Sonnet' || formatted[1] === 'Haiku') &&
    major !== undefined &&
    minor !== undefined &&
    /^\d{1,2}$/u.test(major) &&
    /^\d{1,2}$/u.test(minor)
  ) {
    return [formatted[0], formatted[1], `${major}.${minor}`, ...formatted.slice(4)].join(' ')
  }

  return formatted.join(' ')
}

/**
 * Format a raw model ID slug into a clean, DSH-style human-readable display name.
 * Preserves namespace prefixes (`org/model-id`) and trailing tags (`:free`) cleanly.
 */
export function formatModelIdForDisplay(rawModelId: string): string {
  const trimmed = rawModelId.trim()
  if (trimmed.length === 0) return ''

  const without1m = trimmed.replace(/\[1m\]$/iu, '')
  const known = KNOWN_MODEL_DISPLAY_NAMES[without1m.toLowerCase()]
  if (known !== undefined) return known

  // Keep already-human-readable strings untouched
  if (!isRawLowercaseSlug(without1m)) {
    return without1m
  }

  // Handle optional `:tag` suffix (e.g. `deepseek/deepseek-r1:free`)
  const colonIdx = without1m.indexOf(':')
  const mainPart = colonIdx > 0 ? without1m.slice(0, colonIdx) : without1m
  const tagPart = colonIdx > 0 ? without1m.slice(colonIdx + 1) : ''

  const formattedMain = mainPart
    .split('/')
    .map((seg) => (seg.length > 0 ? formatSlugSegment(seg) : seg))
    .join(' / ')

  if (tagPart.length > 0) {
    return `${formattedMain} (${formatSlugSegment(tagPart)})`
  }
  return formattedMain
}

export interface ResolveModelDisplayNameOptions {
  readonly provider?: {
    readonly kind?: ProviderConfigPublic['kind']
    readonly manualModels?: ProviderConfigPublic['manualModels']
    readonly catalogDisplayNames?: ProviderConfigPublic['catalogDisplayNames']
  }
  readonly upstreamName?: string
  readonly claudeModels?: readonly Pick<ClaudeModelInfo, 'id' | 'displayName'>[]
}

/**
 * Resolve the canonical DSH-style display name for a model ID using the 4-tier priority chain.
 * Always display-only — callers MUST continue using the original `modelId` for API/mapping state.
 */
export function resolveModelDisplayName(
  modelId: string,
  options?: ResolveModelDisplayNameOptions,
): string {
  const trimmedId = modelId.trim()
  if (trimmedId.length === 0) return ''

  // Tier 1: User-defined manual display name (highest priority, respected verbatim)
  const manualEntry = options?.provider?.manualModels?.find((m) => m.id === trimmedId)
  const manualName = manualEntry?.displayName?.trim()
  if (manualName !== undefined && manualName.length > 0) {
    return manualName
  }

  // Tier 2: Upstream `/v1/models` readable display_name / name (direct or cached on provider)
  const upstreamCandidate =
    options?.upstreamName?.trim() || options?.provider?.catalogDisplayNames?.[trimmedId]?.trim()
  if (
    upstreamCandidate !== undefined &&
    upstreamCandidate.length > 0 &&
    !isRawLowercaseSlug(upstreamCandidate)
  ) {
    return upstreamCandidate
  }

  // Tier 3: Built-in official DSH / Claude mappings
  const known = KNOWN_MODEL_DISPLAY_NAMES[trimmedId.toLowerCase()]
  if (known !== undefined) {
    return known
  }
  const claudeEntry = options?.claudeModels?.find((m) => m.id === trimmedId)
  const claudeName = claudeEntry?.displayName.trim()
  if (claudeName !== undefined && claudeName.length > 0 && !isRawLowercaseSlug(claudeName)) {
    return claudeName
  }

  // Tier 4: Smart token-aware slug formatter fallback
  return formatModelIdForDisplay(trimmedId)
}
