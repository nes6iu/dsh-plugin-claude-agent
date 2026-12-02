/**
 * Backup, restore, and Docker container rebuild recovery utilities (ADR-004).
 *
 * Security invariants:
 * - Backups strictly snapshot only non-secret plugin state (`state/`).
 * - Secret files (`.credentials.yaml`, `secrets/`, `credentials.json`, `*.key`, `*.pem`)
 *   are unconditionally excluded from every backup snapshot.
 * - Container rebuild detection inspects persisted fingerprint metadata and reports
 *   whether runtime cache, provider state, and session directories survived intact.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

const FORBIDDEN_SECRET_PATTERNS: readonly RegExp[] = [
  /\.credentials\.yaml$/i,
  /^credentials\.json$/i,
  /^secrets(?:\/|$)/i,
  /\.key$/i,
  /\.pem$/i,
  /\.env(?:\.|$)/i,
]

export interface BackupFileEntry {
  readonly relativePath: string
  readonly sha256: string
  readonly size: number
}

export interface BackupManifest {
  readonly id: string
  readonly label: string
  readonly createdAt: string
  readonly pluginVersion: string
  readonly files: readonly BackupFileEntry[]
}

export interface ContainerFingerprint {
  readonly hostname: string
  readonly arch: string
  readonly platform: string
  readonly nodeVersion: string
  readonly sdkVersion: string
  readonly updatedAt: string
}

export interface ContainerRecoveryReport {
  readonly containerRebuilt: boolean
  readonly previousFingerprint?: ContainerFingerprint
  readonly currentFingerprint: ContainerFingerprint
  readonly preservedStateFiles: number
  readonly preservedSessionDirs: number
  readonly preservedRuntimeVersions: readonly string[]
}

function isSecretPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  const base = basename(normalized)
  return FORBIDDEN_SECRET_PATTERNS.some((re) => re.test(normalized) || re.test(base))
}

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function collectFilesRecursively(rootDir: string, currentDir = rootDir): string[] {
  if (!existsSync(currentDir)) return []
  const files: string[] = []
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(rootDir, fullPath))
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files
}

/**
 * Create an integrity-checked backup snapshot of `<dataDir>/state/` under
 * `<dataDir>/backups/<id>/`, unconditionally excluding any secret files.
 */
export function createStateBackup(
  dataDir: string,
  label: string,
  pluginVersion: string,
): BackupManifest {
  const root = resolve(dataDir)
  const stateDir = join(root, 'state')
  const backupsDir = join(root, 'backups')
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 })

  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'snapshot'
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeLabel}`
  const targetDir = join(backupsDir, id)
  const payloadDir = join(targetDir, 'state')
  mkdirSync(payloadDir, { recursive: true, mode: 0o700 })

  const fileEntries: BackupFileEntry[] = []
  for (const srcPath of collectFilesRecursively(stateDir)) {
    const rel = relative(stateDir, srcPath).replace(/\\/g, '/')
    if (isSecretPath(rel)) {
      continue
    }
    const content = readFileSync(srcPath)
    const dstPath = join(payloadDir, rel)
    mkdirSync(join(dstPath, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(dstPath, content, { mode: 0o600 })
    fileEntries.push({
      relativePath: rel,
      sha256: sha256Buffer(content),
      size: content.length,
    })
  }

  const manifest: BackupManifest = {
    id,
    label: safeLabel,
    createdAt: new Date().toISOString(),
    pluginVersion,
    files: fileEntries,
  }
  writeFileSync(join(targetDir, 'backup.manifest.json'), JSON.stringify(manifest, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  })
  return manifest
}

/**
 * Verify and atomically restore a backup snapshot into `<dataDir>/state/`.
 * Refuses to restore if any file fails SHA-256 verification or names a secret path.
 */
export function restoreStateBackup(dataDir: string, backupId: string): BackupManifest {
  const root = resolve(dataDir)
  const backupDir = join(root, 'backups', backupId)
  const manifestPath = join(backupDir, 'backup.manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup snapshot "${backupId}" not found at "${manifestPath}".`)
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest
  const payloadDir = join(backupDir, 'state')
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  // Pass 1: Verify every file before mutating live state
  for (const entry of manifest.files) {
    if (entry.relativePath.includes('..') || isSecretPath(entry.relativePath)) {
      throw new Error(`Backup "${backupId}" contains forbidden path "${entry.relativePath}".`)
    }
    const srcPath = join(payloadDir, entry.relativePath)
    if (!existsSync(srcPath)) {
      throw new Error(`Backup "${backupId}" is missing file "${entry.relativePath}".`)
    }
    const content = readFileSync(srcPath)
    const digest = sha256Buffer(content)
    if (digest !== entry.sha256) {
      throw new Error(
        `Backup "${backupId}" integrity check failed for "${entry.relativePath}": expected ${entry.sha256}, got ${digest}.`,
      )
    }
  }

  // Pass 2: Atomic per-file restore
  for (const entry of manifest.files) {
    const srcPath = join(payloadDir, entry.relativePath)
    const dstPath = join(stateDir, entry.relativePath)
    mkdirSync(join(dstPath, '..'), { recursive: true, mode: 0o700 })
    const tmpPath = `${dstPath}.restore.${String(process.pid)}.tmp`
    copyFileSync(srcPath, tmpPath)
    renameSync(tmpPath, dstPath)
  }

  return manifest
}

/**
 * Detect whether the plugin is booting inside a freshly rebuilt container over
 * an existing persistent L3 volume, update the fingerprint, and report recovered state.
 */
export function inspectAndRecordContainerRecovery(
  dataDir: string,
  sdkVersion: string,
  overrides?: { readonly hostname?: string; readonly arch?: string },
): ContainerRecoveryReport {
  const root = resolve(dataDir)
  mkdirSync(root, { recursive: true, mode: 0o755 })
  const stateDir = join(root, 'state')
  const sessionsDir = join(root, 'claude-sessions')
  const runtimesDir = join(root, 'runtimes')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  mkdirSync(runtimesDir, { recursive: true, mode: 0o755 })

  const fpPath = join(root, 'container-fingerprint.json')
  let previousFingerprint: ContainerFingerprint | undefined
  if (existsSync(fpPath)) {
    try {
      previousFingerprint = JSON.parse(readFileSync(fpPath, 'utf8')) as ContainerFingerprint
    } catch {
      previousFingerprint = undefined
    }
  }

  const currentFingerprint: ContainerFingerprint = {
    hostname: overrides?.hostname ?? hostname(),
    arch: overrides?.arch ?? process.arch,
    platform: process.platform,
    nodeVersion: process.version,
    sdkVersion,
    updatedAt: new Date().toISOString(),
  }

  const containerRebuilt =
    previousFingerprint !== undefined &&
    (previousFingerprint.hostname !== currentFingerprint.hostname ||
      previousFingerprint.nodeVersion !== currentFingerprint.nodeVersion ||
      previousFingerprint.arch !== currentFingerprint.arch)

  writeFileSync(fpPath, JSON.stringify(currentFingerprint, null, 2), 'utf8')

  const preservedStateFiles = collectFilesRecursively(stateDir).length
  const preservedSessionDirs = existsSync(sessionsDir)
    ? readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
    : 0
  const preservedRuntimeVersions = existsSync(runtimesDir)
    ? readdirSync(runtimesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    : []

  return {
    containerRebuilt,
    ...(previousFingerprint !== undefined ? { previousFingerprint } : {}),
    currentFingerprint,
    preservedStateFiles,
    preservedSessionDirs,
    preservedRuntimeVersions,
  }
}
