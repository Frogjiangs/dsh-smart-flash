import type { Binding, Turn, Wire } from './harness-port.js'
import type { InboundHeaders } from './loopback-security.js'

export type AffinityScope = Readonly<{ ownerId: string, grantId: string, clientId: string }>
export type CacheTarget = Pick<Binding, 'provider' | 'model' | 'revision'> &
  Readonly<{ cacheDomain: string, wire: Wire }>
export type SessionMetadata = Readonly<{ user_id?: unknown }>
export type AffinityInput = Readonly<{
  scope: AffinityScope
  headers: InboundHeaders
  metadata?: SessionMetadata
  turn: Pick<Turn, 'messages' | 'tools'>
}>
type Hint<K extends string> = Readonly<{
  kind: K, key: string,
  /** One line of requests that read the same cached text: the main chat, one subagent, or a helper of the same session. */
  branch: string, sessionIdentity: false, warmupEligible: false, sharedGrants: false
}>
export type SessionHint = Hint<'session-hint'>
export type SoftPrefix = Hint<'soft-prefix'>
export interface SessionAffinity {
  resolve(input: AffinityInput): SessionHint | SoftPrefix
  /** The profile may use one opaque value. Soft hints are local to ranking. */
  outbound(hint: SessionHint, target: CacheTarget): Readonly<{ prompt_cache_key: string, sessionHeader: string }>
}
export const affinityHeaders: readonly string[]
export function extractSessionKey(headers: InboundHeaders, metadata?: SessionMetadata): string | undefined
/** Supply the persistent pool key (at least 32 bytes), independent of listener credentials. */
export function createSessionAffinity(poolSecret: Uint8Array): SessionAffinity
