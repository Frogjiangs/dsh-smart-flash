import { parseStrictIsoTimestamp, parseUnixMs } from './window.mjs'

// Command Code and Synthetic also send numeric Unix seconds or milliseconds.
export function normalizeResetIso(value) {
  const ms = Number.isSafeInteger(value)
    ? parseUnixMs(value < 1e12 ? value * 1000 : value)
    : parseStrictIsoTimestamp(value)
  if (ms !== undefined) return new Date(ms).toISOString()
}

export function isWindowExpired(window, now = Date.now()) {
  const ms = parseStrictIsoTimestamp(window?.resetsAt)
  return ms !== undefined && ms <= now
}
