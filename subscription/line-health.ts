/** How a line is doing: how long it rests, how many it takes at once, when it is good again (rules 2, 3 and 5, lines.ts).
 *  - Cooling (learn): 2 s × 2^(strikes-1) up to 60 s (rate limits 30 s), or as long as upstream said, never shorter.
 *  - Out of quota (read, spentOf): from the reading that says used up until a newer one says it is back.
 *  - Paused, for a key, a permission or the model: until DSH's settings change, the user refreshes (lift), or their next
 *    message gets through.
 *  - No answer at all may be the network: read at once, and again while someone waits. Once that gets through, no line was
 *    to blame (backOn).
 * Refused for rate → one seat less; steady at full use → one more. Speed from every success (learn). */
import { isOfficialBalanceRoute } from './channels.ts'
import type { LiveMeter, LiveRoute, LiveStatusKind } from './contracts.ts'
import { OFFICIAL_EMPTY, isPause, redactSecrets } from './failures.ts'
import { CACHE_WINDOW, WAIT, finite, owns, silent, type Line, type LinesState, type Own, type Result } from './lines-state.ts'
import { disableOfficialInsufficient } from './owner-settings.ts'
import { minUsdWarnOf } from './profiles/builtin.ts'
import { SPENT_HOLD_MS, save, savedSpentOf } from './state-files.ts'

/** One reply moves a line's speed at most this many times up or down (a long tool step with few words is no verdict). */
const SPEED_STEP = 4
/** A shorter reply (in tokens) says nothing about a line's speed: most of its time goes to starting and ending. From
 * here on the estimate is as good as from a long one (22,000 real requests). */
const FEW_WORDS = 30
/** Minimum generation duration (ms) for computing tokens/sec reliably. */
const MIN_GEN_MS = 200
/** Consecutive high-concurrency degraded samples needed to tighten concurrency without HTTP 429. */
const DEGRADED_STREAK = 3
/** Cooldown after quality-driven tightening and half-life for decaying old degradation streaks (5 min). */
const QUALITY_HOLD_MS = 5 * 60_000
/** Initial steady-health hold before stepping a temporarily tightened concurrency limit back up (5 min). */
const RECOVER_HOLD_MS = 5 * 60_000
/** Upper bound for exponential recovery backoff on repeated 429/degradation bounces (60 min). */
const MAX_RECOVER_HOLD_MS = 60 * 60_000
/** Downward protection valve cooldown: never double-drop or oscillate within 120 s (INV-03d). */
const DEC_GAP_MS = 120_000
/** Large cold prefill threshold (uncached input tokens): exempt from TTFT degradation triggers (INV-03b). */
const COLD_PREFILL_EXEMPT_TOKENS = 100_000
const DAY_MS = 86_400_000
/** A line rests at most this long whatever upstream says; a reset further away fails the request at once (rule 3). */
const MAX_REST_MS = 7 * DAY_MS
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))
/** A rest of our own, ±WAIT.jitter at random, so lines that failed together do not all come back at once (rule 3). */
const jittered = (ms: number): number => Math.round(ms * (1 + WAIT.jitter * (2 * Math.random() - 1)))

/** These say something about the account, whatever model asked: its key, its rate limit, its quota. */
const OF_ACCOUNT: ReadonlySet<string> = new Set(['refused:auth', 'refused:rate', 'refused:quota'])
function holdRecover(line: Line, now: number, bounce = false): void {
  const prev = line.probeHoldMs ?? RECOVER_HOLD_MS
  const hold = bounce ? Math.min(MAX_RECOVER_HOLD_MS, prev * 2) : prev
  line.probeHoldMs = hold
  line.nextProbeAt = Math.max(line.nextProbeAt ?? 0, now + hold)
  line.okRun = 0
  line.full = false
  if (bounce) line.probedAt = undefined
}

/** `own`: the line's record with the model that was asked; for Flash 1214 the line itself. */
export function learn(state: LinesState, line: Line, own: Own, r: Result, wasBusy: number, login: boolean, aux = false, fullSilent = false): void {
  // INV-08a: auxiliary calls are 100% isolated — neither failures nor metrics may mutate line health, cooldowns, limits or baselines.
  if (aux) return
  const kind = r.state === 'refused' ? `refused:${r.reason ?? 'other'}` : r.state
  const now = Date.now()
  if (r.state === 'ok') {
    // DSH omits both zero and unknown reads. Count the full prompt, keeping that distinction from an explicit zero.
    const { inputTokens, cacheReadTokens, cacheWriteTokens = 0 } = r.usage ?? {}
    if (finite(inputTokens) && inputTokens >= 0 && finite(cacheWriteTokens) && cacheWriteTokens >= 0
      && (cacheReadTokens === undefined || finite(cacheReadTokens) && cacheReadTokens >= 0)) {
      const input = inputTokens + (cacheReadTokens ?? 0) + cacheWriteTokens
      if (finite(input) && input >= 1_000) {
        state.changed?.()
        const samples = line.cacheSamples ??= [], cursor = line.cacheCursor ?? 0
        samples[cursor] = { input, cacheRead: cacheReadTokens, revision: state.version }
        line.cacheCursor = (cursor + 1) % CACHE_WINDOW
      }
    }
    if (line.meter?.readFailed) line.answered = true
    for (const l of [line, own]) {
      l.strikes = 0
      l.silent = false
      // A late answer on another seat cannot erase a cooldown already announced by this account.
      if (l.restUntil <= now) l.restKind = l.retrySource = undefined
    }
    const m = r.metrics
    let rawTps: number | undefined
    let coldPrefill = false
    if (m && finite(m.ttftMs) && m.ttftMs >= 0) {
      const outTok = finite(m.outputTokens) && m.outputTokens > 0 ? m.outputTokens : undefined
      const genMs = finite(m.genMs) && m.genMs > 0 ? m.genMs : undefined
      coldPrefill = finite(inputTokens) && inputTokens >= COLD_PREFILL_EXEMPT_TOKENS
      const per = genMs !== undefined && outTok !== undefined ? genMs / outTok : 0
      const raw = m.ttftMs + per * 500
      // One reply moves the speed at most 4× (0.2.27's outlier guard): a long step with few words is not a slow line.
      const score = own.score === undefined ? raw : clamp(raw, own.score / SPEED_STEP, own.score * SPEED_STEP)
      if ((outTok ?? FEW_WORDS) >= FEW_WORDS && finite(score)) own.score = own.score === undefined ? score : own.score * 0.7 + score * 0.3
      own.ttft = own.ttft === undefined ? m.ttftMs : own.ttft * 0.7 + m.ttftMs * 0.3
      own.samples++
      own.speedAt = now
      state.changed?.()

      const hasTps = outTok !== undefined && outTok >= FEW_WORDS && genMs !== undefined && genMs >= MIN_GEN_MS
      if (hasTps) {
        const cand = outTok / (genMs / 1_000)
        if (finite(cand) && cand > 0) {
          rawTps = cand
          own.tps = own.tps === undefined ? rawTps : own.tps * 0.7 + rawTps * 0.3
        }
      }

      // 5-minute half-life natural decay of stale degradation state (INV-03d).
      if (own.degradedAt !== undefined && now - own.degradedAt >= QUALITY_HOLD_MS) {
        const factor = 0.5 ** ((now - own.degradedAt) / QUALITY_HOLD_MS)
        own.degradedRun = Math.floor((own.degradedRun ?? 0) * factor)
        own.severeRun = Math.floor((own.severeRun ?? 0) * factor)
        if (own.degradedRun === 0 && own.severeRun === 0) own.degradedAt = undefined
      }
      if (own.qualityUntil !== undefined && now >= own.qualityUntil) {
        own.qualityUntil = undefined
        own.qualityReason = undefined
      }

      const tpsMild = own.baseTps !== undefined && rawTps !== undefined && rawTps < own.baseTps * 0.70
      const ttftMild = !coldPrefill && own.baseTtft !== undefined && m.ttftMs > Math.max(own.baseTtft * 2, own.baseTtft + 2_000)
      const tpsDeg = own.baseTps !== undefined && rawTps !== undefined && rawTps < own.baseTps * 0.55
      const ttftDeg = !coldPrefill && own.baseTtft !== undefined && m.ttftMs > Math.max(own.baseTtft * 2.5, own.baseTtft + 2_500)
      const tpsSev = own.baseTps !== undefined && rawTps !== undefined && rawTps < own.baseTps * 0.50
      const ttftSev = !coldPrefill && own.baseTtft !== undefined && m.ttftMs > Math.max(own.baseTtft * 3, own.baseTtft + 3_000)

      // INV-03c: solo requests (wasBusy === 1) never trigger degradation tightening.
      if (wasBusy >= 2) {
        if (tpsDeg || ttftDeg) {
          own.degradedRun = (own.degradedRun ?? 0) + 1
          own.degradedAt = now
          own.qualityReason = tpsSev || (tpsDeg && !ttftSev) ? 'tps' : 'ttft'
        } else if (hasTps || own.baseTps === undefined) {
          own.degradedRun = 0
        }
        if (tpsSev || ttftSev) {
          own.severeRun = (own.severeRun ?? 0) + 1
          own.degradedAt = now
          own.qualityReason = tpsSev ? 'tps' : 'ttft'
        } else if (hasTps || own.baseTps === undefined) {
          own.severeRun = 0
        }
      } else {
        own.degradedRun = 0
        own.severeRun = 0
        own.degradedAt = undefined
        if (own.qualityUntil === undefined || now >= own.qualityUntil) own.qualityReason = undefined
      }

      // Low-concurrency baseline: solo requests always adapt; concurrency 2 updates only when not slowed down; skip cold prefill TTFT.
      if (wasBusy <= 2) {
        if (rawTps !== undefined && (own.baseTps === undefined || wasBusy <= 1 || !tpsMild)) {
          const b = own.baseTps === undefined ? rawTps : clamp(rawTps, own.baseTps / SPEED_STEP, own.baseTps * SPEED_STEP)
          own.baseTps = own.baseTps === undefined ? b : own.baseTps * 0.7 + b * 0.3
        }
        if (!coldPrefill && (own.baseTtft === undefined || wasBusy <= 1 || !ttftMild)) {
          const b = own.baseTtft === undefined ? m.ttftMs : clamp(m.ttftMs, own.baseTtft / SPEED_STEP, own.baseTtft * SPEED_STEP)
          own.baseTtft = own.baseTtft === undefined ? b : own.baseTtft * 0.7 + b * 0.3
        }
      }

      // Downward protection valve: tighten concurrency on sustained severe degradation (>=120s cooldown, floor >= 1).
      if (!state.paid(line) && line.fixed === undefined && line.limit > 1 && wasBusy >= 2
        && (own.severeRun ?? 0) >= DEGRADED_STREAK && now - line.decAt >= DEC_GAP_MS) {
        holdRecover(line, now, line.probedAt !== undefined)
        line.limit = Math.max(1, line.limit - 1)
        line.decAt = now
        own.severeRun = 0
        own.degradedRun = 0
        own.degradedAt = undefined
        own.qualityUntil = now + QUALITY_HOLD_MS
        own.qualityReason = tpsSev ? 'tps' : 'ttft'
        save(state, 'lines', 1_000)
        return
      }
    }
    // INV-03a: bounded recovery back to configured epCap after steady healthy full use; never climbs above epCap.
    line.okRun++
    const epCap = Math.min(state.cap(line.ep.route), state.groupCap(line.ep.group), Math.max(1, Math.round(line.ep.limit)))
    if (line.limit >= epCap && now - Math.max(line.decAt, line.probedAt ?? 0) >= MAX_RECOVER_HOLD_MS) {
      line.probeHoldMs = undefined
      line.probedAt = undefined
    }
    const tpsHealthy = own.baseTps === undefined
      || ((own.tps === undefined || own.tps >= own.baseTps * 0.70) && (rawTps === undefined || rawTps >= own.baseTps * 0.70))
    const ttftCap = own.baseTtft === undefined ? Infinity : Math.max(own.baseTtft * 2, own.baseTtft + 2_000)
    const ttftHealthy = own.baseTtft === undefined
      || ((own.ttft === undefined || own.ttft <= ttftCap) && (coldPrefill || m?.ttftMs === undefined || m.ttftMs <= ttftCap))
    const healthy = (own.qualityUntil === undefined || now >= own.qualityUntil)
      && (own.degradedRun ?? 0) === 0
      && tpsHealthy && ttftHealthy
    const due = line.nextProbeAt ?? line.decAt + RECOVER_HOLD_MS
    if (!state.paid(line) && line.fixed === undefined && line.full && healthy && line.limit < epCap
      && line.okRun >= Math.max(4, line.limit * 2) && now >= due
      && now - line.decAt >= DEC_GAP_MS && now - state.probeAt >= WAIT.probeGapMs) {
      state.probeAt = now
      line.probedAt = now
      line.limit++
      line.okRun = 0
      line.full = false
      line.nextProbeAt = now + (line.probeHoldMs ?? RECOVER_HOLD_MS)
      save(state, 'lines', 1_000)
    }
    return
  }
  if (r.state === 'cancelled' || r.state === 'unsent' || kind === 'refused:request') return
  if (isOfficialBalanceRoute(line.ep.route) && kind === 'refused:billing') {
    disableOfficialInsufficient(state, now)
    return
  }
  // What another model than Flash 1214 meets on its own service must not rest the account: Flash 1214 goes on there.
  const at = OF_ACCOUNT.has(kind) ? line : own
  // Only a rest of our own may end early for that (backOn), never one upstream asked for.
  own.silent = !state.paid(line) && (kind === 'refused:connect' || r.state === 'unknown') && (own.restUntil <= now || own.guess === true)
  if (at === line) {
    line.silent = own.silent
    line.okRun = 0
    if (kind === 'refused:auth' || kind === 'refused:permission' || kind === 'refused:region' || kind === 'refused:billing') line.answered = undefined
  }
  if (r.state === 'refused' && isPause(r.reason)) {
    // A person has to fix it: no retries on a timer. A key or settings change in DSH, ↻ 刷新, or their next message lifts it.
    at.paused = login && r.reason === 'auth' ? 'login' : r.reason
    return
  }
  const freshBurst = at.restUntil <= now
  // Downward protection on HTTP 429: one step down per 120 s, floor >= 1. A step that had gone up before waits twice as long for its next try.
  if (!state.paid(line) && kind === 'refused:rate' && freshBurst && line.fixed === undefined) {
    const dropped = now - line.decAt >= DEC_GAP_MS && wasBusy >= 2 && line.limit > 1
    if (dropped) {
      line.limit = Math.max(1, line.limit - 1)
      line.decAt = now
      save(state, 'lines', 1_000)
    }
    holdRecover(line, now, dropped && line.probedAt !== undefined)
  }
  const strikes = freshBurst ? at.strikes++ : Math.max(0, at.strikes - 1)
  const base = fullSilent && own.silent ? WAIT.restMs * 5 : WAIT.restMs
  const backoff = Math.min(kind === 'refused:rate' ? WAIT.rateMaxMs : WAIT.restMaxMs, base * 2 ** strikes)
  const told = finite(r.retryMs) && r.retryMs > 0 ? Math.min(r.retryMs, MAX_REST_MS) : undefined
  const ms = kind === 'refused:billing' ? WAIT.unattendedMs : told ?? jittered(backoff)
  const until = now + ms
  if (until > at.restUntil) {
    at.restUntil = until
    at.restKind = kind === 'refused:quota' ? 'quota' : kind === 'refused:rate' ? 'rate'
      : kind === 'refused:billing' ? 'billing' : 'fault'
    at.guess = told === undefined
    at.retrySource = kind === 'refused:rate' ? (told === undefined ? 'router' : 'provider') : undefined
  }
  if (kind === 'refused:quota' && told === undefined) {
    // A slow quota reading can outlast our guessed rest. Wait for its answer before sending again.
    if (state.d.check && state.usable(line)) line.recheck = 'reading'
    void read(state, line)
  }
  // Read now, so that a later reading can tell it was paid since, or the network came back (read).
  if (kind === 'refused:billing' || own.silent) void read(state, line)
  // Rule 3: a rate refusal may be the quota running out; its reading is taken again before new work (lines.ts serve).
  if (kind === 'refused:rate' && !state.paid(line) && state.d.check) line.recheck = 'due'
}

/** A Go window is used up when upstream says so: not `ok`, or full (0.2.23–0.3.0 stopped at 90%, a margin no provider
 * asked for; a 429 at the edge still moves the request before any output). The balance share reads the percent. */
const SPENT_PERCENT = 100
const blockingOf = (m: LiveMeter | undefined) => (m?.windows ?? []).filter(w => w.status !== 'ok' || w.percent >= SPENT_PERCENT)
const resetTimes = (windows: NonNullable<LiveMeter['windows']>) => windows.map(w => Date.parse(w.resetsAt)).filter(Number.isFinite)

/** A balance with no windows (Ollama's) may say when its plan's month ends (`resetsAt`, from `included.period.until`).
 * An end the reading was already past says nothing: the service has not rolled the month over yet. */
function periodEnd(m: LiveMeter | undefined): number | undefined {
  if (!m || m.windows?.length || !m.resetsAt) return undefined
  const at = Date.parse(m.resetsAt)
  return Number.isFinite(at) && at > m.checkedAt ? at : undefined
}

/** Rule 3: is the quota this reading shows used up, and when is it read again. A Go window full, or not `ok`, is used
 * up until its reset; a reset already past while it still says so is late, read again after 10, 20, 40, at most 60 s.
 * A window only past its reset with little used is not used up.
 * A balance with no windows (Ollama) used up, or under its $1 floor, has no `back` and is read again a minute later
 * while work waits, even when it says when its month ends. A top-up or a bigger plan in the middle of the month shows
 * on that reading. The month's end only tells the user when it comes back (saidBack) and shares the month out between
 * accounts (allowance.ts monthlyAllowanceOf); whether a request waits, ends or pays is decided as when no end was given. */
function spentOf(m: LiveMeter, now: number, was?: Line['spent'], route?: string): Line['spent'] {
  const blocking = blockingOf(m)
  // An expired reading alone is not a refusal. An explicit account limit still applies to open windows.
  if (m.windows?.length && !blocking.length && m.reason !== 'INSUFFICIENT_CREDITS') return undefined
  const at = resetTimes(blocking)
  if (!at.length) {
    const minUsd = route === undefined ? 1 : minUsdWarnOf(route)
    const floor = minUsd !== undefined && !m.windows?.length && m.reason !== 'INSUFFICIENT_CREDITS'
      && (m.includedUsd ?? 0) > 0 && (m.includedUsd ?? 0) < minUsd
    return floor ? { look: now + WAIT.readEveryMs, floor: true } : { look: now + WAIT.readEveryMs }
  }
  if (at.every(t => t > now)) {
    const back = Math.min(Math.max(...at), now + MAX_REST_MS)
    return { back, look: back }
  }
  const late = (was?.late ?? 0) + 1
  const back = now + Math.min(WAIT.restMaxMs, WAIT.lateLookMs * 2 ** (late - 1))
  return { back, look: back, late }
}

export type LineFacts = Partial<Pick<Line, 'paused' | 'spent' | 'restUntil' | 'restKind' | 'guess' | 'retrySource' | 'recheck' | 'meter' | 'reading' | 'answered'>> & {
  ep?: Pick<Line['ep'], 'route'>; route?: LiveRoute
  busy: number; limit: number; on: boolean; metered: boolean; insufficient?: boolean; problem?: string | undefined; monthlyResetDay?: number
}

/** When a resting line comes back, as the user is told: for a used-up quota the window's own reset, however far (`spent.back`
 * stops at seven days and, once that reset has passed, names the next look), or the end of the balance's month (Ollama).
 * undefined: nobody said. An unpaid line rests for hours without being paid by then, and quota does not come back on our
 * guess. */
export function saidBack(l: Pick<LineFacts, 'spent' | 'meter' | 'restKind' | 'restUntil' | 'guess'>): number | undefined {
  if (!l.spent) return l.restKind === 'billing' || (l.restKind === 'quota' && l.guess) ? undefined : l.restUntil
  const windows = resetTimes(blockingOf(l.meter)), month = periodEnd(l.meter)
  const reset = windows.length ? Math.max(...windows) : month ?? NaN
  return Number.isFinite(reset) ? Math.max(reset, l.guess ? 0 : l.restUntil ?? 0) : undefined
}

/** What the usage page said about the key itself: the same key sends the requests. Anything else is about that page. */
export const READ_REFUSED: Readonly<Record<string, LiveStatusKind>> = {
  SERVICE_HTTP_401: 'key', INVALID_CREDENTIAL: 'key', NOT_CONFIGURED: 'key', SERVICE_HTTP_402: 'balance', SERVICE_HTTP_403: 'permission',
}
/** Nobody has refreshed these numbers for two rounds, or a window has reset since, or the balance's month has ended since
 * they were read (one the service still reports after its end is not old for that). */
export const isOld = (m: LiveMeter, now: number): boolean => m.quotaUnknown !== true && (m.stale === true
  || Math.abs(now - m.checkedAt) > 2 * WAIT.readEveryMs || m.windows?.some(w => Date.parse(w.resetsAt) <= now) === true
  || (periodEnd(m) ?? Infinity) <= now)

function failRead(state: LinesState, line: Line, rawReason: string): void {
  const now = Date.now()
  // A failed read neither brings a used-up line back nor is retried at once.
  if (line.spent) {
    const futureBack = line.spent.back !== undefined && line.spent.back > now ? line.spent.back : 0
    line.spent = { ...line.spent, look: Math.max(futureBack, now + WAIT.lateLookMs) }
  }
  // Redacted before it is cut: the reason goes to the panel and the Bridge, and an upstream error may hold a key.
  const reason = redactSecrets(rawReason).slice(0, 60) || '没读到用量'
  if (reason === 'SERVICE_HTTP_401' && !line.answered && state.d.registry.get(line.ep.route)?.custom) line.paused ??= 'auth'
  // That page answered, if only to refuse: not the network, and it is not asked again and again.
  if (reason.startsWith('SERVICE_HTTP_')) for (const own of owns(line)) own.silent = false
  if (line.meter) {
    const { quotaUnknown: _q, ...prev } = line.meter
    line.meter = { ...prev, reason, readFailed: true, stale: true, lastAttemptAt: now }
  } else {
    line.meter = { eligible: false, reason, checkedAt: now, readFailed: true }
  }
}

export function read(state: LinesState, line: Line): Promise<void> {
  if (!state.current(line)) return Promise.resolve()
  if (!state.d.check || line.reading || !state.usable(line)) return line.reading ?? Promise.resolve()
  const ep = line.ep, gen = line.lifted
  let stale = false
  line.readAt = Date.now()
  line.reading = state.d.check(ep, state.end.signal).then(b => {
    if (!state.current(line)) return
    if (line.lifted !== gen) { stale = true; return }
    if (b.transientError === true) { failRead(state, line, b.reason?.trim() ? b.reason : 'QUOTA_UNAVAILABLE'); return }
    const { account: _a, route: _r, provider: _p, model: _m, baseURL: _u, transientError: _t, ...meter } = b
    const broke = line.spent !== undefined || (line.meter?.readFailed === true && READ_REFUSED[line.meter.reason ?? ''] === 'balance')
    // Neither its send nor the reading before got through, and this one did.
    if (silent(line) && line.meter?.readFailed && b.quotaUnknown !== true) backOn(state, line)
    const prevMeter = line.meter
    const now = Date.now()
    if (b.quotaUnknown === true && line.spent !== undefined && prevMeter) {
      const { readFailed: _rf, reason: prevReason, ...prev } = prevMeter
      const windows = meter.windows ?? prev.windows
      const reason = meter.reason ?? (READ_REFUSED[prevReason ?? ''] ? undefined : prevReason)
      line.meter = { ...prev, ...meter, checkedAt: prev.checkedAt, stale: true, lastAttemptAt: now, ...(windows ? { windows } : {}), ...(reason ? { reason } : {}) }
    } else {
      line.meter = meter
    }
    line.answered = undefined
    if (isOfficialBalanceRoute(line.ep.route) && !b.eligible && (b.reason === 'OFFICIAL_BALANCE_INSUFFICIENT' || b.reason === OFFICIAL_EMPTY)) {
      disableOfficialInsufficient(state, now, {
        ...(b.balanceCny !== undefined ? { balanceCny: b.balanceCny } : {}),
        ...(b.balanceUsd !== undefined ? { balanceUsd: b.balanceUsd } : {}),
      })
      return
    }
    // INV-05.3: transient 403/429/5xx returning quotaUnknown must NEVER clear an already-exhausted line.spent.
    if (!state.paid(line)) {
      const prev = savedSpentOf(line, now)
      if (b.quotaUnknown === true) {
        const futureBack = line.spent?.back !== undefined && line.spent.back > now ? line.spent.back : 0
        line.spent = line.spent ? { ...line.spent, look: Math.max(futureBack, now + WAIT.lateLookMs) } : undefined
      } else {
        line.spent = b.eligible ? undefined : spentOf(meter, now, line.spent, line.ep.route)
        const realBack = line.spent ? saidBack(line) : undefined
        line.spentUntil = !line.spent ? undefined
          : realBack !== undefined && realBack > now ? realBack
          : line.spent.back !== undefined && line.spent.late === undefined && line.spent.back > now ? line.spent.back
          : line.spentUntil !== undefined && line.spentUntil > now + SPENT_HOLD_MS / 2 ? line.spentUntil : now + SPENT_HOLD_MS
      }
      const next = savedSpentOf(line, now)
      if (prev?.back !== next?.back || prev?.until !== next?.until) save(state, 'lines')
    }
    // It refused for money, its reading said so too, and now has some. One that never saw the trouble proves nothing.
    if (broke && b.quotaUnknown !== true && b.eligible && owns(line).some(o => o.restKind === 'billing' && o.restUntil > now)) lift(state, line)
  }, (e: unknown) => {
    if (!state.current(line)) return
    if (line.lifted !== gen) { stale = true; return }
    failRead(state, line, e instanceof Error ? e.message : '没读到用量')
  }).finally(() => {
    line.reading = undefined
    // The reading a 429 asked for is in (or failed, which proves nothing either way): the line may take work again.
    if (line.recheck === 'reading') line.recheck = undefined
    // 读到一半换了设置或密钥，那次读数作废：补读一次。
    if (stale && state.current(line) && state.usable(line)) void read(state, line)
    if (state.current(line)) state.wake()
  })
  state.changed?.()
  return line.reading
}

/** The network is back for this account: it starts afresh. The others that went silent are read at once, each to come
 * back by its own reading. Who waits holds nothing against a subscription any more, and has its two minutes for its own
 * account from now on. */
function backOn(state: LinesState, line: Line): void {
  lift(state, line, owns(line).filter(o => o.silent))
  for (const l of state.lines.values()) if (silent(l)) {
    void read(state, l)
    if (l.silent && l.reading) l.recheck = 'reading'
  }
  const official = (of: ReadonlySet<string>) => new Set([...of].filter(x => isOfficialBalanceRoute(state.lines.get(x)?.ep.route ?? x)))
  for (const w of state.queue) {
    const { avoid, rest } = w.want
    w.since = Date.now()
    w.want.avoid = official(avoid)
    if (rest) w.want.rest = { ...rest, endpoints: official(rest.endpoints) }
  }
}

/** A fresh chance for a line, for the steps it refused too (choose.ts refused). */
function lift(state: LinesState, l: Line, of = owns(l)): void {
  for (const own of of) Object.assign(own, { restUntil: 0, strikes: 0, paused: undefined, silent: false })
  l.lifted = ++state.lifts
}

/** DSH's providers or keys changed (a key fixed, an account added): every line gets a fresh chance and fresh
 * readings at once. A paused line (bad key, no permission, no model) is lifted here, by refresh(), a save, or a try that gets through. */
export function invalidateProviders(state: LinesState): void {
  for (const l of state.lines.values()) {
    lift(state, l)
    l.readAt = 0
    l.answered = undefined
    // What the usage page said about the key before says nothing about this one.
    if (!l.spent && l.meter?.readFailed && READ_REFUSED[l.meter.reason ?? '']) l.meter = undefined
    // Out of quota: read again at once, back only when the reading says so.
    if (l.spent) {
      l.spent = { ...l.spent, look: 0 }
      if (!l.reading && state.usable(l)) void read(state, l)
    }
  }
  state.wake()
}

/** The user asked: every enabled line gets another chance now, and fresh quota numbers. */
export async function refresh(state: LinesState): Promise<void> {
  const prev = new Map([...state.lines.values()].flatMap(l => l.reading ? [[l, l.reading]] : []))
  for (const l of state.lines.values()) lift(state, l)
  state.wake()
  await Promise.all([...state.lines.values()].filter(l => state.usable(l)).map(async l => {
    if (prev.has(l)) await prev.get(l)
    if (state.current(l) && state.usable(l)) await read(state, l)
  }))
}

/** Someone has the panel open: keep its quota numbers about a minute fresh (enabled lines only). */
export function seen(state: LinesState, subscriptions = false, only?: ReadonlySet<string>): void {
  const now = Date.now()
  for (const l of state.lines.values()) {
    if (only && !only.has(l.ep.route)) continue
    if (state.usable(l) && !(subscriptions && state.paid(l)) && l.paused === undefined && now - l.readAt >= WAIT.readEveryMs) void read(state, l)
  }
}

/** Whether this line's own service answers now (one quota reading; one in the last 10 s counts): a line that stays
 * silent while it answers is slow, not offline (send.ts firstWord). */
export async function reach(state: LinesState, endpointId: string): Promise<boolean> {
  const line = state.lines.get(endpointId)
  if (!line || !state.d.check || state.closed) return false
  const asked = Date.now()
  await read(state, line)
  return state.current(line) && line.meter?.readFailed !== true && (line.meter?.checkedAt ?? 0) >= asked - WAIT.lateLookMs
}

/** What this line's service says to the key just stored for it. The answer stays as the line's own reading, so the
 * panel is right at once and nobody asks again. */
export async function verify(state: LinesState, endpointId: string): Promise<LiveMeter> {
  const line = state.lines.get(endpointId)
  // A reading out since before the key changed (its time was cleared) was sent with the old one.
  if (line && !line.readAt) await line.reading
  if (line && state.usable(line)) await read(state, line)
  if (line?.reading) await line.reading
  if (!line?.meter || line.meter.readFailed || !state.usable(line)) throw Error(line?.meter?.reason ?? '没读到用量')
  return line.meter
}
