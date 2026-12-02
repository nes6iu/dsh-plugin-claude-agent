/**
 * Central secret redactor ensuring API keys, bearer tokens, and registered live secrets
 * never leak into logs, error messages, DSH session events, or diagnostics.
 */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(x-api-key\s*[:=]\s*)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(authorization\s*[:=]\s*(?:Bearer\s+)?)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(ANTHROPIC_(?:API_KEY|AUTH_TOKEN)\s*=\s*)[^\s'"]+/g,
]

const REDACTED_MARKER = '[REDACTED]'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Produce a safe, non-reversible display hint for a secret (e.g. `sk-a...9f2e`).
 * Never exposes full keys; short keys return `****`.
 */
export function maskSecretHint(secret: string | undefined): string | undefined {
  if (secret === undefined) return undefined
  const trimmed = secret.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= 10) return '****'
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`
}

/**
 * Redact common credential patterns plus any explicitly supplied secret values from text.
 */
export function redactText(text: string, knownSecrets?: Iterable<string>): string {
  let result = text

  if (knownSecrets !== undefined) {
    for (const secret of knownSecrets) {
      if (secret.length >= 6) {
        result = result.replace(new RegExp(escapeRegex(secret), 'g'), REDACTED_MARKER)
      }
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (_match, prefix: string | undefined) =>
      typeof prefix === 'string' && prefix.length > 0
        ? `${prefix}${REDACTED_MARKER}`
        : REDACTED_MARKER,
    )
  }

  return result
}

/**
 * Create a sanitized Error copy with secrets stripped from message, stack, and cause chain.
 */
export function redactError(error: unknown, knownSecrets?: Iterable<string>): Error {
  if (error instanceof Error) {
    const clean = new Error(redactText(error.message, knownSecrets))
    clean.name = error.name
    if (error.stack !== undefined) {
      clean.stack = redactText(error.stack, knownSecrets)
    }
    if (error.cause !== undefined) {
      clean.cause = redactError(error.cause, knownSecrets)
    }
    return clean
  }
  return new Error(redactText(String(error), knownSecrets))
}

/**
 * Stateful redactor registry that tracks live provider secrets resolved during
 * the process lifetime so arbitrary custom key formats are guaranteed redacted.
 */
export class SecretRedactor {
  private readonly secrets = new Set<string>()

  register(secret: string | undefined): void {
    if (secret === undefined) return
    const trimmed = secret.trim()
    if (trimmed.length >= 6) {
      this.secrets.add(trimmed)
    }
  }

  unregister(secret: string | undefined): void {
    if (secret === undefined) return
    this.secrets.delete(secret.trim())
  }

  clear(): void {
    this.secrets.clear()
  }

  redact(text: string): string {
    return redactText(text, this.secrets)
  }

  redactError(error: unknown): Error {
    return redactError(error, this.secrets)
  }
}
