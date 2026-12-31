/** Pure helpers for subscription/line-health.ts: quota/spent calculations, backoff jitter,
 * speed/degradation telemetry, and concurrency tightening (0 node:* imports, erasable TS). */
import { isAddressIssue } from './address-issues.ts'
import { isOld, periodEnd } from './lines-types.ts'
import type { Pause, Rest } from './failures.ts'
export { isOld }
import type { LiveMeter, LiveRoute, LiveStatus, LiveStatusKind } from './contracts.ts'
import { CACHE_WINDOW, WAIT, finite, type Line, type LinesState, type Own, type Result } from './lines-state.ts'
import { GO_PROVIDER, isUnverifiablePlan, minUsdWarnOf } from './profiles/builtin.ts'
import { save } from './state-files.ts'

export const SPEED_STEP = 4, FEW_WORDS = 30, MIN_GEN_MS = 200, DEGRADED_STREAK = 3
export const QUALITY_HOLD_MS = 5 * 60_000, RECOVER_HOLD_MS = 5 * 60_000, MAX_RECOVER_HOLD_MS = 60 * 60_000
export const DEC_GAP_MS = 120_000, COLD_PREFILL_EXEMPT_TOKENS = 100_000, DAY_MS = 86_400_000
/** Go monthly-boundary grace re-probe (±30m, 24h ok lookback, P2-18) & spent-fail backoff cap (5m, P2-14). */
export const GO_BOUNDARY_MS = 30 * 60_000, GO_RECENT_OK_MS = DAY_MS, SPENT_FAIL_MAX_MS = 5 * 60_000, MAX_REST_MS = 7 * DAY_MS

export const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))
/** A rest of our own, ±WAIT.jitter at random, so lines that failed together do not all come back at once (rule 3). */
export const jittered = (ms: number): number => Math.round(ms * (1 + WAIT.jitter * (2 * Math.random() - 1)))

export function holdRecover(line: Line, now: number, bounce = false): void {
  const hold = bounce ? Math.min(MAX_RECOVER_HOLD_MS, (line.probeHoldMs ?? RECOVER_HOLD_MS) * 2) : (line.probeHoldMs ?? RECOVER_HOLD_MS)
  Object.assign(line, { probeHoldMs: hold, nextProbeAt: Math.max(line.nextProbeAt ?? 0, now + hold), okRun: 0, full: false, ...bounce ? { probedAt: undefined } : {} })
}

/** Tighten concurrency by 1 (group-level for multi-key auto groups, per-line for single-key groups; P2-12, INV-03d). */
export function tightenConcurrency(state: LinesState, line: Line, now: number, bounce: boolean): boolean {
  const pool = state.readBindings && state.sharedLimits().get(line.ep.group), gid = pool?.tag ?? line.ep.group
  if (state.paid(line) || line.fixed !== undefined || pool?.fixed || state.modes.groups[line.ep.group] === 'fixed') return false
  if (now - Math.max(line.decAt, state.groupDecAt.get(gid) ?? 0) < DEC_GAP_MS) return false
  const grouped = pool || [...state.lines.values()].filter(l => l.ep.group === gid && state.on(l.ep)).length > 1
  if (grouped) {
    const curG = pool?.limit ?? state.groupCap(gid)
    if (curG <= 1) return false
    const nextG = Math.max(1, curG - 1)
    state.groupLearned.set(gid, nextG); state.groupDecAt.set(gid, now)
    if (!pool) line.limit = Math.min(line.limit, nextG)
  } else {
    if (line.limit <= 1) return false
    line.limit = Math.max(1, line.limit - 1)
  }
  line.decAt = now
  holdRecover(line, now, bounce)
  save(state, 'lines', 1_000)
  return true
}

/** Bounded single delayed re-probe for recently-healthy Go accounts returning 401/403 right at monthly reset boundary (P2-18). */
export function maybeScheduleGoBoundaryProbe(state: LinesState, line: Line, reason: 'auth' | 'permission', now: number): void {
  if (state.paid(line)) return
  const ch = state.d.registry.get(line.ep.route)
  if (ch?.quota !== GO_PROVIDER && ch?.snapshotCheck !== GO_PROVIDER) return
  if (line.lastOkAt === undefined || now - line.lastOkAt > GO_RECENT_OK_MS) return
  const month = line.meter?.windows?.find(w => ['monthly', 'month', '30d'].includes(w.key.toLowerCase()))
  const resetAt = month?.resetsAt ? Date.parse(month.resetsAt) : NaN
  if (!Number.isFinite(resetAt) || Math.abs(now - resetAt) > GO_BOUNDARY_MS) return
  const key = Math.round(resetAt / 3_600_000)
  if (line.boundaryProbedAt === key) return
  line.boundaryProbedAt = key
  line.boundaryProbe = { at: now + WAIT.readEveryMs, key, reason }
}

/** Record per-model prompt cache samples (P2-15); DSH omits both zero and unknown reads. */
export function recordCacheSample(state: LinesState, own: Own, usage: Result['usage']): void {
  const { inputTokens, cacheReadTokens, cacheWriteTokens = 0 } = usage ?? {}
  if (finite(inputTokens) && inputTokens >= 0 && finite(cacheWriteTokens) && cacheWriteTokens >= 0
    && (cacheReadTokens === undefined || finite(cacheReadTokens) && cacheReadTokens >= 0)) {
    const input = inputTokens + (cacheReadTokens ?? 0) + cacheWriteTokens
    if (finite(input) && input >= 1_000) {
      state.changed?.()
      const samples = own.cacheSamples ??= [], cursor = own.cacheCursor ?? 0
      samples[cursor] = { input, cacheRead: cacheReadTokens, revision: state.version }
      own.cacheCursor = (cursor + 1) % CACHE_WINDOW
    }
  }
}

/** Update per-model speed/TTFT/TPS telemetry, degradation streak, low-concurrency baseline, and downward protection valve. */
export function updateOkMetrics(
  state: LinesState, line: Line, own: Own, r: Result, now: number, effBusy: number,
): { tightened: boolean; rawTps: number | undefined; coldPrefill: boolean } {
  const m = r.metrics
  const inputTokens = r.usage?.inputTokens
  let rawTps: number | undefined
  let coldPrefill = false
  if (m && finite(m.ttftMs) && m.ttftMs >= 0) {
    const outTok = finite(m.outputTokens) && m.outputTokens > 0 ? m.outputTokens : undefined
    const genMs = finite(m.genMs) && m.genMs > 0 ? m.genMs : undefined
    coldPrefill = finite(inputTokens) && inputTokens >= COLD_PREFILL_EXEMPT_TOKENS
    const hasTps = outTok !== undefined && outTok >= FEW_WORDS && genMs !== undefined && genMs >= MIN_GEN_MS
    const ttftOnly = m.genMs === undefined && m.totalMs === undefined && !('outputTokens' in m) && own.tps === undefined
    // CORE-07: guard missing/zero outputTokens, genMs <= 0, and 100k+ cold prefills from poisoning own.score / own.ttft.
    if (!coldPrefill) {
      if (hasTps || ttftOnly) {
        const raw = hasTps ? m.ttftMs + (genMs! / outTok!) * 500 : m.ttftMs
        const score = own.score === undefined ? raw : clamp(raw, own.score / SPEED_STEP, own.score * SPEED_STEP)
        if (finite(score)) {
          own.score = own.score === undefined ? score : own.score * 0.7 + score * 0.3
          own.samples++
          own.speedAt = now
        }
      }
      const clampedTtft = own.ttft === undefined ? m.ttftMs : clamp(m.ttftMs, own.ttft / SPEED_STEP, own.ttft * SPEED_STEP)
      own.ttft = own.ttft === undefined ? clampedTtft : own.ttft * 0.7 + clampedTtft * 0.3
      state.changed?.()
    }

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

    // INV-03c: solo requests (effBusy === 1) never trigger degradation tightening; multi-key group overlap counts (P2-12).
    if (effBusy >= 2) {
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
    if (effBusy <= 2) {
      if (rawTps !== undefined && (own.baseTps === undefined || effBusy <= 1 || !tpsMild)) {
        const b = own.baseTps === undefined ? rawTps : clamp(rawTps, own.baseTps / SPEED_STEP, own.baseTps * SPEED_STEP)
        own.baseTps = own.baseTps === undefined ? b : own.baseTps * 0.7 + b * 0.3
      }
      if (!coldPrefill && (own.baseTtft === undefined || effBusy <= 1 || !ttftMild)) {
        const b = own.baseTtft === undefined ? m.ttftMs : clamp(m.ttftMs, own.baseTtft / SPEED_STEP, own.baseTtft * SPEED_STEP)
        own.baseTtft = own.baseTtft === undefined ? b : own.baseTtft * 0.7 + b * 0.3
      }
    }

    // Downward protection valve: tighten concurrency on sustained severe degradation (>=120s cooldown, floor >= 1).
    if (effBusy >= 2 && (own.severeRun ?? 0) >= DEGRADED_STREAK && tightenConcurrency(state, line, now, line.probedAt !== undefined)) {
      own.severeRun = 0
      own.degradedRun = 0
      own.degradedAt = undefined
      own.qualityUntil = now + QUALITY_HOLD_MS
      own.qualityReason = tpsSev ? 'tps' : 'ttft'
      return { tightened: true, rawTps, coldPrefill }
    }
  }
  return { tightened: false, rawTps, coldPrefill }
}

/** A Go window is used up when upstream says so: not `ok`, or full (0.2.23–0.3.0 stopped at 90%, a margin no provider
 * asked for; a 429 at the edge still moves the request before any output). The balance share reads the percent. */
const SPENT_PERCENT = 100
const blockingOf = (m: LiveMeter | undefined) => (m?.windows ?? []).filter(w => w.status !== 'ok' || w.percent >= SPENT_PERCENT)
const resetTimes = (windows: NonNullable<LiveMeter['windows']>) => windows.map(w => Date.parse(w.resetsAt ?? '')).filter(Number.isFinite)

/** Rule 3: is the quota this reading shows used up, and when is it read again. */
export function spentOf(m: LiveMeter, now: number, was?: Line['spent'], route?: string): Line['spent'] {
  const blocking = blockingOf(m)
  // An expired reading alone is not a refusal. An explicit account limit or unproven spend policy still applies to open windows.
  if (m.windows?.length && !blocking.length && m.reason !== 'INSUFFICIENT_CREDITS' && m.reason !== 'SUBSCRIPTION_UNPROVEN') return undefined
  const at = resetTimes(blocking), why = m.billingUnverified ? { billing: true as const } : {}
  if (!at.length) {
    const minUsd = route === undefined ? 1 : minUsdWarnOf(route)
    const floor = minUsd !== undefined && !m.windows?.length && m.reason !== 'INSUFFICIENT_CREDITS'
      && (m.includedUsd ?? 0) > 0 && (m.includedUsd ?? 0) < minUsd
    return { look: now + WAIT.readEveryMs, ...floor ? { floor: true as const } : {}, ...why }
  }
  if (at.every(t => t > now)) {
    const back = Math.min(Math.max(...at), now + MAX_REST_MS)
    return { back, look: back, ...why }
  }
  const late = (was?.late ?? 0) + 1
  const back = now + Math.min(WAIT.restMaxMs, WAIT.lateLookMs * 2 ** (late - 1))
  return { back, look: back, late, ...why }
}

export type LineFacts = Partial<Pick<Line, 'paused' | 'chatDenied' | 'spent' | 'restUntil' | 'restKind' | 'guess' | 'retrySource' | 'recheck' | 'meter' | 'reading' | 'answered'>> & {
  ep?: Pick<Line['ep'], 'route'>; route?: LiveRoute
  busy: number; limit: number; atCapacity?: boolean; on: boolean; metered: boolean; insufficient?: boolean; confirm?: boolean; problem?: string | undefined; monthlyResetDay?: number
  manual?: LiveStatus['manual'] | 'fault' | 'consent'
}

/** When a resting line comes back, as the user is told: for a used-up quota the window's own reset, however far,
 * or the end of the balance's month (Ollama). undefined: nobody said. */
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
const PAUSE_KIND = { auth: 'key', login: 'signin', permission: 'permission', region: 'permission', model: 'model' } as const satisfies Record<Pause, LiveStatusKind>
export const mismatchedBinding = (problem?: string) => problem === 'UNAPPROVED_PROVIDER_TARGET' || problem === 'INVALID_PROVIDER_BINDING'
const PROBLEM_KIND: Readonly<Record<string, LiveStatusKind>> = { PROVIDER_REMOVED: 'gone', MODEL_NOT_CONFIGURED: 'model', MODEL_ABSENT: 'absent', LOGIN_CANNOT_PAY: 'login', CATALOG_UNREADABLE: 'fault' }
const REST_KIND = { rate: 'rate', fault: 'fault', quota: 'quota', billing: 'balance' } as const satisfies Record<Rest, LiveStatusKind>

/** The one judgement of a line's state, from what the router already knows: what only a person can fix, then what comes
 * back by itself, then work, then the reading. It decides nothing: choose.ts never looks at it. */
export function statusOf(l: LineFacts, now: number): LiveStatus {
  if (l.on && l.problem === 'PAYMENT_SOURCE_UNAVAILABLE') return { kind: 'unset', paymentSourceUnavailable: true }
  if (l.insufficient) return { kind: 'balance' }
  const missing = l.problem === undefined ? undefined : PROBLEM_KIND[l.problem] ?? 'unset'
  if (!l.on) return { kind: missing === 'login' || l.problem === 'PROVIDER_NOT_CONFIGURED' ? missing! : 'off' }
  if (l.problem === 'WINDOW_TOO_SMALL') return { kind: 'model', windowTooSmall: true }
  if (isAddressIssue(l.problem)) return { kind: 'fault', bindingMismatch: true, addressIssue: l.problem }
  if (mismatchedBinding(l.problem)) return { kind: 'fault', bindingMismatch: true }
  if (isUnverifiablePlan(l.ep?.route ?? l.route)) return { kind: 'off', unsupportedPlan: true }
  if (missing && l.manual !== 'fault' && l.manual !== 'consent') return { kind: missing, ...l.manual ? { manual: l.manual } : {} }
  if (l.paused !== undefined) return { kind: PAUSE_KIND[l.paused] }
  if (l.confirm) return { kind: 'off', confirm: true }
  const m = l.meter, reset = l.spent && saidBack(l)
  // Past its reset, a reading from before it says nothing any more: the next request reads again and goes out.
  if (reset && reset <= now && !m!.quotaUnknown && (m!.lastAttemptAt ?? m!.checkedAt) < reset) l = { ...l, spent: undefined }
  if (l.spent || (l.restUntil ?? 0) > now) {
    const route = l.route ?? l.ep?.route
    const minUsd = route === undefined ? 1 : minUsdWarnOf(route)
    const floor = l.spent?.floor === true || (
      minUsd !== undefined && !m?.windows?.length && m?.reason !== 'INSUFFICIENT_CREDITS'
      && (m?.includedUsd ?? 0) > 0 && (m?.includedUsd ?? 0) < minUsd
    )
    const kind = !l.spent ? REST_KIND[l.restKind ?? 'fault'] : floor ? 'floor' : 'quota'
    // Once the limiting period has ended, a failed check says nothing about the new one.
    if (l.spent?.unread || (l.spent && !l.spent.billing && (m?.readFailed || m?.quotaUnknown) && reset !== undefined && reset <= now)) {
      return { kind, usagePending: true }
    }
    const until = saidBack(l)
    return {
      kind, ...until !== undefined ? { until } : kind !== 'balance' && l.monthlyResetDay ? { day: l.monthlyResetDay } : {},
      ...kind === 'rate' && l.retrySource ? { source: l.retrySource } : {}, ...l.spent?.billing ? { billing: true } : {},
    }
  }
  const refused = m?.readFailed ? READ_REFUSED[m.reason ?? ''] : undefined
  if (refused && (l.metered || refused === 'key') && !l.answered) return { kind: refused }
  if (l.recheck === 'reading') return { kind: 'rate' }
  if (l.atCapacity || (l.busy > 0 && l.busy >= l.limit)) return { kind: 'full' }
  if (l.busy > 0) return { kind: 'running' }
  const warning = l.chatDenied ? { chatDenied: true as const } : {}
  if (!l.metered || m?.quotaUnknown) return { kind: 'ok', ...warning }
  if (!m) return { kind: 'stale', ...l.reading && { reading: true as const }, ...warning }
  const kind = m.readFailed ? 'unread' : isOld(m, now) ? 'stale' : 'ok'
  return { kind, ...kind !== 'ok' && l.reading && { rereading: true as const }, ...warning }
}

/** Nearest to taking work first. Several keys of an account, or accounts of a line: as long as one can work, it works. */
const NEAREST: readonly (readonly LiveStatusKind[])[] = [
  ['running'], ['ok'], ['unread', 'stale'], ['full'], ['rate', 'quota', 'floor', 'fault'], ['balance', 'key', 'signin', 'permission', 'model'],
  ['gone'], ['unset', 'login'], ['absent'], ['off'],
]
const ORDER = NEAREST.flat()
export function nearestStatus(all: readonly LiveStatus[], busy: boolean): LiveStatus {
  const place = (s: LiveStatus) => NEAREST.findIndex(kinds => kinds.includes(s.chatDenied ? 'stale' : s.kind))
  const best = [...all].sort((a, b) => place(a) - place(b) || Number(!!a.chatDenied) - Number(!!b.chatDenied) || (a.until ?? Infinity) - (b.until ?? Infinity)
    || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))[0] ?? { kind: 'off' as const }
  return busy && place(best) <= 2 ? { kind: 'running' } : best
}

/** P2-14: separate next-probe backoff from future `back` time. Passive reads preserve future `look`;
 * due/early re-checks back off exponentially (10s -> 20s -> 40s ... capped at 5m) while keeping spent intact. */
export function nextSpentFail(spent: NonNullable<Line['spent']>, now: number): NonNullable<Line['spent']> {
  const fail = (spent.fail ?? 0) + 1
  const delay = Math.min(SPENT_FAIL_MAX_MS, WAIT.lateLookMs * 2 ** (fail - 1))
  if (spent.look > now) return { ...spent, fail, look: Math.max(spent.look, now + delay) }
  return { ...spent, fail, look: now + delay }
}
