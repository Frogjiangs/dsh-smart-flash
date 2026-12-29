/** Local run log (next.md #38): one JSONL line per request step and per switch (`scripts/log-summary.mjs` reads it).
 * Kept: times, counts, token numbers, closed codes, line/account ids, owner's names, and an irreversible session hash.
 * Never kept: conversations, prompts, tool arguments, keys/tokens, URLs, local paths, or high-entropy strings.
 * Bounded on every side; heals NUL/truncated tail lines before first append; transient stat errors never unlink logs. */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { LINE_REASONS } from './failures.ts'
import { OFFICIAL_BALANCE_ROUTE, RUN_LOG_KNOWN_WORDS } from './profiles/builtin.ts'
import { hideSecrets, holdsKey } from './secret-shape.ts'
import { TIMEOUT, waitFor } from './wait-for.ts'

export const LOG_MAX_TOTAL_BYTES = 64 * 1024 * 1024
export const LOG_KEEP_DAYS = 14
export const LOG_MAX_LINE_BYTES = 2048
export const LOG_MERGE_MS = 60_000
export const LOG_FLUSH_MS = 2_000
export const LOG_MAX_PENDING_BYTES = 256 * 1024
export const LOG_MAX_HELD = 64
export const LOG_LINE_CHECK_MS = 10_000
export const LOG_CLOSE_WAIT_MS = 250
export const LOG_DIR = 'logs'
const FILE = /^run-\d{4}-\d{2}-\d{2}\.jsonl$/
export const SESSION_HASH_PREFIX = 'smart-flash/run-log/v1:'
const TAIL_SCAN_BYTES = 64 * 1024

// ------------------------------------------------------------------ redaction

const PLACE = /:\/\/|@|www\.|[a-zA-Z]:[\\/]|\\\\|[a-zA-Z]:[^\s]|[\\/]|(?:^|[\s"'(=:,])\/[^\s/]+|\/[A-Za-z0-9._-]+\/|\.(?:com|net|org|io|ai|cn|dev|app|cloud|sh)\b|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/
const AUTH_HEADER = /(?:^|[\s"'(=:,])(?:x-api-key|api-key|x-auth-token|authorization)\s*[:=]/i
function hasIpv6(s: string): boolean {
  for (const [token] of s.matchAll(/[0-9A-Fa-f:]{2,}/g)) {
    const groups = token.split(':')
    if (groups.length >= 3 && (token.includes('::') || /[A-Fa-f]/.test(token) || groups.filter(Boolean).length >= 4)) return true
  }
  return false
}
const risky = (s: string): boolean =>
  PLACE.test(s) || IPV4.test(s) || hasIpv6(s) || holdsKey(s, 24) || hideSecrets(s) !== s || AUTH_HEADER.test(s)
const NAME_OK = /^[\p{L}\p{N}][\p{L}\p{N} _.\-()（）·+#&'’]*$/u
export function safeText(raw: unknown, max = 40): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return undefined
  if (s.length > 512 || risky(s) || !NAME_OK.test(s)) return '[redacted]'
  return s.length > max ? `${s.slice(0, max)}…` : s
}
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/
export function safeVersion(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  return typeof raw === 'string' && VERSION.test(raw) && !risky(raw) ? raw : '?'
}
const listed = (allowed: ReadonlySet<string>, fallback = '?') => (raw: unknown): string | undefined => {
  if (raw == null) return undefined
  return typeof raw === 'string' && allowed.has(raw) ? raw : fallback
}
export const safeEffort = listed(new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']))
export const safeWho = listed(new Set(['user', 't3', 'bg', 'tool']))
export const safeReason = listed(new Set(LINE_REASONS), '[文本]')
const WORDS: ReadonlySet<string> = new Set([
  ...RUN_LOG_KNOWN_WORDS,
  'auto', 'official', OFFICIAL_BALANCE_ROUTE,
  'fixed', 'balance', 'ratio', 'order', 'balanced', 'full', 'compact', 'none',
  // changePlan：改的是哪一格，绝不写改成了什么。
  'label', 'limit', 'providerRef', 'enabled', 'addKey', 'addProvider', 'remove',
])
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CODE = /^(?:HTTP[_ ]\d{3}|[A-Za-z][A-Za-z0-9_.-]{0,47})$/
function checkedToken(raw: unknown, format: RegExp, fallback?: string): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  return format.test(raw) && !risky(raw) ? raw : fallback
}
export const safeId = (raw: unknown) => checkedToken(raw, ID, '[redacted]')
export const safeCode = (raw: unknown) => checkedToken(raw, CODE, '[redacted]')
export const sessionTag = (id: string): string => createHash('sha256').update(SESSION_HASH_PREFIX + id).digest('hex').slice(0, 10)

const count = (n: unknown): number | undefined => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined

// ------------------------------------------------------------------ time and lines

const p2 = (n: number) => String(n).padStart(2, '0')
const formatDay = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
export const localDay = (ms: number) => formatDay(new Date(ms))
export function localStamp(ms: number): string {
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const a = Math.abs(off)
  return `${formatDay(d)}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
    + `${off >= 0 ? '+' : '-'}${p2(Math.floor(a / 60))}:${p2(a % 60)}`
}
function firstKeptDay(ms: number): string {
  const d = new Date(ms)
  d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - (LOG_KEEP_DAYS - 1))
  return formatDay(d)
}
export const logFileOf = (day: string): string => `run-${day}.jsonl`

type Row = Record<string, unknown>
const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8')
export function fitLine(row: Row): string {
  const clean: Row = {}
  for (const [k, v] of Object.entries(row)) if (v !== undefined && v !== false) clean[k] = v === true ? 1 : v
  const line = JSON.stringify(clean)
  if (bytesOf(line) <= LOG_MAX_LINE_BYTES) return line
  const short: Row = {}
  for (const [k, v] of Object.entries(clean)) short[k] = typeof v === 'string' && v.length > 32 ? `${v.slice(0, 32)}…` : v
  short.cut = 1
  const cut = JSON.stringify(short)
  return bytesOf(cut) <= LOG_MAX_LINE_BYTES ? cut : JSON.stringify({ t: clean.t, k: clean.k, cut: 1 })
}

// ------------------------------------------------------------------ tail self-heal (INV-07a)

function isJsonObjectLine(raw: string): boolean {
  const s = raw.trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return false
  try { const v = JSON.parse(s); return v !== null && typeof v === 'object' && !Array.isArray(v) } catch { return false }
}

/** Read backwards only to the last newline before the damaged tail. Keep the healthy prefix untouched. */
async function healLogTail(file: string): Promise<void> {
  const fh = await open(file, 'r+').catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
  })
  if (!fh) return
  try {
    const { size } = await fh.stat()
    let cut = size
    const chunks: Buffer[] = []
    while (cut > 0) {
      const len = Math.min(cut, TAIL_SCAN_BYTES)
      const buf = Buffer.allocUnsafe(len)
      if ((await fh.read(buf, 0, len, cut - len)).bytesRead !== len) throw Error('Short log read')
      const zero = buf.indexOf(0)
      if (cut === size && zero < 0 && buf[len - 1] === 10) return
      const start = zero === 0 ? 0 : buf.lastIndexOf(10, zero < 0 ? len - 1 : zero - 1) + 1
      chunks.push(buf.subarray(start))
      cut -= len - start
      if (start > 0) break
    }
    if (cut === size) return
    const tail = Buffer.concat(chunks.reverse()).toString('utf8')
    const rows = tail.split(/[\n\0]+/).filter(isJsonObjectLine)
    const kept = Buffer.from(rows.length ? `${rows.join('\n')}\n` : '')
    if ((await fh.stat()).size !== size) throw Error('Log changed during repair')
    if (kept.length && (await fh.write(kept, 0, kept.length, cut)).bytesWritten !== kept.length) {
      throw Error('Short log write')
    }
    await fh.truncate(cut + kept.length)
  } finally {
    await fh.close()
  }
}

// ------------------------------------------------------------------ the log

/** The file operations the log uses, so a test can refuse them. */
export type RunLogFs = {
  mkdir(dir: string): Promise<unknown>
  readdir(dir: string): Promise<string[]>
  size(file: string): Promise<number>
  unlink(file: string): Promise<void>
  append(file: string, data: string): Promise<void>
  heal?(file: string): Promise<void>
}
const nodeFs: RunLogFs = {
  mkdir: dir => mkdir(dir, { recursive: true, mode: 0o700 }),
  readdir: dir => readdir(dir),
  size: async file => (await stat(file)).size,
  unlink: file => unlink(file),
  append: (file, data) => appendFile(file, data, { encoding: 'utf8', mode: 0o600 }),
  heal: healLogTail,
}

export type StepResult = 'ok' | 'fail' | 'cancel' | 'unsent' | 'unknown' | 'noline'
const RESULT: Readonly<Record<string, StepResult>> = { ok: 'ok', refused: 'fail', cancelled: 'cancel', unsent: 'unsent', unknown: 'unknown' }
const MERGED = new Set<StepResult>(['fail', 'unsent', 'unknown', 'noline'])
const LINE_STATE: Readonly<Record<string, string>> = { ok: 'ok', cooldown: 'rest', fail: 'pause', expired: 'pause', off: 'off' }

export type Who = 'user' | 't3' | 'bg' | 'tool'
type LeaseLike = { route?: unknown; endpointId?: unknown; billing?: unknown; receipt?: () => { label?: unknown; effort?: unknown }; level?: () => unknown }
type FinishLike = {
  state?: unknown; reason?: unknown
  usage?: { inputTokens?: unknown; outputTokens?: unknown; cacheReadTokens?: unknown; cacheWriteTokens?: unknown }
  metrics?: { ttftMs?: unknown; totalMs?: unknown; stripped?: unknown }
}
export type RequestTrace = {
  leased(lease: LeaseLike): void
  admitted(ok: boolean): void
  finished(result: FinishLike): void
  failed(error: unknown, aborted: boolean): void
}
export type LineProbe = () => readonly { id?: unknown; route?: unknown; label?: unknown; checkState?: unknown; reason?: unknown }[] | undefined
export type RunLog = {
  request(facts: { session: string; who?: Who; aux?: boolean; warm?: boolean; hops?: number; model?: string }): RequestTrace
  failure(session: string, code: unknown, aux: boolean, raw?: unknown): void
  difference(kind: unknown, line: unknown, observed: unknown): void
  command(name: string, value?: unknown, session?: string, by?: unknown): void
  flush(): Promise<void>
  dispose(): Promise<void>
}

const NOOP_TRACE: RequestTrace = { leased() {}, admitted() {}, finished() {}, failed() {} }
const swallow = <T>(fn: () => T): T | undefined => { try { return fn() } catch { return undefined } }
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code
const mergeKey = (parts: readonly unknown[]): string => parts.map(String).join('|')

export function createRunLog(opts: {
  dir: string; version?: string; now?: () => number; fs?: RunLogFs; probe?: LineProbe; closeWaitMs?: number
}): RunLog {
  const { dir, fs = nodeFs } = opts, now = opts.now ?? (() => Date.now())
  const closeWaitMs = opts.closeWaitMs !== undefined && Number.isFinite(opts.closeWaitMs)
    ? Math.max(0, opts.closeWaitMs) : LOG_CLOSE_WAIT_MS
  let closed = false, detached = false, closing: Promise<void> | undefined
  let pending: string[] = [], pendingBytes = 0, pendingSince: number | undefined, dropped = 0
  let writing: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, timerDue = Infinity
  let probeWanted = false, lastProbe = -Infinity, dirReady = false, prunedDay: string | undefined, healedFile: string | undefined
  type Held = { key: string; row: Row; first: number; last: number; n: number }
  const held = new Map<string, Held>(), lineStates = new Map<string, string>()
  const lastBySession = new Map<string, { route: string; ep: string; in: number; at: number }>()

  const push = (row: Row): void => {
    const line = `${fitLine(row)}\n`, bytes = bytesOf(line)
    if (pendingBytes + bytes > LOG_MAX_PENDING_BYTES) { dropped++; return }
    pending.push(line); pendingBytes += bytes; pendingSince ??= now()
  }
  const release = (h: Held): void => {
    held.delete(h.key)
    push(h.n > 1 ? { ...h.row, n: h.n, last: localStamp(h.last) } : h.row)
  }
  const hold = (key: string, row: Row): void => {
    const at = now(), h = held.get(key)
    if (h && at - h.first < LOG_MERGE_MS) { h.n++; h.last = at; return }
    if (h) release(h)
    if (held.size >= LOG_MAX_HELD) release(held.values().next().value!)
    held.set(key, { key, row, first: at, last: at, n: 1 })
  }

  const schedule = (): void => {
    if (closed) return
    let due = pending.length && !writing ? (pendingSince ?? now()) + LOG_FLUSH_MS : Infinity
    for (const h of held.values()) due = Math.min(due, h.first + LOG_MERGE_MS)
    if (probeWanted && opts.probe) due = Math.min(due, lastProbe + LOG_LINE_CHECK_MS)
    if (timer && due !== Infinity && timerDue <= due) return
    if (timer) clearTimeout(timer)
    timerDue = due
    timer = due === Infinity ? undefined : setTimeout(tick, Math.min(LOG_MERGE_MS, Math.max(0, due - now())))
    timer?.unref?.()
  }
  const tick = (): void => {
    timer = undefined
    swallow(() => {
      const at = now()
      for (const h of held.values()) if (at - h.first >= LOG_MERGE_MS || at < h.first) release(h)
      if (probeWanted && (at - lastProbe >= LOG_LINE_CHECK_MS || at < lastProbe)) probeLines(at)
      if (pending.length && !writing) void write()
    })
    schedule()
  }

  const probeLines = (at: number): void => {
    probeWanted = false; lastProbe = at
    const rows = swallow(() => opts.probe?.())
    if (!Array.isArray(rows)) return
    const here = new Set<string>()
    for (const r of rows.slice(0, 64)) {
      const id = safeId(r?.id)
      const state = typeof r?.checkState === 'string' ? LINE_STATE[r.checkState] : undefined
      if (!id || id === '[redacted]' || !state) continue
      here.add(id)
      const was = lineStates.get(id)
      lineStates.set(id, state)
      if (was === state || (was === undefined && (state === 'ok' || state === 'off'))) continue
      push({
        t: localStamp(at), k: 'line', route: safeId(r.route), ep: id, acct: safeText(r.label), from: was, to: state,
        why: state === 'ok' || state === 'off' ? undefined : safeReason(r.reason),
      })
    }
    for (const id of lineStates.keys()) if (!here.has(id)) lineStates.delete(id)
  }

  // ---- disk

  const scanAndPrune = async (at: number, day: string): Promise<Map<string, number> | undefined> => {
    const sizes = new Map<string, number>()
    let unreadable = false
    for (const name of await fs.readdir(dir)) {
      if (!FILE.test(name)) continue
      try {
        const n = await fs.size(join(dir, name))
        if (Number.isFinite(n) && n >= 0) sizes.set(name, n)
        else unreadable = true
      } catch {
        // INV-07b: transient stat failure (EBUSY/EPERM/EACCES) must skip the file and never unlink it.
        unreadable = true
      }
    }
    if (unreadable) return undefined
    if (prunedDay !== day) {
      const first = logFileOf(firstKeptDay(at))
      for (const name of sizes.keys()) if (name < first) await remove(sizes, name)
      prunedDay = day
    }
    return sizes
  }
  const remove = async (have: Map<string, number>, name: string): Promise<void> => {
    try { await fs.unlink(join(dir, name)); have.delete(name) }
    catch (e) { if (errCode(e) === 'ENOENT') have.delete(name) }
  }
  const append = async (data: string): Promise<boolean> => {
    if (detached) return false
    const bytes = bytesOf(data), at = now(), day = localDay(at), file = logFileOf(day)
    if (!dirReady) { await fs.mkdir(dir); dirReady = true }
    if (detached) return false
    if (healedFile !== file && fs.heal) {
      try { await fs.heal(join(dir, file)) }
      catch (e) { if (errCode(e) === 'EISDIR' && prunedDay !== day) await scanAndPrune(at, day); throw e }
      healedFile = file
    }
    if (detached) return false
    const have = await scanAndPrune(at, day)
    if (!have || detached) return false
    const others = [...have.keys()].filter(n => n !== file).sort()
    const room = LOG_KEEP_DAYS - 1
    for (const gone of others.slice(0, Math.max(0, others.length - room))) {
      if (detached) return false
      await remove(have, gone)
    }
    let total = 0
    for (const n of have.values()) total += n
    for (const name of others) {
      if (detached) return false
      if (total + bytes <= LOG_MAX_TOTAL_BYTES) break
      const size = have.get(name)
      if (size === undefined) continue
      await remove(have, name)
      if (!have.has(name)) total -= size
    }
    if (detached || total + bytes > LOG_MAX_TOTAL_BYTES) return false
    await fs.append(join(dir, file), data)
    return true
  }
  const write = (): Promise<void> => {
    if (writing) return writing
    if (detached || !pending.length) return Promise.resolve()
    const lines = pending, lost = dropped, lineCount = lines.length
    pending = []; pendingBytes = 0; pendingSince = undefined; dropped = 0
    if (lost) lines.unshift(`${fitLine({ t: localStamp(now()), k: 'drop', n: lost })}\n`)
    const run: Promise<void> = Promise.resolve().then(async () => {
      try {
        if (!await append(lines.join(''))) dropped += lost + lineCount
      } catch {
        dropped += lost + lineCount
        dirReady = false
        healedFile = undefined // Retry a busy repair or a torn append before writing any more rows.
      }
    })
    writing = run
    void run.then(() => { if (writing === run) writing = undefined; swallow(schedule) })
    return run
  }
  const drain = async (): Promise<void> => {
    try {
      while (writing && !detached) await writing
      if (detached) return
      await write()
      while (writing && !detached) await writing
    } catch { /* never */ }
  }

  // ---- entries

  const safe = (fn: () => void): void => {
    if (closed) return
    swallow(fn)
    swallow(schedule)
  }
  safe(() => push({ t: localStamp(now()), k: 'start', v: safeVersion(opts.version) }))

  const request: RunLog['request'] = facts => {
    const s = swallow(() => sessionTag(String(facts.session))), askedAt = now()
    let lease: LeaseLike | undefined, leasedAt: number | undefined, sentAt: number | undefined, done = false
    const base = () => ({
      k: 'req', s, who: safeWho(facts.who), aux: facts.aux === true, m: safeId(facts.model), route: safeId(lease?.route), ep: safeId(lease?.endpointId),
      purpose: facts.aux === true ? (facts.warm === true ? 'cache-warm' : 'other') : undefined,
      acct: safeText(swallow(() => lease?.receipt?.().label)), off: lease !== undefined && lease.billing !== 'subscription',
      hop: count(facts.hops) || undefined, waitMs: count((leasedAt ?? now()) - askedAt),
    })
    const end = (row: Row): void => {
      if (done) return
      done = true; probeWanted = true
      const res = row.res as StepResult
      row = { t: localStamp(now()), ...row }
      if (MERGED.has(res) && !(row.purpose === 'cache-warm' && row.in !== undefined && row.out !== undefined)) {
        hold(mergeKey(['req', res, row.ep, row.why, row.code, row.who, row.purpose, row.m]), row)
      } else push(row)
    }
    return {
      leased: l => safe(() => { if (lease === undefined && !done) { lease = l; leasedAt = now() } }),
      admitted: ok => safe(() => { if (ok) sentAt = now(); else end({ ...base(), res: 'unsent' }) }),
      finished: r => safe(() => {
        if (done) return
        const res = RESULT[String(r?.state)] ?? 'unknown', u = r?.usage, read = count(u?.cacheReadTokens)
        const input = u === undefined ? undefined : (count(u.inputTokens) ?? 0) + (read ?? 0) + (count(u.cacheWriteTokens) ?? 0)
        const effort = swallow(() => lease?.level?.() ?? lease?.receipt?.().effort)
        const finishedAt = now(), fields = base(), { ep, route, s: session } = fields
        const track = res === 'ok' && !fields.aux && session !== undefined && ep !== undefined
        const prev = track ? lastBySession.get(session) : undefined
        const cross = prev !== undefined && prev.ep !== ep ? {
          prevEp: prev.ep, prevIn: prev.in, prevGapS: count(Math.max(0, finishedAt - prev.at) / 1_000),
          sameRoute: prev.route === route ? 1 : 0, stripped: count(r.metrics?.stripped),
        } : undefined
        if (track && route !== undefined && input !== undefined && input > 0) {
          lastBySession.delete(session)
          lastBySession.set(session, { route, ep, in: input, at: finishedAt })
          if (lastBySession.size > 512) { const old = lastBySession.keys().next().value; if (old !== undefined) lastBySession.delete(old) }
        }
        end({
          ...fields, res, why: res === 'fail' ? safeCode(r.reason) : undefined,
          ttftMs: count(r.metrics?.ttftMs), totalMs: count(r.metrics?.totalMs) ?? (sentAt === undefined ? undefined : count(finishedAt - sentAt)),
          in: input, out: count(u?.outputTokens), cr: read, eff: safeEffort(effort), ...cross,
        })
      }),
      failed: (error, aborted) => safe(() => {
        const code = swallow(() => {
          const e = error as { code?: unknown; name?: unknown } | null
          return typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' && e.name !== 'Error' ? e.name : undefined
        })
        end({ ...base(), res: aborted ? 'cancel' : 'noline', code: safeCode(code) })
      }),
    }
  }

  return {
    request: facts => closed ? NOOP_TRACE : swallow(() => request(facts)) ?? NOOP_TRACE,
    failure: (session, code, aux, raw) => safe(() => {
      if (typeof code !== 'string' || !code.trim()) return
      const row: Row = { t: localStamp(now()), k: 'fail', s: sessionTag(String(session)), aux: aux === true, code: safeCode(code), raw: safeCode(raw) }
      hold(mergeKey(['fail', row.code, row.raw, row.aux]), row)
    }),
    difference: (kind, line, observed) => safe(() => {
      const obs = checkedToken(observed, CODE)
      const row: Row = { t: localStamp(now()), k: 'diff', kind: safeCode(kind), line: safeId(line), code: obs }
      hold(mergeKey(['diff', row.kind, row.line, obs]), row)
    }),
    command: (name, value, session, by) => safe(() => {
      const v = typeof value === 'boolean' || value === null ? value
        : typeof value === 'number' ? count(value) : typeof value === 'string' ? (WORDS.has(value) ? value : '[文本]') : undefined
      const row: Row = {
        t: localStamp(now()), k: 'cmd', name: safeCode(name), v: v === false ? 0 : v === null ? 'none' : v,
        s: session === undefined ? undefined : sessionTag(String(session)), by: safeCode(by),
      }
      if (name === 'official') probeWanted = true
      push(row)
    }),
    flush: async () => { if (closed || detached) return; try { await drain() } catch { /* never */ } },
    dispose: () => {
      if (closing) return closing
      swallow(() => { for (const h of held.values()) release(h); push({ t: localStamp(now()), k: 'stop' }) })
      closed = true
      if (timer) clearTimeout(timer)
      timer = undefined
      timerDue = Infinity
      const run = (async () => {
        try {
          if (closeWaitMs === 0) detached = true
          else if (await waitFor(drain(), { ms: closeWaitMs }) === TIMEOUT) detached = true
        } catch {
          detached = true
        } finally {
          held.clear(); lineStates.clear(); lastBySession.clear()
          pending = []; pendingBytes = 0; pendingSince = undefined
        }
      })()
      closing = run
      return run
    },
  }
}

export function commandFields(cmd: { kind?: unknown } & Record<string, unknown>): [string, unknown] | undefined {
  const kind = typeof cmd?.kind === 'string' ? cmd.kind : undefined
  if (!kind || kind === 'read' || kind === 'refresh' || kind === 'markDifferencesSeen') return undefined
  if (kind === 'changePlan') {
    const change = cmd.change as { set?: object } | undefined
    return [kind, change?.set ? Object.keys(change.set)[0] : change && 'addKey' in change ? 'addKey' : change && 'addProvider' in change ? 'addProvider' : 'remove']
  }
  const policy = cmd.policy as { mode?: unknown } | undefined
  const value = 'value' in cmd ? cmd.value : 'on' in cmd ? cmd.on : 'enabled' in cmd ? cmd.enabled : 'preset' in cmd ? cmd.preset
    : 'mode' in cmd ? cmd.mode : policy && typeof policy === 'object' ? policy.mode
      : 'limit' in cmd ? cmd.limit : 'monthlyResetDay' in cmd ? cmd.monthlyResetDay : undefined
  return [kind, value]
}
