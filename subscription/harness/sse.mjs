const encoder = new TextEncoder()

export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024
export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024

export class SseError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SseError'
    this.code = code
    if (details.limit !== undefined) this.limit = details.limit
    if (details.actual !== undefined) this.actual = details.actual
    if (details.kind !== undefined) this.kind = details.kind
  }
}

const byteLen = str => (str.length === 0 ? 0 : encoder.encode(str).byteLength)

function positiveCap(value, fallback, name) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`)
  return value
}

export function createSseParser(options = {}) {
  const maxFrameBytes = positiveCap(options.maxFrameBytes, DEFAULT_MAX_FRAME_BYTES, 'maxFrameBytes')
  const maxBufferBytes = positiveCap(options.maxBufferBytes, DEFAULT_MAX_BUFFER_BYTES, 'maxBufferBytes')
  let decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })
  let started = false, pendingCr = false, lineBuf = '', lineBytes = 0, frameBytes = 0
  let eventName, frameId, frameRetry, dataLines = [], hasData = false

  function checkCaps() {
    const total = frameBytes + lineBytes
    if (total > maxFrameBytes) {
      throw new SseError('SSE_FRAME_TOO_LARGE', `SSE frame exceeded maxFrameBytes (${total} > ${maxFrameBytes})`, { kind: 'frame', limit: maxFrameBytes, actual: total })
    }
    if (total > maxBufferBytes) {
      throw new SseError('SSE_FRAME_TOO_LARGE', `SSE buffer exceeded maxBufferBytes (${total} > ${maxBufferBytes})`, { kind: 'buffer', limit: maxBufferBytes, actual: total })
    }
  }

  function resetFrame() {
    frameBytes = 0
    eventName = undefined
    frameId = undefined
    frameRetry = undefined
    dataLines = []
    hasData = false
  }

  function handleLine(line, out) {
    if (line.length === 0) {
      if (hasData) out.push({ heartbeat: false, event: eventName, data: dataLines.join('\n'), id: frameId, retry: frameRetry })
      resetFrame()
      return
    }
    if (line.charCodeAt(0) === 58) {
      out.push({ heartbeat: true, comment: line.charCodeAt(1) === 32 ? line.slice(2) : line.slice(1) })
      return
    }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.charCodeAt(0) === 32) value = value.slice(1)
    frameBytes += byteLen(line) + 1
    checkCaps()
    if (field === 'data') { dataLines.push(value); hasData = true }
    else if (field === 'event') eventName = value
    else if (field === 'id' && !value.includes('\0')) frameId = value
    else if (field === 'retry' && /^\d+$/.test(value)) frameRetry = Number(value)
  }

  function consumeText(text, out) {
    if (!started && text.length > 0) {
      started = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i)
      if (pendingCr) {
        pendingCr = false
        if (ch === 10) { start = i + 1; continue }
      }
      if (ch === 13 || ch === 10) {
        const piece = text.slice(start, i)
        if (piece.length > 0) {
          lineBytes += byteLen(piece)
          checkCaps()
          lineBuf += piece
        }
        const line = lineBuf
        lineBuf = ''
        lineBytes = 0
        handleLine(line, out)
        if (ch === 13) pendingCr = true
        start = i + 1
      }
    }
    if (start < text.length) {
      const tail = text.slice(start)
      lineBytes += byteLen(tail)
      checkCaps()
      lineBuf += tail
    }
  }

  return {
    push(chunk) {
      const out = []
      const text = typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), { stream: true })
      consumeText(text, out)
      return out
    },
    flush() {
      const out = []
      const tail = decoder.decode()
      if (tail.length > 0) consumeText(tail, out)
      pendingCr = false
      return out
    },
    get hasPending() { return hasData || lineBuf.length > 0 || eventName !== undefined },
    get bufferedBytes() { return frameBytes + lineBytes },
    reset() {
      decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })
      started = false; pendingCr = false; lineBuf = ''; lineBytes = 0
      resetFrame()
    },
  }
}

export function formatSseEvent(event, data, options = {}) {
  let out = ''
  if (event !== undefined && event !== '') {
    if (/[\r\n]/.test(event)) throw new SseError('SSE_INVALID_HEADER', 'SSE event name cannot contain CR or LF')
    out += `event: ${event}\n`
  }
  if (options.id !== undefined) {
    if (/[\r\n\0]/.test(options.id)) throw new SseError('SSE_INVALID_HEADER', 'SSE id cannot contain CR, LF, or NUL')
    out += `id: ${options.id}\n`
  }
  if (options.retry !== undefined) {
    if (!Number.isInteger(options.retry) || options.retry < 0) throw new SseError('SSE_INVALID_HEADER', 'SSE retry must be a non-negative integer')
    out += `retry: ${options.retry}\n`
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data)
  for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  return `${out}\n`
}

export function formatSseComment(comment = '') {
  if (/[\r\n]/.test(comment)) throw new SseError('SSE_INVALID_HEADER', 'SSE comment cannot contain CR or LF')
  return comment.length > 0 ? `: ${comment}\n\n` : ':\n\n'
}
