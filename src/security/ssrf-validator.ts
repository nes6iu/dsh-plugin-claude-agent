/**
 * SSRF protection and Provider Base URL validation.
 * Enforces HTTPS by default, rejects embedded credentials, validates resolved
 * DNS records against all private/link-local/loopback/metadata IP ranges, and
 * disables HTTP redirects on outbound provider requests.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface SsrfValidationOptions {
  /** Allow http://localhost, http://127.0.0.1, http://[::1] for local development/testing. */
  readonly allowLocalhost?: boolean
  /** Custom DNS resolver override for deterministic unit testing. */
  readonly resolveDns?: (
    hostname: string,
  ) => Promise<readonly { address: string; family: number }[]>
}

export class SsrfValidationError extends Error {
  readonly code:
    | 'INVALID_URL'
    | 'DISALLOWED_PROTOCOL'
    | 'EMBEDDED_CREDENTIALS'
    | 'PRIVATE_IP_BLOCKED'
    | 'DNS_RESOLUTION_FAILED'

  constructor(code: SsrfValidationError['code'], message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SsrfValidationError'
    this.code = code
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    nums.push(n)
  }
  return nums as [number, number, number, number]
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  if (octets === null) return true
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0) return true // 192.0.0.0/24 / 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false
}

function isLoopbackIp(ip: string): boolean {
  const normalized = ip.toLowerCase()
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length)
    return isLoopbackIp(mapped)
  }
  const octets = parseIpv4Octets(normalized)
  return octets !== null && octets[0] === 127
}

/**
 * Check whether an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, metadata, multicast, or reserved range.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase()
  const family = isIP(normalized)
  if (family === 4) {
    return isPrivateIpv4(normalized)
  }
  if (family === 6) {
    if (normalized === '::' || normalized === '::1') return true
    // IPv4-mapped IPv6 addresses, e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice('::ffff:'.length)
      if (isIP(mapped) === 4) return isPrivateIpv4(mapped)
      // Hex-encoded IPv4-mapped IPv6 (e.g. ::ffff:7f00:1)
      const hexParts = mapped.split(':')
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0] ?? '', 16)
        const lo = parseInt(hexParts[1] ?? '', 16)
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const v4 = `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`
          return isPrivateIpv4(v4)
        }
      }
      return true
    }
    const firstHextet = parseInt(normalized.split(':')[0] || '0', 16)
    // fc00::/7 Unique Local Address (fc00..fdff)
    if ((firstHextet & 0xfe00) === 0xfc00) return true
    // fe80::/10 Link-Local (fe80..febf)
    if ((firstHextet & 0xffc0) === 0xfe80) return true
    // ff00::/8 Multicast
    if ((firstHextet & 0xff00) === 0xff00) return true
    // fec0::/10 Deprecated Site-Local
    if ((firstHextet & 0xffc0) === 0xfec0) return true
    // 0000::/8 Reserved
    if ((firstHextet & 0xff00) === 0x0000) return true
    return false
  }
  return true
}

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1'
}

/**
 * Validate a Provider baseUrl structurally and via DNS resolution against SSRF.
 * Returns the normalized URL string (without trailing slash) on success.
 */
export async function validateProviderBaseUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<string> {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || /[\r\n\0]/.test(trimmed)) {
    throw new SsrfValidationError('INVALID_URL', 'Provider baseUrl must be a non-empty valid URL.')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (error) {
    throw new SsrfValidationError('INVALID_URL', `Invalid Provider baseUrl: "${trimmed}"`, {
      cause: error,
    })
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfValidationError(
      'EMBEDDED_CREDENTIALS',
      'Provider baseUrl must not contain embedded username or password credentials.',
    )
  }

  const allowLocalhost = options.allowLocalhost === true
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const isLocal = isLocalhostHostname(rawHost)

  if (parsed.protocol === 'http:') {
    if (!(allowLocalhost && isLocal)) {
      throw new SsrfValidationError(
        'DISALLOWED_PROTOCOL',
        `Insecure HTTP baseUrl "${parsed.origin}" is forbidden; use HTTPS.`,
      )
    }
  } else if (parsed.protocol !== 'https:') {
    throw new SsrfValidationError(
      'DISALLOWED_PROTOCOL',
      `Unsupported URL protocol "${parsed.protocol}"; only HTTPS is allowed.`,
    )
  }

  const directIpFamily = isIP(rawHost)
  if (directIpFamily !== 0) {
    if (isPrivateOrReservedIp(rawHost) && !(allowLocalhost && isLoopbackIp(rawHost))) {
      throw new SsrfValidationError(
        'PRIVATE_IP_BLOCKED',
        `Provider baseUrl targets blocked IP address "${rawHost}".`,
      )
    }
  } else {
    const resolver =
      options.resolveDns ?? (async (host: string) => lookup(host, { all: true, verbatim: true }))
    let records: readonly { address: string; family: number }[]
    try {
      records = await resolver(rawHost)
    } catch (error) {
      throw new SsrfValidationError(
        'DNS_RESOLUTION_FAILED',
        `Failed to resolve Provider hostname "${rawHost}".`,
        { cause: error },
      )
    }

    if (records.length === 0) {
      throw new SsrfValidationError(
        'DNS_RESOLUTION_FAILED',
        `DNS resolution for Provider hostname "${rawHost}" returned no addresses.`,
      )
    }

    for (const record of records) {
      if (
        isPrivateOrReservedIp(record.address) &&
        !(allowLocalhost && isLocal && isLoopbackIp(record.address))
      ) {
        throw new SsrfValidationError(
          'PRIVATE_IP_BLOCKED',
          `Provider hostname "${rawHost}" resolved to blocked private/reserved address "${record.address}".`,
        )
      }
    }
  }

  return parsed.toString().replace(/\/+$/, '')
}

export interface SafeFetchOptions extends SsrfValidationOptions {
  readonly timeoutMs?: number
}

/**
 * Perform an outbound HTTP request with mandatory SSRF validation, disabled redirects,
 * and bounded timeout.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  await validateProviderBaseUrl(rawUrl, options)
  const timeoutMs = options.timeoutMs ?? 15_000
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    init.signal !== undefined && init.signal !== null
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal

  return fetch(rawUrl, {
    ...init,
    redirect: 'error',
    signal,
  })
}
