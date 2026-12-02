/**
 * Single host compatibility boundary between dsh-plugin-claude-agent and
 * DeepSeek Harness (`v0.2.3-alpha.3` / React 19.3 primary target).
 * Follows ADR-005: uses runtime Capability Detection instead of scattered version checks.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import type { CredentialProvider, CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { UserQuestionService } from '@deepseek-ai/dsh-user-questions'

export type DshCompatLevel = 'full-0.2.3' | 'compat-0.2.2' | 'minimal-headless' | 'incompatible'

export interface HostCapabilities {
  readonly hasAgents: boolean
  readonly hasSessions: boolean
  readonly hasSessionProjections: boolean
  readonly hasSessionPersistence: boolean
  readonly hasAgentPresets: boolean
  readonly hasCredentials: boolean
  readonly hasStorageDomain: boolean
  readonly hasApproval: boolean
  readonly hasUserQuestions: boolean
  readonly hasWebServer: boolean
  readonly hasLlm: boolean
  readonly compatLevel: DshCompatLevel
  readonly missingRequired: readonly string[]
}

interface OptionalServices {
  readonly agents?: AgentRegistry
  readonly sessions?: SessionStore
  readonly sessionProjections?: SessionProjectionRegistry
  readonly sessionPersistence?: SessionPersistence
  readonly agentPresets?: AgentPresetRegistry
  readonly credentials?: CredentialProvider
  readonly storageDomain?: DomainFacility
  readonly approval?: unknown
  readonly userQuestions?: UserQuestionService
  readonly webServer?: unknown
  readonly llm?: unknown
}

function getOptionalService<K extends keyof OptionalServices>(
  ctx: Context,
  name: K,
): OptionalServices[K] | undefined {
  return (ctx as unknown as { get(key: string): unknown }).get(name) as
    | OptionalServices[K]
    | undefined
}

/**
 * Inspect live Cordis context capabilities without depending on version strings
 * or unverified internal APIs.
 */
export function detectHostCapabilities(ctx: Context): HostCapabilities {
  const hasAgents = getOptionalService(ctx, 'agents') !== undefined
  const hasSessions = getOptionalService(ctx, 'sessions') !== undefined
  const hasSessionProjections = getOptionalService(ctx, 'sessionProjections') !== undefined
  const hasSessionPersistence = getOptionalService(ctx, 'sessionPersistence') !== undefined
  const hasAgentPresets = getOptionalService(ctx, 'agentPresets') !== undefined
  const hasCredentials = getOptionalService(ctx, 'credentials') !== undefined
  const hasStorageDomain = getOptionalService(ctx, 'storageDomain') !== undefined
  const hasApproval = getOptionalService(ctx, 'approval') !== undefined
  const hasUserQuestions = getOptionalService(ctx, 'userQuestions') !== undefined
  const hasWebServer = getOptionalService(ctx, 'webServer') !== undefined
  const hasLlm = getOptionalService(ctx, 'llm') !== undefined

  const missingRequired: string[] = []
  if (!hasAgents) missingRequired.push('agents')
  if (!hasSessions) missingRequired.push('sessions')
  if (!hasSessionProjections) missingRequired.push('sessionProjections')

  let compatLevel: DshCompatLevel
  if (missingRequired.length > 0) {
    compatLevel = 'incompatible'
  } else if (hasCredentials && hasStorageDomain && hasUserQuestions && hasWebServer) {
    compatLevel = 'full-0.2.3'
  } else if (hasCredentials && hasUserQuestions) {
    compatLevel = 'compat-0.2.2'
  } else {
    compatLevel = 'minimal-headless'
  }

  return {
    hasAgents,
    hasSessions,
    hasSessionProjections,
    hasSessionPersistence,
    hasAgentPresets,
    hasCredentials,
    hasStorageDomain,
    hasApproval,
    hasUserQuestions,
    hasWebServer,
    hasLlm,
    compatLevel,
    missingRequired,
  }
}

/**
 * Version-safe facade over DSH Host services.
 * Avoids helpers introduced only in 0.2.3-alpha.2 (such as `resolveCredentialRef`)
 * so the same adapter works cleanly against both 0.2.3-alpha.2 and 0.2.2-rc.5.
 */
export class DshCompatibilityAdapter {
  private readonly ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  capabilities(): HostCapabilities {
    return detectHostCapabilities(this.ctx)
  }

  getAgents(): AgentRegistry | undefined {
    return getOptionalService(this.ctx, 'agents')
  }

  getSessions(): SessionStore | undefined {
    return getOptionalService(this.ctx, 'sessions')
  }

  getSessionProjections(): SessionProjectionRegistry | undefined {
    return getOptionalService(this.ctx, 'sessionProjections')
  }

  getSessionPersistence(): SessionPersistence | undefined {
    return getOptionalService(this.ctx, 'sessionPersistence')
  }

  getAgentPresets(): AgentPresetRegistry | undefined {
    return getOptionalService(this.ctx, 'agentPresets')
  }

  getCredentials(): CredentialProvider | undefined {
    return getOptionalService(this.ctx, 'credentials')
  }

  getStorageDomain(): DomainFacility | undefined {
    return getOptionalService(this.ctx, 'storageDomain')
  }

  getUserQuestions(): UserQuestionService | undefined {
    return getOptionalService(this.ctx, 'userQuestions')
  }

  getWebServer(): unknown {
    return getOptionalService(this.ctx, 'webServer')
  }

  /**
   * Resolve a credential reference using only the stable `ctx.credentials.resolve()`
   * contract shared across DSH v0.2.2-rc.5 and v0.2.3-alpha.2.
   */
  async resolveCredentialValue(ref: CredentialRef): Promise<string | undefined> {
    const credentials = this.getCredentials()
    if (credentials === undefined) return undefined
    const resolved = await credentials.resolve(ref)
    if (resolved === undefined || resolved.value.length === 0) return undefined
    return resolved.value
  }

  /**
   * Read the effective agentPreset for a live Session, preferring the durable
   * projection registered by `agentPresets` and falling back to SessionHeader.
   */
  resolvePresetForSession(session: Session): string | null {
    const presets = this.getAgentPresets()
    if (presets !== undefined) {
      const projected = presets.presetForSession(session)
      if (projected !== null) return projected
    }
    const headerPreset = (session.header as { agentPreset?: string }).agentPreset
    return typeof headerPreset === 'string' && headerPreset.length > 0 ? headerPreset : null
  }
}
