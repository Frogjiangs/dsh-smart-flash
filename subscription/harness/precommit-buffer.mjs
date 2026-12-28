import { mergeUsage } from './codec-shared.mjs'

const encoder = new TextEncoder()

export const DEFAULT_MAX_PRECOMMIT_EVENTS = 256
export const DEFAULT_MAX_PRECOMMIT_BYTES = 256 * 1024

const TRANSIENT_CODES = new Set([
  'RATE_LIMITED', 'OVERLOADED', 'SERVER_OVERLOADED', 'CAPACITY_EXHAUSTED',
  'STREAM_CLOSED', 'UPSTREAM_RESET', 'TIMEOUT', 'ETIMEDOUT', 'ECONNRESET',
])
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529])

export class PrecommitBufferError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'PrecommitBufferError'
    this.code = code
    if (details.limit !== undefined) this.limit = details.limit
    if (details.actual !== undefined) this.actual = details.actual
  }
}

export function hasBilledUsage(usage) {
  if (!usage || typeof usage !== 'object') return false
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
    const n = usage[key]
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return true
  }
  return false
}

function hasNonEmptyReasoning(value) {
  if (typeof value === 'string') return value.length > 0
  if (!value || typeof value !== 'object') return false
  for (const k of ['thinking', 'signature', 'data', 'encrypted_content']) {
    if (typeof value[k] === 'string' && value[k].length > 0) return true
  }
  return Array.isArray(value.summary) && value.summary.some(
    s => (typeof s === 'string' && s.length > 0) || (s && typeof s === 'object' && typeof s.text === 'string' && s.text.length > 0),
  )
}

export function isCommittingEvent(event) {
  if (!event || typeof event !== 'object') return false
  if (event.kind === 'delta') return typeof event.data === 'string' && event.data.length > 0
  if (event.kind === 'finish') return true
  if (event.kind !== 'open' || !event.block) return false
  const { kind, value } = event.block
  if (kind === 'call') return true
  if (kind === 'text' || kind === 'refusal') return typeof value === 'string' && value.length > 0
  if (kind === 'reasoning') return hasNonEmptyReasoning(value)
  if (kind === 'image' || kind === 'result') return value !== null && value !== undefined && value !== ''
  return false
}

function positiveCap(value, fallback, name) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`)
  return value
}

export function createPrecommitBuffer(options = {}) {
  const maxEvents = positiveCap(options.maxEvents, DEFAULT_MAX_PRECOMMIT_EVENTS, 'maxEvents')
  const maxBytes = positiveCap(options.maxBytes, DEFAULT_MAX_PRECOMMIT_BYTES, 'maxBytes')
  const onAbort = typeof options.onAbort === 'function' ? options.onAbort : undefined
  let outputCommitted = false, billedUsage = false, aborted = false, latestUsage, bufferedBytes = 0
  const pending = []

  function canSilentFailover(error) {
    if (outputCommitted || aborted || billedUsage || !error || error.charged || error.aborted) return false
    if (error.status !== undefined && !TRANSIENT_STATUSES.has(error.status)) return false
    return error.code === undefined ? error.status !== undefined : TRANSIENT_CODES.has(error.code)
  }

  const stateResult = (events, justCommitted, canFailover, dropped = false) => ({
    committed: outputCommitted,
    justCommitted,
    billedUsage,
    events,
    bufferedCount: pending.length,
    bufferedBytes,
    canFailover,
    dropped,
  })

  return {
    get outputCommitted() { return outputCommitted },
    get billedUsage() { return billedUsage },
    get aborted() { return aborted },
    get bufferedCount() { return pending.length },
    get bufferedBytes() { return bufferedBytes },
    get latestUsage() { return latestUsage },
    canSilentFailover,
    push(event) {
      if (aborted) return stateResult([], false, false, true)
      if (event.kind === 'usage') {
        latestUsage = mergeUsage(latestUsage, event.usage)
        if (hasBilledUsage(event.usage)) billedUsage = true
      } else if (event.kind === 'error' && event.charged === true) {
        billedUsage = true
      }
      if (outputCommitted) return stateResult([event], false, false)
      if (event.kind === 'error') return stateResult([], false, canSilentFailover(event))
      if (isCommittingEvent(event)) {
        outputCommitted = true
        const flushed = pending.splice(0, pending.length)
        bufferedBytes = 0
        flushed.push(event)
        return stateResult(flushed, true, false)
      }
      const size = encoder.encode(JSON.stringify(event)).byteLength
      if (pending.length + 1 > maxEvents) {
        throw new PrecommitBufferError('PRECOMMIT_BUFFER_OVERFLOW', `Pre-commit buffer exceeded maxEvents (${pending.length + 1} > ${maxEvents})`, { limit: maxEvents, actual: pending.length + 1 })
      }
      if (bufferedBytes + size > maxBytes) {
        throw new PrecommitBufferError('PRECOMMIT_BUFFER_OVERFLOW', `Pre-commit buffer exceeded maxBytes (${bufferedBytes + size} > ${maxBytes})`, { limit: maxBytes, actual: bufferedBytes + size })
      }
      pending.push(event)
      bufferedBytes += size
      return stateResult([], false, false)
    },
    abortAndDiscard(reason) {
      const discardedCount = pending.length, discardedBytes = bufferedBytes
      pending.length = 0
      bufferedBytes = 0
      const wasAborted = aborted
      aborted = true
      if (!wasAborted && onAbort) onAbort(reason)
      return { discardedCount, discardedBytes, committed: outputCommitted, hadBilledUsage: billedUsage }
    },
  }
}
