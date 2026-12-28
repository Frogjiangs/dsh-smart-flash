import type { PeerEnvelope } from './harness-port.js'

export declare const DEFAULT_MAX_HOPS: 1
export declare const ABSOLUTE_MAX_HOPS: 16
export declare const MAX_TRACE_LENGTH: 64
export declare const PEER_ENVELOPE_KEYS: readonly (keyof PeerEnvelope)[]

/** Pass the trusted route history when continuing an existing physical call. */
export type PhysicalCall = Readonly<{ routerId: string, visitedRouterIds: readonly string[] }>
export type PeerContext = Readonly<{
  senderId: string
  receiverId: string
  grant: Pick<PeerEnvelope, 'grantId' | 'generation' | 'workspaceRef' | 'deadline'>
  localMax?: number
  nowMs?: number
  physical?: PhysicalCall
}>
export type PeerEnvelopeErrorCode =
  | 'INVALID_ENVELOPE'
  | 'ENVELOPE_ORIGIN_MISMATCH'
  | 'ENVELOPE_SENDER_MISMATCH'
  | 'ENVELOPE_HOP_MISMATCH'
  | 'BRIDGE_LOOP'
  | 'HOP_LIMIT'
  | 'ENVELOPE_EXPIRED'
export type LoopErrorCode =
  | PeerEnvelopeErrorCode
  | 'INVALID_GRANT'
  | 'INVALID_ROUTER'
  | 'INVALID_HEADERS'
  | 'INVALID_HOP'
  | 'INVALID_TRACE'

export function isValidPeerId(value: unknown): value is string
/** Returns a frozen snapshot. Invalid requests throw an Error with a stable code. */
export function validatePeerEnvelope(value: unknown, context: PeerContext): PeerEnvelope
/** Use unmerged IncomingMessage.rawHeaders. */
export function validateGatewayHop(rawHeaders: readonly string[], physical?: PhysicalCall): 0

export { validatePeerEnvelope as verifyPeerEnvelope }

export declare const BRIDGE_GRANT_ERROR_CODES: readonly [
  'GRANT_UNAUTHORIZED', 'GRANT_REVOKED', 'GENERATION_MISMATCH', 'WORKSPACE_FORBIDDEN',
]
export type BridgeGrantErrorCode = typeof BRIDGE_GRANT_ERROR_CODES[number]
/** Collapse Bridge grant errors to INVALID_GRANT. Other error domains return undefined. */
export function normalizeGrantErrorCode(code: BridgeGrantErrorCode | 'INVALID_GRANT'): 'INVALID_GRANT'
export function normalizeGrantErrorCode(code: unknown): 'INVALID_GRANT' | undefined
