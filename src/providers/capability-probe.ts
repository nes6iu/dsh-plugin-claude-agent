/**
 * L0–L3 Provider & Model Capability Probe and Structured Error Classifier.
 *
 * Levels:
 * - L0: URL/SSRF validation & credential presence
 * - L1: Minimal non-streaming POST /v1/messages authentication & model availability check
 * - L2: Streaming SSE check (`stream: true`)
 * - L3: Tool calling schema check (single read-only test tool definition)
 *
 * All diagnostic outputs pass through SecretRedactor before leaving this module.
 */
import { randomUUID } from 'node:crypto'
import type { CredentialManager } from '../credentials/credential-manager.js'
import { isOpenCodeEndpoint } from '../security/env-builder.js'
import type { SecretRedactor } from '../security/redactor.js'
import {
  SsrfValidationError,
  safeFetch,
  validateProviderBaseUrl,
  type SsrfValidationOptions,
} from '../security/ssrf-validator.js'
import type { StoredProviderRecord } from '../storage/domains.js'

export type ProviderErrorCategory =
  | 'ssrf_blocked'
  | 'missing_credential'
  | 'auth_failed'
  | 'model_not_found'
  | 'rate_limited'
  | 'unsupported_feature'
  | 'network_error'
  | 'upstream_error'

export interface ProbeStepResult {
  readonly level: 'L0' | 'L1' | 'L2' | 'L3'
  readonly ok: boolean
  readonly latencyMs: number
  readonly httpStatus?: number
  readonly category?: ProviderErrorCategory
  readonly message: string
}

export interface ProviderProbeReport {
  readonly providerId: string
  readonly modelId: string
  readonly overallOk: boolean
  readonly highestPassedLevel: 'none' | 'L0' | 'L1' | 'L2' | 'L3'
  readonly steps: readonly ProbeStepResult[]
  readonly probedAt: string
}

export function classifyHttpError(
  status: number,
  bodySnippet: string,
): { readonly category: ProviderErrorCategory; readonly message: string } {
  const lower = bodySnippet.toLowerCase()
  if (status === 401 || status === 403) {
    return { category: 'auth_failed', message: `Authentication failed (HTTP ${String(status)}).` }
  }
  if (status === 404 || lower.includes('model_not_found') || lower.includes('does not exist')) {
    return {
      category: 'model_not_found',
      message: `Model or endpoint not found (HTTP ${String(status)}).`,
    }
  }
  if (status === 429) {
    return { category: 'rate_limited', message: 'Upstream rate limit exceeded (HTTP 429).' }
  }
  if (status === 400 || status === 422) {
    return {
      category: 'unsupported_feature',
      message: `Upstream rejected request parameters (HTTP ${String(status)}): ${bodySnippet.slice(0, 180)}`,
    }
  }
  return {
    category: 'upstream_error',
    message: `Upstream returned HTTP ${String(status)}: ${bodySnippet.slice(0, 180)}`,
  }
}

export interface ProbeOptions {
  readonly credentials: CredentialManager
  readonly redactor: SecretRedactor
  readonly ssrfOptions?: SsrfValidationOptions
  readonly maxLevel?: 'L0' | 'L1' | 'L2' | 'L3'
  readonly fetchImpl?: typeof safeFetch
}

const LEVEL_ORDER: readonly ('L0' | 'L1' | 'L2' | 'L3')[] = ['L0', 'L1', 'L2', 'L3']

function buildAuthHeaders(
  provider: StoredProviderRecord,
  secret: string,
  normalizedBaseUrl: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (provider.authHeaderMode === 'auth-token') {
    headers['authorization'] = `Bearer ${secret}`
  } else {
    headers['x-api-key'] = secret
  }

  let hasExplicitOpenCodeSession = false
  if (provider.extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(provider.extraHeaders)) {
      const lower = k.toLowerCase()
      if (lower !== 'authorization' && lower !== 'x-api-key' && lower !== 'content-type') {
        headers[k] = v
        if (lower === 'x-opencode-session' && v.trim().length > 0) {
          hasExplicitOpenCodeSession = true
        }
      }
    }
  }

  // OpenCode Go / opencode.ai inference endpoints require a stable session ID across L1/L2/L3 probes.
  // Ordinary Anthropic-compatible providers MUST NOT receive OpenCode-specific headers.
  if (
    !hasExplicitOpenCodeSession &&
    (provider.kind === 'opencode-go' || isOpenCodeEndpoint(normalizedBaseUrl))
  ) {
    headers['x-opencode-session'] = `probe-${randomUUID()}`
  }

  return headers
}

/**
 * Execute staged L0–L3 capability probes against an Anthropic-compatible Provider.
 */
export async function probeProviderCapabilities(
  provider: StoredProviderRecord,
  modelId: string,
  options: ProbeOptions,
): Promise<ProviderProbeReport> {
  const maxLevel = options.maxLevel ?? 'L3'
  const maxIdx = LEVEL_ORDER.indexOf(maxLevel)
  const fetchFn = options.fetchImpl ?? safeFetch
  const ssrfOpts = options.ssrfOptions ?? {}
  const steps: ProbeStepResult[] = []
  let highestPassedLevel: ProviderProbeReport['highestPassedLevel'] = 'none'

  // L0: Protocol compatibility + URL/SSRF validation + credential check
  const l0Start = Date.now()
  if (provider.apiProtocol !== undefined && provider.apiProtocol !== 'anthropic-messages') {
    steps.push({
      level: 'L0',
      ok: false,
      latencyMs: Date.now() - l0Start,
      category: 'unsupported_feature',
      message: `当前供应商协议为 "${provider.apiProtocol}"，Claude Agent SDK 仅原生支持 Anthropic Messages API（anthropic-messages）；非 Anthropic 协议需要独立适配器，暂不直接探测或假装兼容。`,
    })
    return {
      providerId: provider.id,
      modelId,
      overallOk: false,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  let normalizedUrl: string
  try {
    normalizedUrl = await validateProviderBaseUrl(provider.baseUrl, ssrfOpts)
  } catch (error) {
    const category: ProviderErrorCategory =
      error instanceof SsrfValidationError ? 'ssrf_blocked' : 'network_error'
    steps.push({
      level: 'L0',
      ok: false,
      latencyMs: Date.now() - l0Start,
      category,
      message: options.redactor.redact(error instanceof Error ? error.message : String(error)),
    })
    return {
      providerId: provider.id,
      modelId,
      overallOk: false,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  const secret = await options.credentials.resolveProviderSecret(provider.id)
  if (secret === undefined) {
    steps.push({
      level: 'L0',
      ok: false,
      latencyMs: Date.now() - l0Start,
      category: 'missing_credential',
      message: `No API key configured for provider "${provider.id}".`,
    })
    return {
      providerId: provider.id,
      modelId,
      overallOk: false,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  steps.push({
    level: 'L0',
    ok: true,
    latencyMs: Date.now() - l0Start,
    message: 'Base URL SSRF validation and server-side credential resolution passed.',
  })
  highestPassedLevel = 'L0'

  if (maxIdx < 1) {
    return {
      providerId: provider.id,
      modelId,
      overallOk: true,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  const messagesUrl = `${normalizedUrl}/v1/messages`
  const headers = buildAuthHeaders(provider, secret, normalizedUrl)

  // L1: Basic non-streaming Messages API probe
  const l1Result = await runSingleMessageProbe(
    'L1',
    messagesUrl,
    headers,
    {
      model: modelId,
      max_tokens: 16,
      stream: false,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    },
    fetchFn,
    ssrfOpts,
    options.redactor,
    false,
  )
  steps.push(l1Result)
  if (!l1Result.ok) {
    return {
      providerId: provider.id,
      modelId,
      overallOk: false,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }
  highestPassedLevel = 'L1'

  if (maxIdx < 2) {
    return {
      providerId: provider.id,
      modelId,
      overallOk: true,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  // L2: Streaming SSE probe
  const l2Result = await runSingleMessageProbe(
    'L2',
    messagesUrl,
    headers,
    {
      model: modelId,
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    },
    fetchFn,
    ssrfOpts,
    options.redactor,
    true,
  )
  steps.push(l2Result)
  if (!l2Result.ok) {
    return {
      providerId: provider.id,
      modelId,
      overallOk: false,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }
  highestPassedLevel = 'L2'

  if (maxIdx < 3) {
    return {
      providerId: provider.id,
      modelId,
      overallOk: true,
      highestPassedLevel,
      steps,
      probedAt: new Date().toISOString(),
    }
  }

  // L3: Tool Calling capability probe
  const l3Result = await runSingleMessageProbe(
    'L3',
    messagesUrl,
    headers,
    {
      model: modelId,
      max_tokens: 64,
      stream: false,
      tools: [
        {
          name: 'probe_ping',
          description: 'Read-only health probe tool.',
          input_schema: {
            type: 'object',
            properties: {
              value: { type: 'string' },
            },
            required: ['value'],
          },
        },
      ],
      messages: [{ role: 'user', content: 'Respond briefly with OK.' }],
    },
    fetchFn,
    ssrfOpts,
    options.redactor,
    false,
  )
  steps.push(l3Result)
  if (l3Result.ok) {
    highestPassedLevel = 'L3'
  }

  return {
    providerId: provider.id,
    modelId,
    overallOk: l3Result.ok,
    highestPassedLevel,
    steps,
    probedAt: new Date().toISOString(),
  }
}

async function runSingleMessageProbe(
  level: 'L1' | 'L2' | 'L3',
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  fetchFn: typeof safeFetch,
  ssrfOpts: SsrfValidationOptions,
  redactor: SecretRedactor,
  expectSse: boolean,
): Promise<ProbeStepResult> {
  const start = Date.now()
  try {
    const response = await fetchFn(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      { ...ssrfOpts, timeoutMs: 20_000 },
    )
    const latencyMs = Date.now() - start
    const text = await response.text()
    const safeText = redactor.redact(text)

    if (!response.ok) {
      const classified = classifyHttpError(response.status, safeText)
      return {
        level,
        ok: false,
        latencyMs,
        httpStatus: response.status,
        category: classified.category,
        message: classified.message,
      }
    }

    if (expectSse) {
      const contentType = response.headers.get('content-type') ?? ''
      const looksLikeSse =
        contentType.includes('text/event-stream') ||
        safeText.includes('event:') ||
        safeText.includes('data:')
      if (!looksLikeSse) {
        return {
          level,
          ok: false,
          latencyMs,
          httpStatus: response.status,
          category: 'unsupported_feature',
          message: `Expected SSE stream response but received content-type "${contentType}".`,
        }
      }
    }

    return {
      level,
      ok: true,
      latencyMs,
      httpStatus: response.status,
      message: `${level} probe succeeded.`,
    }
  } catch (error) {
    return {
      level,
      ok: false,
      latencyMs: Date.now() - start,
      category: error instanceof SsrfValidationError ? 'ssrf_blocked' : 'network_error',
      message: redactor.redact(error instanceof Error ? error.message : String(error)),
    }
  }
}
