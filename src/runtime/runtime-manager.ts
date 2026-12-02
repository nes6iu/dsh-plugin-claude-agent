/**
 * Claude Agent SDK Runtime Manager (ADR-004).
 *
 * Responsibilities:
 * - Locate the official Claude Agent SDK `manifest.json` and platform optional binary
 *   for AMD64/ARM64 (glibc & musl). Never falls back to global `claude` CLI or remote scripts.
 * - Perform strict file-size + streaming SHA-256 integrity verification against `manifest.json`.
 * - Atomically materialize verified binaries into the persistent data volume
 *   (`<dataDir>/runtimes/<sdkVersion>/<sdkTriple>/<binary>`) so Docker container rebuilds
 *   recover instantly without re-downloading or losing runtime artifacts.
 * - Retain current + N-1 runtime generations and provide controlled GC and verified rollback.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  detectHostPlatform,
  type HostPlatformInfo,
  type PlatformProbeOverrides,
  type SdkPlatformTriple,
} from './platform.js'

const SdkManifestPlatformSchema = z.object({
  binary: z.string().min(1),
  checksum: z.string().regex(/^[a-f0-9]{64}$/i),
  size: z.number().int().positive(),
})

const SdkManifestSchema = z.object({
  version: z.string().min(1),
  commit: z.string().optional(),
  buildDate: z.string().optional(),
  platforms: z.record(z.string(), SdkManifestPlatformSchema),
})

export type SdkManifest = z.infer<typeof SdkManifestSchema>

export type RuntimeErrorCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'SDK_PACKAGE_NOT_FOUND'
  | 'MANIFEST_INVALID'
  | 'BINARY_NOT_FOUND'
  | 'SIZE_MISMATCH'
  | 'CHECKSUM_MISMATCH'

export class RuntimeIntegrityError extends Error {
  readonly code: RuntimeErrorCode

  constructor(code: RuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RuntimeIntegrityError'
    this.code = code
  }
}

export interface VerifiedRuntimeInfo {
  readonly sdkVersion: string
  readonly cliVersion: string
  readonly platformTriple: SdkPlatformTriple
  readonly binaryPath: string
  readonly sha256: string
  readonly size: number
  readonly source: 'persistent-cache' | 'sdk-optional-package'
  readonly verifiedAt: string
}

export interface RuntimeMetadataRecord {
  readonly sdkVersion: string
  readonly cliVersion: string
  readonly platformTriple: SdkPlatformTriple
  readonly binaryName: string
  readonly sha256: string
  readonly size: number
  readonly materializedAt: string
}

export interface RuntimeManagerOptions {
  /** Persistent L3 plugin data directory (e.g. `$RELAY_CLAUDE_DATA_DIR`). */
  readonly dataDir: string
  /** Optional explicit path to `@anthropic-ai/claude-agent-sdk` package directory. */
  readonly sdkPackageDir?: string
  /** Optional custom resolver for platform optional package directories (for testing). */
  readonly resolveOptionalPackageDir?: (pkgName: string) => string | undefined
  /** Optional host platform probe overrides (for cross-arch testing). */
  readonly platformOverrides?: PlatformProbeOverrides
}

/**
 * Compute streaming SHA-256 hex digest of a file without loading ~400 MB into RAM.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      hash.update(chunk)
    })
    stream.on('error', (error) => {
      rejectHash(error)
    })
    stream.on('end', () => {
      resolveHash(hash.digest('hex'))
    })
  })
}

/**
 * Verify a candidate runtime binary's exact byte size and SHA-256 checksum.
 */
export async function verifyBinaryIntegrity(
  binaryPath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<{ readonly size: number; readonly sha256: string }> {
  if (!existsSync(binaryPath)) {
    throw new RuntimeIntegrityError(
      'BINARY_NOT_FOUND',
      `Claude Agent SDK runtime binary not found at "${binaryPath}".`,
    )
  }
  const st = statSync(binaryPath)
  if (st.size !== expectedSize) {
    throw new RuntimeIntegrityError(
      'SIZE_MISMATCH',
      `Runtime binary "${binaryPath}" size mismatch: expected ${String(expectedSize)} bytes, got ${String(st.size)} bytes.`,
    )
  }
  const actualSha256 = await computeFileSha256(binaryPath)
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new RuntimeIntegrityError(
      'CHECKSUM_MISMATCH',
      `Runtime binary "${binaryPath}" SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}.`,
    )
  }
  return { size: st.size, sha256: actualSha256 }
}

/**
 * Resolve the persistent L3 data directory from explicit config, environment variable,
 * or `$DSH_HOME/relay-claude-data`.
 */
export function resolvePersistentDataDir(configDataDir?: string): string {
  if (configDataDir !== undefined && configDataDir.trim().length > 0) {
    return resolve(configDataDir.trim())
  }
  const envDataDir = process.env['RELAY_CLAUDE_DATA_DIR']
  if (envDataDir !== undefined && envDataDir.trim().length > 0) {
    return resolve(envDataDir.trim())
  }
  const dshHome = process.env['DSH_HOME']
  if (dshHome !== undefined && dshHome.trim().length > 0) {
    return resolve(dshHome.trim(), 'relay-claude-data')
  }
  return resolve(process.cwd(), '.relay-claude-data')
}

export class RuntimeManager {
  readonly dataDir: string
  readonly runtimesRoot: string
  readonly sessionsRoot: string
  readonly backupsRoot: string
  readonly stateRoot: string

  private readonly explicitSdkDir: string | undefined
  private readonly resolveOptionalPackageDirOverride:
    | ((pkgName: string) => string | undefined)
    | undefined
  private readonly platformOverrides: PlatformProbeOverrides | undefined

  constructor(options: RuntimeManagerOptions) {
    this.dataDir = resolve(options.dataDir)
    this.runtimesRoot = join(this.dataDir, 'runtimes')
    this.sessionsRoot = join(this.dataDir, 'claude-sessions')
    this.backupsRoot = join(this.dataDir, 'backups')
    this.stateRoot = join(this.dataDir, 'state')
    this.explicitSdkDir = options.sdkPackageDir
    this.resolveOptionalPackageDirOverride = options.resolveOptionalPackageDir
    this.platformOverrides = options.platformOverrides
  }

  /**
   * Ensure the persistent L3 directory hierarchy exists with strict permissions.
   */
  ensureDataDirectories(): void {
    mkdirSync(this.runtimesRoot, { recursive: true, mode: 0o755 })
    mkdirSync(this.sessionsRoot, { recursive: true, mode: 0o700 })
    mkdirSync(this.backupsRoot, { recursive: true, mode: 0o700 })
    mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
  }

  /**
   * Return (and create) an isolated `CLAUDE_CONFIG_DIR` for a single DSH session.
   */
  ensureSessionConfigDir(dshSessionId: string): string {
    const safeId = dshSessionId.replace(/[^A-Za-z0-9._-]/g, '_')
    if (safeId.length === 0 || safeId === '.' || safeId === '..') {
      throw new Error(`Invalid DSH session id for config dir: "${dshSessionId}".`)
    }
    const dir = join(this.sessionsRoot, safeId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  getHostPlatform(): HostPlatformInfo {
    return detectHostPlatform(this.platformOverrides)
  }

  /**
   * Load the pinned SDK's `package.json` version and `manifest.json`.
   */
  loadSdkManifest(): {
    readonly sdkDir: string
    readonly sdkVersion: string
    readonly manifest: SdkManifest
  } {
    const sdkDir = this.resolveSdkPackageDir()
    const pkgPath = join(sdkDir, 'package.json')
    const manifestPath = join(sdkDir, 'manifest.json')
    if (!existsSync(pkgPath) || !existsSync(manifestPath)) {
      throw new RuntimeIntegrityError(
        'MANIFEST_INVALID',
        `Claude Agent SDK directory "${sdkDir}" is missing package.json or manifest.json.`,
      )
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
      throw new RuntimeIntegrityError(
        'MANIFEST_INVALID',
        `Invalid package.json version in "${pkgPath}".`,
      )
    }
    let manifest: SdkManifest
    try {
      manifest = SdkManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
    } catch (error) {
      throw new RuntimeIntegrityError(
        'MANIFEST_INVALID',
        `Failed to parse Claude Agent SDK manifest.json at "${manifestPath}".`,
        { cause: error },
      )
    }
    return { sdkDir, sdkVersion: pkg.version, manifest }
  }

  /**
   * Ensure the current host's SDK runtime binary is verified against `manifest.json`
   * and materialized into persistent L3 storage.
   *
   * Throws `RuntimeIntegrityError` on any missing/corrupted binary or unsupported arch
   * (strictly zero silent fallback to external CLI).
   */
  async ensureVerifiedRuntime(): Promise<VerifiedRuntimeInfo> {
    this.ensureDataDirectories()

    const platform = this.getHostPlatform()
    if (
      !platform.supported ||
      platform.sdkTriple === null ||
      platform.optionalPackageName === null
    ) {
      throw new RuntimeIntegrityError(
        'UNSUPPORTED_PLATFORM',
        platform.unsupportedReason ?? `Unsupported platform ${platform.os}/${platform.arch}.`,
      )
    }

    const { sdkDir, sdkVersion, manifest } = this.loadSdkManifest()
    const entry = manifest.platforms[platform.sdkTriple]
    if (entry === undefined) {
      throw new RuntimeIntegrityError(
        'UNSUPPORTED_PLATFORM',
        `Claude Agent SDK manifest (${sdkVersion}) has no platform entry for "${platform.sdkTriple}".`,
      )
    }

    const targetDir = join(this.runtimesRoot, sdkVersion, platform.sdkTriple)
    const targetBinaryPath = join(targetDir, entry.binary)
    const metaPath = join(targetDir, 'runtime.meta.json')

    // Fast path: persistent cache already has a verified binary for this exact (sdkVersion, triple)
    if (existsSync(targetBinaryPath)) {
      try {
        const verified = await verifyBinaryIntegrity(targetBinaryPath, entry.size, entry.checksum)
        chmodSync(targetBinaryPath, 0o755)
        return {
          sdkVersion,
          cliVersion: manifest.version,
          platformTriple: platform.sdkTriple,
          binaryPath: targetBinaryPath,
          sha256: verified.sha256,
          size: verified.size,
          source: 'persistent-cache',
          verifiedAt: new Date().toISOString(),
        }
      } catch (cacheError) {
        // Cached binary is corrupted or tampered: remove it and re-verify from official package
        rmSync(targetBinaryPath, { force: true })
        rmSync(metaPath, { force: true })
        // Continue to materialize fresh from optional package; if that also fails, error loudly.
        void cacheError
      }
    }

    // Materialize from official npm optionalDependency package
    const optionalDir = this.resolveOptionalPackageDir(sdkDir, platform.optionalPackageName)
    if (optionalDir === undefined) {
      throw new RuntimeIntegrityError(
        'BINARY_NOT_FOUND',
        `Official SDK runtime package "${platform.optionalPackageName}" is not installed and no valid persistent cache exists at "${targetBinaryPath}". ` +
          'Install the matching platform optionalDependency or restore the persistent runtime volume. Refusing to fall back to global CLI.',
      )
    }

    const sourceBinaryPath = join(optionalDir, entry.binary)
    const verified = await verifyBinaryIntegrity(sourceBinaryPath, entry.size, entry.checksum)

    mkdirSync(targetDir, { recursive: true, mode: 0o755 })
    const tmpBinaryPath = join(
      targetDir,
      `.${entry.binary}.${String(process.pid)}.${String(Date.now())}.tmp`,
    )
    try {
      copyFileSync(sourceBinaryPath, tmpBinaryPath)
      chmodSync(tmpBinaryPath, 0o755)
      renameSync(tmpBinaryPath, targetBinaryPath)
    } catch (error) {
      rmSync(tmpBinaryPath, { force: true })
      throw error
    }

    const now = new Date().toISOString()
    const meta: RuntimeMetadataRecord = {
      sdkVersion,
      cliVersion: manifest.version,
      platformTriple: platform.sdkTriple,
      binaryName: entry.binary,
      sha256: verified.sha256,
      size: verified.size,
      materializedAt: now,
    }
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8')

    return {
      sdkVersion,
      cliVersion: manifest.version,
      platformTriple: platform.sdkTriple,
      binaryPath: targetBinaryPath,
      sha256: verified.sha256,
      size: verified.size,
      source: 'sdk-optional-package',
      verifiedAt: now,
    }
  }

  /**
   * Enumerate all materialized runtime versions present in L3 persistent storage.
   */
  listMaterializedRuntimes(): RuntimeMetadataRecord[] {
    if (!existsSync(this.runtimesRoot)) return []
    const results: RuntimeMetadataRecord[] = []
    for (const verEntry of readdirSync(this.runtimesRoot, { withFileTypes: true })) {
      if (!verEntry.isDirectory()) continue
      const verDir = join(this.runtimesRoot, verEntry.name)
      for (const tripleEntry of readdirSync(verDir, { withFileTypes: true })) {
        if (!tripleEntry.isDirectory()) continue
        const metaPath = join(verDir, tripleEntry.name, 'runtime.meta.json')
        if (!existsSync(metaPath)) continue
        try {
          const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as RuntimeMetadataRecord
          results.push(parsed)
        } catch {
          // Ignore malformed metadata during enumeration; verification catches actual runtime errors.
        }
      }
    }
    return results.sort((a, b) => b.materializedAt.localeCompare(a.materializedAt))
  }

  /**
   * Prune runtime generations older than (active + keepPreviousCount) for the current
   * platform triple. Never removes the active version, N-1 rollback version, user state,
   * or session directories.
   */
  pruneOldRuntimes(activeSdkVersion: string, keepPreviousCount = 1): readonly string[] {
    const platform = this.getHostPlatform()
    if (platform.sdkTriple === null || !existsSync(this.runtimesRoot)) return []

    const entries = this.listMaterializedRuntimes().filter(
      (record) => record.platformTriple === platform.sdkTriple,
    )
    const previous = entries.filter((record) => record.sdkVersion !== activeSdkVersion)
    const toRemove = previous.slice(Math.max(0, keepPreviousCount))
    const removedVersions: string[] = []

    for (const record of toRemove) {
      const tripleDir = join(this.runtimesRoot, record.sdkVersion, record.platformTriple)
      rmSync(tripleDir, { recursive: true, force: true })
      const verDir = join(this.runtimesRoot, record.sdkVersion)
      if (existsSync(verDir) && readdirSync(verDir).length === 0) {
        rmSync(verDir, { recursive: true, force: true })
      }
      removedVersions.push(record.sdkVersion)
    }
    return removedVersions
  }

  /**
   * Verify and resolve a previously materialized N-1 runtime binary for controlled rollback.
   */
  async verifyRollbackRuntime(targetSdkVersion: string): Promise<VerifiedRuntimeInfo> {
    const platform = this.getHostPlatform()
    if (platform.sdkTriple === null) {
      throw new RuntimeIntegrityError(
        'UNSUPPORTED_PLATFORM',
        platform.unsupportedReason ?? `Unsupported platform ${platform.os}/${platform.arch}.`,
      )
    }

    const dir = join(this.runtimesRoot, targetSdkVersion, platform.sdkTriple)
    const metaPath = join(dir, 'runtime.meta.json')
    if (!existsSync(metaPath)) {
      throw new RuntimeIntegrityError(
        'BINARY_NOT_FOUND',
        `No rollback runtime metadata found for SDK version "${targetSdkVersion}" (${platform.sdkTriple}).`,
      )
    }

    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RuntimeMetadataRecord
    const binaryPath = join(dir, meta.binaryName)
    const verified = await verifyBinaryIntegrity(binaryPath, meta.size, meta.sha256)
    chmodSync(binaryPath, 0o755)
    return {
      sdkVersion: meta.sdkVersion,
      cliVersion: meta.cliVersion,
      platformTriple: meta.platformTriple,
      binaryPath,
      sha256: verified.sha256,
      size: verified.size,
      source: 'persistent-cache',
      verifiedAt: new Date().toISOString(),
    }
  }

  private resolveSdkPackageDir(): string {
    if (this.explicitSdkDir !== undefined) {
      return resolve(this.explicitSdkDir)
    }
    const req = createRequire(import.meta.url)
    try {
      const entryPath = req.resolve('@anthropic-ai/claude-agent-sdk')
      let current = dirname(entryPath)
      while (dirname(current) !== current) {
        const candidate = join(current, 'package.json')
        if (existsSync(candidate)) {
          const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown }
          if (pkg.name === '@anthropic-ai/claude-agent-sdk') {
            return current
          }
        }
        current = dirname(current)
      }
    } catch (error) {
      throw new RuntimeIntegrityError(
        'SDK_PACKAGE_NOT_FOUND',
        'Cannot resolve @anthropic-ai/claude-agent-sdk.',
        { cause: error },
      )
    }
    throw new RuntimeIntegrityError(
      'SDK_PACKAGE_NOT_FOUND',
      'Resolved @anthropic-ai/claude-agent-sdk entry but could not locate its package root.',
    )
  }

  private resolveOptionalPackageDir(sdkDir: string, optionalPkgName: string): string | undefined {
    if (this.resolveOptionalPackageDirOverride !== undefined) {
      return this.resolveOptionalPackageDirOverride(optionalPkgName)
    }
    const sdkReq = createRequire(join(sdkDir, 'package.json'))
    try {
      return dirname(sdkReq.resolve(`${optionalPkgName}/package.json`))
    } catch {
      // Optional binary packages may omit ./package.json from exports; locate sibling node_modules dir.
      const segments = optionalPkgName.split('/')
      let dir = sdkDir
      while (dirname(dir) !== dir) {
        const candidate = join(dir, 'node_modules', ...segments)
        if (existsSync(join(candidate, 'package.json'))) {
          return candidate
        }
        const siblingCandidate = join(dirname(dir), ...segments)
        if (existsSync(join(siblingCandidate, 'package.json'))) {
          return siblingCandidate
        }
        dir = dirname(dir)
      }
      return undefined
    }
  }
}
