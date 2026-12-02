/**
 * Dual-track Composite AgentFactory (ADR-001).
 *
 * Mounts official `@deepseek-ai/dsh-agent-loop` inside a Cordis-isolated child context
 * (`ctx.isolate('agents')`) with a non-invasive `agents` bridge that captures the
 * native factory while forwarding live registry operations (`enter`, `announce`, etc.)
 * to the real global `ctx.agents`.
 *
 * Routes:
 * - `agentPreset === 'claude-agent'` -> Claude Agent SDK delegate (never invokes DSH `ctx.llm`)
 * - All other presets -> native `@deepseek-ai/dsh-agent-loop`
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {
  AgentFactory,
  AgentHandle,
  AgentRegistry,
  CreateAgentOptions,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { DshCompatibilityAdapter } from '../compat/dsh-adapter.js'
import { CLAUDE_PRESET_ID, PLUGIN_NAME, type RoutingMode } from '../shared/types.js'

export interface ClaudeAgentDelegate {
  createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle>
  resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle>
  dispose?(): Promise<void> | void
}

export interface CompositeFactoryOptions {
  readonly adapter: DshCompatibilityAdapter
  readonly claudeDelegate: ClaudeAgentDelegate
  readonly maxParallelToolCalls?: number
  readonly presetId?: string
  readonly routingMode?: RoutingMode
  readonly enableNativeFallback?: boolean
}

/**
 * Determine the effective agentPreset from a seed event log plus optional header.
 */
export function resolvePresetFromEvents(
  headerPreset: string | undefined,
  events: readonly SessionEvent[] | undefined,
): string | null {
  let effective: string | null =
    typeof headerPreset === 'string' && headerPreset.length > 0 ? headerPreset : null

  if (events !== undefined) {
    for (const event of events) {
      if (event.type === 'agent-preset/selected') {
        const data = event.data as { agentPreset?: unknown }
        if (typeof data.agentPreset === 'string' && data.agentPreset.length > 0) {
          effective = data.agentPreset
        }
      }
    }
  }

  return effective
}

/**
 * Create a clean plain-object facade over the global `AgentRegistry` that intercepts
 * only `setFactory()` so native `AgentLoop` registers its factory with us instead of
 * colliding with the global factory slot. Using a plain object (rather than proxying
 * `realAgents` directly) ensures Cordis does not unwrap `symbols.original` back to the
 * underlying Service instance. All live registry methods forward verbatim to `realAgents`.
 */
function createNativeAgentsBridge(
  realAgents: AgentRegistry,
  onFactoryRegistered: (factory: AgentFactory) => void,
  onFactoryCleared: () => void,
): AgentRegistry {
  const bridge = {
    setFactory(factory: AgentFactory): () => void {
      onFactoryRegistered(factory)
      let released = false
      return () => {
        if (released) return
        released = true
        onFactoryCleared()
      }
    },
    enter: (...args: Parameters<AgentRegistry['enter']>) => realAgents.enter(...args),
    announce: (...args: Parameters<AgentRegistry['announce']>) => realAgents.announce(...args),
    get: (...args: Parameters<AgentRegistry['get']>) => realAgents.get(...args),
    list: (...args: Parameters<AgentRegistry['list']>) => realAgents.list(...args),
    turnBoundaryOf: (...args: Parameters<AgentRegistry['turnBoundaryOf']>) =>
      realAgents.turnBoundaryOf(...args),
    withInitiator: <T>(
      agent: Parameters<AgentRegistry['withInitiator']>[0],
      operation: () => T,
    ): T => realAgents.withInitiator(agent, operation),
    withoutInitiator: <T>(operation: () => T): T => realAgents.withoutInitiator(operation),
    create: (...args: Parameters<AgentRegistry['create']>) => realAgents.create(...args),
    resume: (...args: Parameters<AgentRegistry['resume']>) => realAgents.resume(...args),
  }
  return bridge as unknown as AgentRegistry
}

export class CompositeAgentFactory implements AgentFactory {
  private readonly ctx: Context
  private readonly adapter: DshCompatibilityAdapter
  private readonly claudeDelegate: ClaudeAgentDelegate
  private readonly presetId: string
  private readonly maxParallelToolCalls: number
  private readonly routingMode: RoutingMode
  private readonly enableNativeFallback: boolean

  private nativeFactory: AgentFactory | undefined
  private nativeLoopFiber: Fiber | undefined
  private factoryDisposer: (() => void) | undefined
  private nativeBridgeDisposer: (() => Promise<void> | void) | undefined
  private disposed = false

  /** Track known claude-agent session IDs so resume routing works even without persistence inspection. */
  private readonly knownClaudeSessions = new Set<SessionId>()

  constructor(ctx: Context, options: CompositeFactoryOptions) {
    this.ctx = ctx
    this.adapter = options.adapter
    this.claudeDelegate = options.claudeDelegate
    this.presetId = options.presetId ?? CLAUDE_PRESET_ID
    this.maxParallelToolCalls = options.maxParallelToolCalls ?? 10
    this.routingMode = options.routingMode ?? 'claude-only'
    this.enableNativeFallback =
      this.routingMode === 'dual-track' && (options.enableNativeFallback ?? true)
  }

  get mode(): RoutingMode {
    return this.routingMode
  }

  /**
   * Register the composite factory on global `ctx.agents`.
   * In `claude-only` mode (default), all sessions are routed to Claude Agent SDK
   * without mounting native `@deepseek-ai/dsh-agent-loop`.
   * In `dual-track` mode, mounts native `@deepseek-ai/dsh-agent-loop` in an isolated
   * child scope for non-Claude sessions.
   */
  async start(): Promise<void> {
    if (this.disposed) {
      throw new Error(`[${PLUGIN_NAME}] CompositeAgentFactory has already been disposed.`)
    }

    const agents = this.adapter.getAgents()
    if (agents === undefined) {
      throw new Error(
        `[${PLUGIN_NAME}] DSH AgentRegistry (ctx.agents) is unavailable; cannot install CompositeAgentFactory.`,
      )
    }

    if (this.enableNativeFallback) {
      const hasNativeDeps =
        this.adapter.capabilities().hasLlm &&
        (this.ctx as unknown as { get(key: string): unknown }).get('tools') !== undefined &&
        (this.ctx as unknown as { get(key: string): unknown }).get('systemPrompt') !== undefined

      if (hasNativeDeps) {
        const isolatedCtx = this.ctx.isolate('agents')
        const bridge = createNativeAgentsBridge(
          agents,
          (factory) => {
            this.nativeFactory = factory
          },
          () => {
            this.nativeFactory = undefined
          },
        )
        const bridgeFiber = isolatedCtx.plugin({
          name: `${PLUGIN_NAME}-native-agents-bridge`,
          apply(bridgeCtx: Context) {
            bridgeCtx.provide('agents', bridge)
          },
        })
        await bridgeFiber.await()
        this.nativeBridgeDisposer = async () => {
          await bridgeFiber.dispose()
        }
        this.nativeLoopFiber = isolatedCtx.plugin(AgentLoop, {
          agents: [],
          maxParallelToolCalls: this.maxParallelToolCalls,
        })
        await this.nativeLoopFiber.await()
      } else {
        this.ctx.logger.warn(
          `[${PLUGIN_NAME}] Native AgentLoop dependencies (llm/tools/systemPrompt) are absent; non-Claude preset delegation disabled.`,
        )
      }
    }

    this.factoryDisposer = agents.setFactory(this)
  }

  /**
   * Cleanly unregister the global factory slot and tear down the isolated native loop.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    const disposer = this.factoryDisposer
    this.factoryDisposer = undefined
    disposer?.()

    if (this.nativeLoopFiber !== undefined) {
      const fiber = this.nativeLoopFiber
      this.nativeLoopFiber = undefined
      await fiber.dispose()
    }

    if (this.nativeBridgeDisposer !== undefined) {
      const release = this.nativeBridgeDisposer
      this.nativeBridgeDisposer = undefined
      await release()
    }

    await this.claudeDelegate.dispose?.()
    this.knownClaudeSessions.clear()
  }

  hasNativeFactory(): boolean {
    return this.nativeFactory !== undefined
  }

  markClaudeSession(sessionId: SessionId): void {
    this.knownClaudeSessions.add(sessionId)
  }

  isClaudeSession(sessionId: SessionId): boolean {
    return this.routingMode === 'claude-only' || this.knownClaudeSessions.has(sessionId)
  }

  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    if (this.routingMode === 'claude-only') {
      this.knownClaudeSessions.add(options.sessionId)
      return this.claudeDelegate.createAgent(ownerCtx, options)
    }

    const preset = resolvePresetFromEvents(options.meta?.agentPreset, options.seed)
    if (preset === this.presetId) {
      this.knownClaudeSessions.add(options.sessionId)
      return this.claudeDelegate.createAgent(ownerCtx, options)
    }

    if (this.nativeFactory === undefined) {
      throw new Error(
        `[${PLUGIN_NAME}] Cannot create non-Claude session "${options.sessionId}" (preset="${preset ?? 'default'}"): native AgentLoop is unavailable.`,
      )
    }
    return this.nativeFactory.createAgent(ownerCtx, options)
  }

  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    if (this.routingMode === 'claude-only') {
      this.knownClaudeSessions.add(options.resumeSessionId)
      return this.claudeDelegate.resume(ownerCtx, options)
    }

    const isClaude = await this.shouldRouteResumeToClaude(options.resumeSessionId)
    if (isClaude) {
      this.knownClaudeSessions.add(options.resumeSessionId)
      return this.claudeDelegate.resume(ownerCtx, options)
    }

    if (this.nativeFactory === undefined) {
      throw new Error(
        `[${PLUGIN_NAME}] Cannot resume non-Claude session "${options.resumeSessionId}": native AgentLoop is unavailable.`,
      )
    }
    return this.nativeFactory.resume(ownerCtx, options)
  }

  private async shouldRouteResumeToClaude(sessionId: SessionId): Promise<boolean> {
    if (this.knownClaudeSessions.has(sessionId)) {
      return true
    }

    const liveSession = this.adapter.getSessions()?.get(sessionId)
    if (liveSession !== undefined) {
      return this.adapter.resolvePresetForSession(liveSession) === this.presetId
    }

    const persistence = this.adapter.getSessionPersistence()
    if (persistence === undefined) {
      return false
    }

    // Read-only probe of persisted header + events to determine preset ownership
    // before acquiring the write handle inside the target delegate.
    let handle: Awaited<ReturnType<typeof persistence.open>> | undefined
    try {
      handle = await persistence.open(sessionId, 'read')
      const headerPreset = (handle.header as { agentPreset?: string }).agentPreset
      const coldRead = await handle.read(0)
      const effective = resolvePresetFromEvents(headerPreset, coldRead.events)
      return effective === this.presetId
    } catch {
      return false
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
}
