/**
 * Process-group aware spawner for Claude Agent SDK (`spawnClaudeCodeProcess`).
 *
 * Guarantees on Linux (AMD64 & ARM64):
 * - Spawns each Claude runtime in its own POSIX process group (`detached: true`)
 *   so child tools and subshells cannot survive session cancellation or teardown.
 * - Escalates `SIGTERM` -> grace timeout -> `SIGKILL` against the entire process group (`-pid`).
 * - Tracks all live child processes for leak-free shutdown and concurrency tests.
 * - Redacts stderr lines through `SecretRedactor` before emitting diagnostic callbacks.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import type { SecretRedactor } from '../security/redactor.js'

export interface ManagedSpawnerOptions {
  readonly redactor?: SecretRedactor
  readonly onStderr?: (line: string) => void
  readonly sigkillGraceMs?: number
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  const pid = child.pid
  if (pid === undefined) return false

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      // Fall back to direct child kill if group is already gone or not detached.
    }
  }
  try {
    return child.kill(signal)
  } catch {
    return false
  }
}

export class ManagedProcessSpawner {
  private readonly activeChildren = new Set<ChildProcess>()
  private readonly redactor: SecretRedactor | undefined
  private readonly onStderr: ((line: string) => void) | undefined
  private readonly sigkillGraceMs: number

  constructor(options: ManagedSpawnerOptions = {}) {
    this.redactor = options.redactor
    this.onStderr = options.onStderr
    this.sigkillGraceMs = options.sigkillGraceMs ?? 5_000
  }

  activeProcessCount(): number {
    return this.activeChildren.size
  }

  /**
   * Create a `spawnClaudeCodeProcess` callback compatible with Claude Agent SDK `Options`.
   */
  createSpawnFunction(
    onStderr?: (line: string) => void,
  ): (options: SpawnOptions) => SpawnedProcess {
    return (options: SpawnOptions): SpawnedProcess => this.spawnProcess(options, onStderr)
  }

  spawnProcess(options: SpawnOptions, onStderr?: (line: string) => void): SpawnedProcess {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })

    this.activeChildren.add(child)

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (this.onStderr !== undefined || onStderr !== undefined) {
        const safe = this.redactor !== undefined ? this.redactor.redact(chunk) : chunk
        this.onStderr?.(safe)
        onStderr?.(safe)
      }
    })

    let sigkillTimer: NodeJS.Timeout | undefined

    const terminateWithEscalation = (signal: NodeJS.Signals): boolean => {
      const sent = killProcessGroup(child, signal)
      if (signal !== 'SIGKILL' && sigkillTimer === undefined && child.exitCode === null) {
        sigkillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            killProcessGroup(child, 'SIGKILL')
          }
        }, this.sigkillGraceMs)
        sigkillTimer.unref()
      }
      return sent
    }

    const onAbort = (): void => {
      terminateWithEscalation('SIGTERM')
    }

    if (options.signal.aborted) {
      onAbort()
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = (): void => {
      this.activeChildren.delete(child)
      options.signal.removeEventListener('abort', onAbort)
      if (sigkillTimer !== undefined) {
        clearTimeout(sigkillTimer)
        sigkillTimer = undefined
      }
    }

    child.once('exit', cleanup)
    child.once('error', cleanup)

    const wrapped: SpawnedProcess = {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return child.killed
      },
      get exitCode() {
        return child.exitCode
      },
      get signalCode() {
        return child.signalCode
      },
      kill(signal: NodeJS.Signals): boolean {
        return terminateWithEscalation(signal)
      },
      on(
        event: 'exit' | 'error',
        listener:
          | ((code: number | null, signal: NodeJS.Signals | null) => void)
          | ((err: Error) => void),
      ): void {
        if (event === 'exit') {
          child.on('exit', listener as (code: number | null, signal: NodeJS.Signals | null) => void)
        } else {
          child.on('error', listener as (err: Error) => void)
        }
      },
      once(
        event: 'exit' | 'error',
        listener:
          | ((code: number | null, signal: NodeJS.Signals | null) => void)
          | ((err: Error) => void),
      ): void {
        if (event === 'exit') {
          child.once(
            'exit',
            listener as (code: number | null, signal: NodeJS.Signals | null) => void,
          )
        } else {
          child.once('error', listener as (err: Error) => void)
        }
      },
      off(
        event: 'exit' | 'error',
        listener:
          | ((code: number | null, signal: NodeJS.Signals | null) => void)
          | ((err: Error) => void),
      ): void {
        if (event === 'exit') {
          child.off(
            'exit',
            listener as (code: number | null, signal: NodeJS.Signals | null) => void,
          )
        } else {
          child.off('error', listener as (err: Error) => void)
        }
      },
    }

    return wrapped
  }

  /**
   * Terminate all tracked child process groups (used during plugin uninstall / host shutdown).
   */
  async killAllActive(graceMs = 2_000): Promise<void> {
    const children = [...this.activeChildren]
    if (children.length === 0) return

    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolveExit) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              this.activeChildren.delete(child)
              resolveExit()
              return
            }
            const timer = setTimeout(() => {
              killProcessGroup(child, 'SIGKILL')
            }, graceMs)
            timer.unref()
            const done = (): void => {
              clearTimeout(timer)
              this.activeChildren.delete(child)
              resolveExit()
            }
            child.once('exit', done)
            child.once('error', done)
            killProcessGroup(child, 'SIGTERM')
          }),
      ),
    )
  }
}
