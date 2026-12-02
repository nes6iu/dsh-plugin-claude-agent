/**
 * Server-side Credential Manager for Claude Agent providers.
 *
 * Security invariants:
 * - Uses DSH official `ctx.credentials` (stable `resolve`/`describe`/`set`/`unset` API)
 *   when mounted.
 * - Falls back to a dedicated `0600` file under `<dataDir>/secrets/credentials.json`
 *   in headless/standalone mode, strictly separated from backups and ordinary state.
 * - Never returns raw API keys to browser-facing DTOs; only masked summaries leave
 *   public methods.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { DshCompatibilityAdapter } from '../compat/dsh-adapter.js'
import { maskSecretHint, type SecretRedactor } from '../security/redactor.js'

export interface CredentialSummary {
  readonly configured: boolean
  readonly hint?: string
  readonly source?: string
  readonly writable: boolean
}

/**
 * Deterministically map a providerId to a POSIX-safe DSH CredentialRef name.
 */
export function providerCredentialRef(providerId: string): CredentialRef {
  const normalized = providerId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (normalized.length === 0) {
    throw new TypeError(`Cannot derive credential ref from empty providerId "${providerId}".`)
  }
  return credentialRef(`RELAY_CLAUDE_PROVIDER_${normalized}_KEY`)
}

export interface CredentialManagerOptions {
  readonly adapter?: DshCompatibilityAdapter
  readonly fallbackSecretsFile?: string
  readonly redactor?: SecretRedactor
}

export class CredentialManager {
  private readonly adapter: DshCompatibilityAdapter | undefined
  private readonly fallbackSecretsFile: string | undefined
  private readonly redactor: SecretRedactor | undefined

  constructor(options: CredentialManagerOptions = {}) {
    this.adapter = options.adapter
    this.fallbackSecretsFile = options.fallbackSecretsFile
    this.redactor = options.redactor
  }

  /**
   * Store a provider API key securely on the host. Rejects empty strings.
   */
  async setProviderSecret(providerId: string, rawKey: string): Promise<void> {
    const trimmed = rawKey.trim()
    if (trimmed.length === 0) {
      throw new Error('API key cannot be empty; use deleteProviderSecret() to remove it.')
    }

    const ref = providerCredentialRef(providerId)
    const dshCreds = this.adapter?.getCredentials()
    if (dshCreds !== undefined) {
      await dshCreds.set(ref, trimmed)
    } else if (this.fallbackSecretsFile !== undefined) {
      const store = this.readFallbackStore()
      store[ref] = trimmed
      this.writeFallbackStore(store)
    } else {
      throw new Error(
        'No credential backend is configured (neither ctx.credentials nor fallbackSecretsFile).',
      )
    }

    this.redactor?.register(trimmed)
  }

  /**
   * Remove a stored provider API key.
   */
  async deleteProviderSecret(providerId: string): Promise<void> {
    const ref = providerCredentialRef(providerId)
    const dshCreds = this.adapter?.getCredentials()
    if (dshCreds !== undefined) {
      await dshCreds.unset(ref)
      return
    }
    if (this.fallbackSecretsFile !== undefined) {
      const store = this.readFallbackStore()
      if (ref in store) {
        const { [ref]: _removed, ...rest } = store
        this.writeFallbackStore(rest)
      }
    }
  }

  /**
   * Server-internal resolution of a provider's raw API key for immediate session
   * env construction or probe execution. Never expose the returned string to UI.
   */
  async resolveProviderSecret(providerId: string): Promise<string | undefined> {
    const ref = providerCredentialRef(providerId)
    const dshCreds = this.adapter?.getCredentials()
    if (dshCreds !== undefined) {
      const resolved = await dshCreds.resolve(ref)
      if (resolved !== undefined && resolved.value.length > 0) {
        this.redactor?.register(resolved.value)
        return resolved.value
      }
      return undefined
    }

    if (this.fallbackSecretsFile !== undefined) {
      const store = this.readFallbackStore()
      const value = store[ref]
      if (typeof value === 'string' && value.length > 0) {
        this.redactor?.register(value)
        return value
      }
    }

    return undefined
  }

  /**
   * Browser-safe sanitized summary of whether a provider has a stored credential.
   */
  async describeProviderCredential(providerId: string): Promise<CredentialSummary> {
    const ref = providerCredentialRef(providerId)
    const dshCreds = this.adapter?.getCredentials()
    if (dshCreds !== undefined) {
      const info = await dshCreds.describe(ref)
      const hint =
        typeof (info as { masked?: unknown }).masked === 'string'
          ? (info as { masked: string }).masked
          : undefined
      return {
        configured: info.configured,
        ...(hint !== undefined ? { hint } : {}),
        ...(info.source !== undefined ? { source: info.source } : {}),
        writable: info.writable,
      }
    }

    if (this.fallbackSecretsFile !== undefined) {
      const store = this.readFallbackStore()
      const value = store[ref]
      const configured = typeof value === 'string' && value.length > 0
      const hint = configured ? maskSecretHint(value) : undefined
      return {
        configured,
        ...(hint !== undefined ? { hint } : {}),
        ...(configured ? { source: 'local-secrets-file' } : {}),
        writable: true,
      }
    }

    return { configured: false, writable: false }
  }

  private readFallbackStore(): Record<string, string> {
    if (this.fallbackSecretsFile === undefined || !existsSync(this.fallbackSecretsFile)) {
      return {}
    }
    const raw = readFileSync(this.fallbackSecretsFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Corrupted fallback secrets store at "${this.fallbackSecretsFile}".`)
    }
    const result: Record<string, string> = {}
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string') {
        result[key] = val
      }
    }
    return result
  }

  private writeFallbackStore(store: Record<string, string>): void {
    if (this.fallbackSecretsFile === undefined) return
    const dir = dirname(this.fallbackSecretsFile)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = join(dir, `.credentials.${String(process.pid)}.${String(Date.now())}.tmp`)
    writeFileSync(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, this.fallbackSecretsFile)
    chmodSync(this.fallbackSecretsFile, 0o600)
  }
}
