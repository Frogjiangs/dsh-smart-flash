/** Self-contained recorder of unexpected upstream / DSH differences (`differences.json`, max 20).
 *
 * Strict whitelist (b26/diff-v2): a text is kept only when it is a controlled code, a type skeleton from describeShape(),
 * or (for `expected`) a known label or schema path; anything that looks like a key, token, URL, e-mail, path or
 * high-entropy string becomes `[redacted]`, any other free text `[opaque]`. Keys are checked before anything is cut.
 * The fingerprint leaves out lengths (`string(len=N)`, `array(N)`), so a stream whose sizes vary is still one item. */
import { createRequire } from 'node:module'
import { readJsonFile, writeJsonFile } from './files.ts'
import type { DifferenceItem, DifferenceKind } from './contracts.ts'
import { holdsSecret } from './secret-shape.ts'

export type NoteDifference = (kind: DifferenceKind, line: string, expected: string, observed: string) => void

const MAX_ITEMS = 20
const MAX_TEXT = 160
const KINDS = new Set<DifferenceKind>(['unknown_error', 'schema_changed', 'host_api_changed'])
const LINE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/i
const KEY_ID = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,40}$/
const VER_ID = /^[a-zA-Z0-9._-]{1,32}$/
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const anyOf = (parts: readonly string[], flags = ''): RegExp => new RegExp(`^(?:${parts.join('|')})$`, flags)
/** Error codes the rules already handle: never a difference. */
const HANDLED = anyOf([
  'HTTP[_ ](?:401|402|403|408|429|500|502|503|504|520|521|522|523|524|525|526|529|530)', 'RATE_LIMIT(?:ED)?', 'QUOTA(?:_EXCEEDED)?', 'ACCOUNT_QUOTA',
  'INSUFFICIENT_(?:BALANCE|INCLUDED_ALLOWANCE)', 'BILLING', 'PAYMENT_REQUIRED', 'INVALID_CREDENTIAL', 'NOT_CONFIGURED',
  'PROVIDER_(?:NOT_CONFIGURED|REMOVED|CHANGED)', 'MODEL_NOT_CONFIGURED', 'METER_EXPIRED', 'SUBSCRIPTION_ONLY',
  'CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS', 'TIMEOUT', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE',
  'STREAM_CLOSED', 'ABORTED', 'NETWORK', 'CONNECT', 'TRANSPORT', 'REQUEST_HEADERS', 'ECONN[A-Z]+', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_[A-Z0-9_]+', 'ERR_(?:TLS|SSL)_[A-Z0-9_]+', 'SMART_FLASH_LIVE_[A-Z0-9_]+',
])
const CONTROLLED_CODE = anyOf([
  'HTTP[_ ]\\d{3}', '[A-Z][A-Z0-9_]{1,47}', '[a-z][a-z0-9]{1,19}(?:_[a-z0-9]{1,19}){1,3}', '(?:Type|Range|Syntax)Error', 'non-JSON 200',
  'missing(?: \\((?:undefined|null|object|string|number|boolean|symbol|bigint|function)\\))?', '\\[(?:redacted|opaque)\\]',
])
const EXPECTED_LABELS = new Set([
  'known', 'known HTTP', 'known HTTP status', 'known error', 'known error code', 'known StreamChunk',
  'HTTP 200', 'HTTP 200 stream content', 'JSON body',
])
const IDENT = '[a-zA-Z_][a-zA-Z0-9_]{0,31}'
const FIELDS = '\\{[a-zA-Z_][a-zA-Z0-9_,]{0,60}\\}'
const EXPECTED_PATH = anyOf([
  `ctx\\.${IDENT}(?:\\.${IDENT}){0,3}(?: function| -> (?:array|object|${FIELDS}))?`,
  `${IDENT} -> ${FIELDS}`,
  `${IDENT}(?:\\[\\])?(?:\\.(?:${IDENT}(?:\\[\\])?|${FIELDS}))+(?::(?:string|number|boolean|object|array))?`,
])

const safeKey = (raw: string): string => raw.length <= 41 && !holdsSecret(raw) && KEY_ID.test(raw) ? raw : '[redacted]'
const safeLine = (raw: unknown): string => typeof raw === 'string' && LINE_ID.test(raw) && !holdsSecret(raw) ? raw.toLowerCase() : 'unknown'
const safeVer = (raw: unknown, fallback = 'unknown'): string =>
  typeof raw === 'string' && VER_ID.test(raw) && !holdsSecret(raw) ? raw : fallback

/** Whether `s` is exactly a describeShape() skeleton (linear parse, bounded depth and size). */
function isShape(s: string): boolean {
  let i = 0
  const eat = (re: RegExp): string | undefined => {
    const m = re.exec(s.slice(i))
    if (!m) return undefined
    i += m[0].length
    return m[0]
  }
  const parse = (depth: number): boolean => {
    if (depth > 4) return false
    if (eat(/^(?:string(?:\(len=\d{1,12}\))?|number|boolean|null|undefined|function|symbol|bigint)(?=$|[,}\]])/)) return true
    if (eat(/^array\(\d{1,12}\)/)) {
      if (s[i] !== '[') return true
      i++
      return parse(depth + 1) && s[i++] === ']'
    }
    if (s[i] === '[') {
      i++
      if (s[i] === ']') return i++, true
      return parse(depth + 1) && s[i++] === ']'
    }
    const named = eat(/^object/)
    if (s[i] !== '{') return Boolean(named)
    i++
    if (s[i] === '}') return i++, true
    for (let n = 0; n < 24; n++) {
      if (eat(/^\.\.\./)) return s[i++] === '}'
      const key = eat(/^(?:\[redacted\]|[a-zA-Z_][a-zA-Z0-9_.-]{0,40})/)
      if (!key || (key !== '[redacted]' && holdsSecret(key))) return false
      if (s[i] === ':') {
        i++
        if (!parse(depth + 1)) return false
      }
      if (s[i] === '}') return i++, true
      if (s[i++] !== ',') return false
    }
    return false
  }
  return s.length > 0 && s.length <= MAX_TEXT && parse(0) && i === s.length
}

function whitelistText(raw: string, allowExpected: boolean): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return ''
  if (holdsSecret(s.slice(0, 2048))) return '[redacted]'
  if (s.length > MAX_TEXT) return '[opaque]'
  if (CONTROLLED_CODE.test(s) || isShape(s)) return s
  return allowExpected && (EXPECTED_LABELS.has(s) || EXPECTED_PATH.test(s)) ? s : '[opaque]'
}

/** Field names and value types only, never a value; at most two levels and 160 characters. */
export function describeShape(value: unknown, depth = 0): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return `string(len=${value.length})`
  if (Array.isArray(value)) {
    return depth >= 2 || !value.length ? `array(${value.length})` : `array(${value.length})[${describeShape(value[0], depth + 1)}]`
  }
  if (typeof value !== 'object') return typeof value
  if (depth >= 2) return 'object'
  const rec = value as Record<string, unknown>
  const budget = depth === 0 ? MAX_TEXT : 96
  const parts: string[] = []
  let len = 8
  for (const k of Object.keys(rec).sort().slice(0, 12)) {
    const part = `${safeKey(k)}:${describeShape(rec[k], depth + 1)}`
    if (parts.length && len + part.length + 5 > budget) {
      parts.push('...')
      break
    }
    parts.push(part)
    len += part.length + 1
  }
  return `object{${parts.join(',')}}`
}

/** The same difference whatever the sizes of this occurrence: lengths are volatile, the shape is not. */
const stable = (text: string): string => text.replace(/\(len=\d+\)/g, '').replace(/array\(\d+\)/g, 'array')
const fingerprintOf = (kind: DifferenceKind, line: string, expected: string, observed: string): string =>
  `${kind}:${line}:${stable(expected).slice(0, 48)}:${stable(observed).slice(0, 48)}`

export function detectDshVersion(): string {
  try {
    return safeVer((createRequire(import.meta.url)('@deepseek-ai/dsh-llm/package.json') as { version?: unknown }).version)
  } catch {
    return 'unknown'
  }
}

/** A stored item read back, cleaned again (a file an older build wrote may hold anything). */
function cleanItem(raw: unknown, pluginVersion: string, fallbackDsh: string): DifferenceItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const kind = r.kind as DifferenceKind
  if (!KINDS.has(kind) || typeof r.count !== 'number' || !Number.isFinite(r.count) || r.count < 1) return undefined
  const line = safeLine(r.line)
  const expected = whitelistText(String(r.expected ?? ''), true)
  const observed = whitelistText(String(r.observed ?? ''), false)
  if (!observed) return undefined
  const firstSeenAt = typeof r.firstSeenAt === 'string' && ISO_TS.test(r.firstSeenAt) ? r.firstSeenAt : new Date(0).toISOString()
  const lastSeenAt = typeof r.lastSeenAt === 'string' && ISO_TS.test(r.lastSeenAt) ? r.lastSeenAt : firstSeenAt
  return {
    fingerprint: fingerprintOf(kind, line, expected, observed), kind, line, expected, observed, count: Math.floor(r.count),
    firstSeenAt, lastSeenAt, pluginVersion, dshVersion: safeVer(r.dshVersion, fallbackDsh), status: r.status === 'seen' ? 'seen' : 'unread',
  }
}

export function createDifferences(opts: { file: string; pluginVersion: string; dshVersion?: string; now?: () => number }) {
  const { file, pluginVersion, dshVersion = detectDshVersion(), now = Date.now } = opts
  const safeDsh = safeVer(dshVersion)
  let savedAt = -Infinity
  const read = () => readJsonFile(file) as { schemaVersion?: unknown; pluginVersion?: unknown; items?: unknown } | undefined
  const newer = (p: ReturnType<typeof read>) => typeof p?.schemaVersion === 'number' && p.schemaVersion > 1
  let items: DifferenceItem[] = []
  const save = () => {
    savedAt = now()
    if (newer(read())) return
    writeJsonFile(file, { schemaVersion: 1, pluginVersion, dshVersion: safeDsh, items }, 2)
  }
  try {
    const p = read()
    if (p && !newer(p) && p.pluginVersion !== pluginVersion) save()
    else if (!newer(p) && Array.isArray(p?.items)) {
      items = p.items.map(i => cleanItem(i, pluginVersion, safeDsh)).filter((i): i is DifferenceItem => i !== undefined).slice(0, MAX_ITEMS)
      if (JSON.stringify(items) !== JSON.stringify(p.items)) save()
    }
  } catch { /* absent or corrupt */ }
  const note: NoteDifference = (kind, line, expected, observed) => {
    if (!KINDS.has(kind)) return
    const cLine = safeLine(line)
    const cExp = whitelistText(expected, true)
    const cObs = whitelistText(observed, false)
    if (!cObs || (kind === 'unknown_error' && HANDLED.test(cObs.toUpperCase()))) return
    const fp = fingerprintOf(kind, cLine, cExp, cObs)
    const iso = new Date(now()).toISOString()
    const hit = items.find(i => i.fingerprint === fp)
    if (hit) {
      hit.count++
      hit.lastSeenAt = iso
      hit.expected = cExp
      hit.observed = cObs
      hit.dshVersion = safeDsh
    } else {
      if (items.length >= MAX_ITEMS) items.splice(Math.max(0, items.findIndex(i => i.status === 'seen')), 1)
      items.push({
        fingerprint: fp, kind, line: cLine, expected: cExp, observed: cObs, count: 1,
        firstSeenAt: iso, lastSeenAt: iso, pluginVersion, dshVersion: safeDsh, status: 'unread',
      })
    }
    // A repeat is written at most once a second (a new item, or one reaching the 3-hit alert, at once): a difference
    // noted on every streamed chunk must not write the file on the Host thread for each.
    const since = now() - savedAt
    if (!hit || hit.count === 3 || !(since >= 0 && since < 1_000)) save()
  }
  const unread = () => items
    .filter(i => i.status === 'unread' && i.count >= (i.kind === 'host_api_changed' ? 1 : 3))
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .map(i => ({ ...i }))
  const markSeen = (fps?: readonly string[]) => {
    const set = fps ? new Set(fps) : undefined
    let changed = false
    for (const i of items) {
      if (i.status === 'unread' && (!set || set.has(i.fingerprint))) {
        i.status = 'seen'
        changed = true
      }
    }
    if (changed) save()
  }
  return { note, list: () => items.map(i => ({ ...i })), unread, markSeen }
}

const REQUIRED_APIS: readonly (readonly [string, string?])[] = [
  ['llm', 'registerAdapter'], ['llm', 'prepareCall'], ['llm', 'resolveModelInfo'], ['llm', 'listConfigurableProviders'],
  ['settings', 'describe'], ['credentials', 'resolve'],
  ['sessions', 'get'], ['on'],
]
export function checkHostApis(ctx: unknown, note: NoteDifference): void {
  const root = ctx as Record<string, Record<string, unknown> | undefined>
  for (const [svc, fn] of REQUIRED_APIS) {
    const val = fn ? root?.[svc]?.[fn] : root?.[svc]
    if (typeof val !== 'function') note('host_api_changed', 'dsh', `ctx.${fn ? `${svc}.${fn}` : svc}`, `missing (${typeof val})`)
  }
}
