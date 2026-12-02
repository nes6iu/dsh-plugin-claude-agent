import { existsSync, readFileSync } from 'node:fs'

export type SupportedLinuxArch = 'x64' | 'arm64'
export type LinuxLibc = 'glibc' | 'musl'

export type SdkPlatformTriple =
  | 'linux-x64'
  | 'linux-arm64'
  | 'linux-x64-musl'
  | 'linux-arm64-musl'
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'win32-arm64'

export interface HostPlatformInfo {
  readonly os: NodeJS.Platform
  readonly arch: string
  readonly libc: LinuxLibc | 'unknown'
  readonly sdkTriple: SdkPlatformTriple | null
  readonly optionalPackageName: string | null
  readonly supported: boolean
  readonly unsupportedReason?: string
}

export interface PlatformProbeOverrides {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly reportHeader?: { readonly glibcVersionRuntime?: string } | null
  readonly fileExists?: (path: string) => boolean
  readonly readFileUtf8?: (path: string) => string
}

const MUSL_LOADER_PATHS = ['/lib/ld-musl-x86_64.so.1', '/lib/ld-musl-aarch64.so.1'] as const

/**
 * Detect whether the current Linux userland runs on glibc or musl without
 * invoking external binaries. Uses Node's process.report first and falls back
 * to musl loader / ldd inspection.
 */
export function detectLinuxLibc(overrides: PlatformProbeOverrides = {}): LinuxLibc {
  const header =
    overrides.reportHeader !== undefined
      ? overrides.reportHeader
      : ((process.report.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)
          ?.header ?? null)

  if (typeof header?.glibcVersionRuntime === 'string' && header.glibcVersionRuntime.length > 0) {
    return 'glibc'
  }

  const fileExists = overrides.fileExists ?? existsSync
  const readUtf8 = overrides.readFileUtf8 ?? ((p: string) => readFileSync(p, 'utf8'))

  for (const loader of MUSL_LOADER_PATHS) {
    if (fileExists(loader)) {
      return 'musl'
    }
  }

  if (fileExists('/etc/alpine-release')) {
    return 'musl'
  }

  if (fileExists('/usr/bin/ldd')) {
    try {
      const content = readUtf8('/usr/bin/ldd')
      if (content.includes('musl')) {
        return 'musl'
      }
    } catch {
      // Non-UTF8 ELF binary or unreadable file: continue with default glibc assumption.
    }
  }

  return 'glibc'
}

/**
 * Resolve the Claude Agent SDK native platform triple and optionalDependencies package name
 * for the current (or overridden) host OS, CPU architecture, and libc.
 */
export function detectHostPlatform(overrides: PlatformProbeOverrides = {}): HostPlatformInfo {
  const os = overrides.platform ?? process.platform
  const arch = overrides.arch ?? process.arch

  if (os === 'linux') {
    if (arch !== 'x64' && arch !== 'arm64') {
      return {
        os,
        arch,
        libc: 'unknown',
        sdkTriple: null,
        optionalPackageName: null,
        supported: false,
        unsupportedReason: `Unsupported Linux CPU architecture "${arch}". Only x64 (amd64) and arm64 (aarch64) are supported.`,
      }
    }
    const libc = detectLinuxLibc(overrides)
    const sdkTriple: SdkPlatformTriple = libc === 'musl' ? `linux-${arch}-musl` : `linux-${arch}`
    return {
      os,
      arch,
      libc,
      sdkTriple,
      optionalPackageName: `@anthropic-ai/claude-agent-sdk-${sdkTriple}`,
      supported: true,
    }
  }

  if (os === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    const sdkTriple: SdkPlatformTriple = `darwin-${arch}`
    return {
      os,
      arch,
      libc: 'unknown',
      sdkTriple,
      optionalPackageName: `@anthropic-ai/claude-agent-sdk-${sdkTriple}`,
      supported: true,
    }
  }

  if (os === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    const sdkTriple: SdkPlatformTriple = `win32-${arch}`
    return {
      os,
      arch,
      libc: 'unknown',
      sdkTriple,
      optionalPackageName: `@anthropic-ai/claude-agent-sdk-${sdkTriple}`,
      supported: true,
    }
  }

  return {
    os,
    arch,
    libc: 'unknown',
    sdkTriple: null,
    optionalPackageName: null,
    supported: false,
    unsupportedReason: `Unsupported platform "${os}/${arch}".`,
  }
}
