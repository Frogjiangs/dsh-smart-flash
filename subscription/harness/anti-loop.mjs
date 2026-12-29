export const DEFAULT_MAX_HOPS = 1
export const ABSOLUTE_MAX_HOPS = 16
export const MAX_TRACE_LENGTH = 64
export const PEER_ENVELOPE_KEYS = Object.freeze([
  'originId', 'rootJobId', 'parentJobId', 'edgeId', 'trace',
  'hop', 'maxHops', 'grantId', 'generation', 'workspaceRef', 'deadline',
])

const ALLOWED_KEYS = new Set(PEER_ENVELOPE_KEYS)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PEER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export const isValidPeerId = value =>
  typeof value === 'string' && PEER_ID_PATTERN.test(value) && !value.includes('..') && !FORBIDDEN_KEYS.has(value)

const isPosInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
const isNonNegInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function reject(code) {
  throw Object.assign(new Error(code), { code })
}

function validPath(path) {
  if (!Array.isArray(path)) return false
  for (const instance of path) if (!isValidPeerId(instance)) return false
  return true
}

// This path belongs to a single physical inference call, independent of the Bridge task tree.
function checkRouter(physical) {
  if (physical === undefined) return
  if (!isValidPeerId(physical?.routerId) || !validPath(physical.visitedRouterIds)) reject('INVALID_ROUTER')
  if (physical.visitedRouterIds.includes(physical.routerId)) reject('BRIDGE_LOOP')
}

export function validatePeerEnvelope(value, context) {
  if (!context || typeof context !== 'object') reject('INVALID_ENVELOPE')
  const { senderId, receiverId, grant, localMax = DEFAULT_MAX_HOPS, nowMs = Date.now(), physical } = context
  if (!isValidPeerId(senderId) || !isValidPeerId(receiverId) ||
      !isNonNegInt(localMax) || localMax > ABSOLUTE_MAX_HOPS || !isNonNegInt(nowMs)) {
    reject('INVALID_ENVELOPE')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('INVALID_ENVELOPE')
  const keys = Object.keys(value)
  if (keys.length !== PEER_ENVELOPE_KEYS.length) reject('INVALID_ENVELOPE')
  for (const key of keys) if (!ALLOWED_KEYS.has(key) || !Object.hasOwn(value, key)) reject('INVALID_ENVELOPE')
  for (const key of PEER_ENVELOPE_KEYS) if (!Object.hasOwn(value, key)) reject('INVALID_ENVELOPE')

  const { originId, rootJobId, parentJobId, edgeId, trace, hop, maxHops,
    grantId, generation, workspaceRef, deadline } = value
  if (![originId, rootJobId, parentJobId, edgeId, grantId, workspaceRef].every(isValidPeerId) ||
      !isPosInt(hop) || hop > MAX_TRACE_LENGTH || !isPosInt(maxHops) || maxHops > ABSOLUTE_MAX_HOPS ||
      !isPosInt(generation) || !isPosInt(deadline) ||
      !Array.isArray(trace) || trace.length === 0 || trace.length > MAX_TRACE_LENGTH || !validPath(trace)) {
    reject('INVALID_ENVELOPE')
  }

  // Anti-spoofing: exact order aligned with Bridge peer-envelope.ts.
  if (trace[0] !== originId) reject('ENVELOPE_ORIGIN_MISMATCH')
  if (trace[trace.length - 1] !== senderId) reject('ENVELOPE_SENDER_MISMATCH')
  if (hop !== trace.length) reject('ENVELOPE_HOP_MISMATCH')

  // Reject loops strictly BEFORE hop limits and expiry.
  const seen = new Set()
  for (const nodeId of trace) {
    if (seen.has(nodeId)) reject('BRIDGE_LOOP')
    seen.add(nodeId)
  }
  if (seen.has(receiverId) || senderId === receiverId) reject('BRIDGE_LOOP')
  checkRouter(physical)

  if (hop > Math.min(localMax, maxHops)) reject('HOP_LIMIT')
  if (deadline <= nowMs) reject('ENVELOPE_EXPIRED')

  // Local grant verification (distinct from task expiry).
  if (!grant || typeof grant !== 'object' || grant.grantId !== grantId || grant.generation !== generation ||
      grant.workspaceRef !== workspaceRef || !isPosInt(grant.deadline) ||
      grant.deadline <= nowMs || deadline > grant.deadline) {
    reject('INVALID_GRANT')
  }

  return Object.freeze({
    originId, rootJobId, parentJobId, edgeId, trace: Object.freeze([...trace]),
    hop, maxHops, grantId, generation, workspaceRef, deadline,
  })
}

// Accept only a direct ingress. Never turn public headers into trusted peer or router state.
export function validateGatewayHop(rawHeaders, physical) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) reject('INVALID_HEADERS')
  let hop, outputSeen = false
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    const value = rawHeaders[i + 1]
    if (typeof name !== 'string' || !/^[!#$%&'*+.^_\x60|~a-zA-Z0-9-]+$/.test(name) ||
        typeof value !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) reject('INVALID_HEADERS')
    const key = name.toLowerCase()
    if (key === 'x-smart-flash-hop') {
      if (hop !== undefined) reject('INVALID_HOP')
      hop = value
    } else if (key === 'x-smart-flash-max-output-tokens') {
      if (outputSeen || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) reject('INVALID_HEADERS')
      outputSeen = true
    } else if (key.startsWith('x-smart-flash-') && key !== 'x-smart-flash-session') {
      reject('INVALID_TRACE')
    }
  }
  if (hop !== undefined && hop !== '0') {
    if (/^[1-9][0-9]*$/.test(hop)) reject('BRIDGE_LOOP')
    reject('INVALID_HOP')
  }
  checkRouter(physical)
  return 0
}

export { validatePeerEnvelope as verifyPeerEnvelope }

/** Bridge peers may distinguish these failures. Local envelope validation keeps its v1 code. */
export const BRIDGE_GRANT_ERROR_CODES = Object.freeze([
  'GRANT_UNAUTHORIZED', 'GRANT_REVOKED', 'GENERATION_MISMATCH', 'WORKSPACE_FORBIDDEN',
])

export function normalizeGrantErrorCode(code) {
  if (code === 'INVALID_GRANT' || BRIDGE_GRANT_ERROR_CODES.includes(code)) return 'INVALID_GRANT'
}
