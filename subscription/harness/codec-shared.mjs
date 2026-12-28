const fields = new Map([
  ['text', ['text']], ['refusal', ['text']], ['call', ['args']], ['reasoning', ['thinking', 'signature']],
])

export function mergeUsage(previous, update) {
  const usage = { ...previous }
  for (const [field, value] of Object.entries(update)) if (value !== undefined) usage[field] = value
  return usage
}

// Canonical input excludes both cache reads and writes. Neither implies a known input count.
export function totalInput(usage) {
  if (usage.input !== undefined) return usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
}

function initialArgs(value, fail) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Object.keys(value).length === 0) return ''
    try { return JSON.stringify(value) } catch { /* invalid JSON value */ }
  }
  fail('INVALID_TOOL_ARGUMENTS', 'Expected a JSON object or argument fragment')
}

function parseArgs(args, fail) {
  try {
    const input = JSON.parse(args)
    if (input && typeof input === 'object' && !Array.isArray(input)) return input
  } catch { /* incomplete JSON */ }
  fail?.('INVALID_TOOL_ARGUMENTS', 'Expected complete JSON object arguments')
}

// Validate the entire incoming event before emitting anything, including implicit closes at finish.
export function createCodecStream(CodecError, encode) {
  const blocks = new Map()
  let seen = false, finished = false, error, usage
  const fail = (code, message) => { throw new CodecError(code, message, 502) }

  function active(index) {
    const state = blocks.get(index)
    if (!state) fail('UNKNOWN_BLOCK', `Block ${index} was never opened`)
    if (state.closed) fail('CLOSED_BLOCK', `Block ${index} is already closed`)
    return state
  }

  function close(index, events, truncated = false) {
    const state = active(index)
    state.closed = true
    const event = { kind: 'close', index }
    if (state.kind === 'call') {
      if (state.placeholder && !state.args) {
        state.args = '{}'
        events.push({ kind: 'delta', field: 'args', index, data: state.args })
      }
      const input = parseArgs(state.args, truncated ? undefined : fail)
      if (input !== undefined) event.input = input
    }
    events.push(event)
  }

  function normalize(event) {
    const { kind, index, block } = event
    if (kind === 'start') {
      if (seen) fail('DUPLICATE_START', 'Start must be the first event')
    } else if (kind === 'open') {
      if (!Number.isSafeInteger(index) || index < 0 || !fields.has(block?.kind)) fail('INVALID_BLOCK', 'Invalid block index or kind')
      if (blocks.has(index)) fail('DUPLICATE_OPEN', `Block ${index} was already opened`)
      const state = { kind: block.kind, closed: false }
      blocks.set(index, state)
      if (block.kind === 'call') {
        if (![block.id, block.name].every(v => typeof v === 'string' && v.trim())) fail('INVALID_TOOL_CALL', 'Tool call requires id and name')
        state.args = initialArgs(block.value, fail)
        state.placeholder = typeof block.value === 'object' && state.args === ''
        return [{ ...event, block: { ...block, value: state.args } }]
      }
    } else if (kind === 'delta') {
      const state = active(index)
      if (!fields.get(state.kind).includes(event.field) || typeof event.data !== 'string') {
        fail('INVALID_DELTA', `Invalid ${event.field} delta for ${state.kind} block ${index}`)
      }
      if (event.field === 'args') state.args += event.data
    } else if (kind === 'close') {
      const events = []
      close(index, events)
      return events
    } else if (kind === 'usage') {
      usage = mergeUsage(usage, event.usage)
      return [{ kind, usage }]
    } else if (kind === 'finish') {
      const events = []
      const truncated = event.reason === 'length'
      for (const [i, state] of blocks) if (!state.closed) close(i, events, truncated)
      events.push(event)
      return events
    } else if (kind === 'error') {
      throw new CodecError(event.code, `Upstream stream error: ${event.code}`, event.status ?? 502)
    } else fail('INVALID_EVENT', 'Unknown stream event')
    return [event]
  }

  return {
    push(event) {
      if (error) return []
      if (finished) fail('DUPLICATE_FINISH', 'Received event after terminal finish')
      let events
      try {
        events = normalize(event)
        seen = true
        finished = event.kind === 'finish'
      } catch (err) {
        if (!(err instanceof CodecError)) throw err
        error = err
        finished = true
        events = [{ kind: 'error', code: err.code }]
      }
      return events.flatMap(encode)
    },
    get finished() { return finished },
    get error() { return error },
  }
}

export function aggregateStream(events, encoder, CodecError) {
  for (const event of events) {
    encoder.push(event)
    if (encoder.error) throw encoder.error
  }
  if (!encoder.finished || !encoder.finalResponse) throw new CodecError('PREMATURE_EOF', 'Stream ended before terminal finish', 502)
  return encoder.finalResponse
}
