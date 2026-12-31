/** How a line is doing: how long it rests, how many it takes at once, when it is good again (rules 2, 3 and 5, lines.ts).
 *  - Cooling (learn): 2 s × 2^(strikes-1) up to 60 s (rate limits 30 s), or as long as upstream said, never shorter.
 *  - Out of quota (read, spentOf): from the reading that says used up until a newer one says it is back.
 *  - Paused, for a key, a permission or the model: until DSH's settings change, the user refreshes (lift), or their next
 *    message gets through.
 *  - No answer at all may be the network: read at once, and again while someone waits. Once that gets through, no line was
 *    to blame (backOn).
 * Refused for rate → one seat less; steady at full use → one more. Speed from every success (learn). */
import { waitFor } from './wait-for.ts'
import { isOfficialBalanceRoute } from './channels.ts'
import { keyNamed } from './channels-helpers.ts'
import type { KeyHealth } from './lines-types.ts'
import type { LiveMeter } from './contracts.ts'
import { OFFICIAL_EMPTY, isPause, redactSecrets } from './failures.ts'
import {
  DEC_GAP_MS, MAX_RECOVER_HOLD_MS, MAX_REST_MS, RECOVER_HOLD_MS, READ_REFUSED,
  holdRecover, isOld, jittered, maybeScheduleGoBoundaryProbe, nextSpentFail,
  recordCacheSample, saidBack, spentOf, tightenConcurrency, updateOkMetrics,
} from './line-health-helpers.ts'
import { WAIT, finite, meterReadDue, owns, silent, workMeterVerified, type Line, type LinesState, type Own, type Result } from './lines-state.ts'
import { disableOfficialInsufficient, syncPlan } from './owner-settings.ts'
import { SPENT_HOLD_MS, save, savedSpentOf } from './state-files.ts'

export { READ_REFUSED, isOld, saidBack }
export type { LineFacts } from './line-health-helpers.ts'

/** These say something about the account, whatever model asked: its key, its rate limit, its quota, its billing. */
const OF_ACCOUNT: ReadonlySet<string> = new Set(['refused:auth', 'refused:rate', 'refused:quota', 'refused:billing'])

/** An in-flight response belongs to its original key, even if its row was removed. Keep the latest deadline.
 * A refusal on the usage page or on just one model says nothing about another configuration. */
export function noteRefusal(key: KeyHealth, r: Result, owner?: Line['acct']): void {
  if (r.state !== 'refused' || r.ofModel || !OF_ACCOUNT.has('refused:' + r.reason)) return
  if (r.reason === 'auth') {
    key.denied = owner ?? { restUntil: 0, strikes: 0, keyDenied: true, paused: 'auth' }
    return
  }
  if (!owner) {
    const told = finite(r.retryMs) && r.retryMs > 0 ? Math.min(r.retryMs, MAX_REST_MS) : undefined
    const ms = r.reason === 'billing' ? WAIT.unattendedMs : told ?? jittered(WAIT.restMs)
    owner = { restUntil: Date.now() + ms, strikes: 1, guess: !told,
      restKind: r.reason === 'quota' ? 'quota' : r.reason === 'rate' ? 'rate' : 'billing' }
  }
  if (!key.rest || owner.restUntil > key.rest.restUntil) key.rest = owner
}

/** `own`: the line's record with the model that was asked; for Flash 1214 the line itself. */
export function learn(
  state: LinesState, line: Line, own: Own, r: Result, wasBusy: number, login: boolean, aux = false, fullSilent = false, wasGroupBusy = wasBusy,
): void {
  // INV-08a: auxiliary calls are 100% isolated — neither failures nor metrics may mutate line health, cooldowns, limits or baselines.
  if (aux) return
  const kind = r.state === 'refused' ? `refused:${r.reason ?? 'other'}` : r.state
  const now = Date.now(), effBusy = Math.max(wasBusy, wasGroupBusy)
  if (r.state === 'ok') {
    line.lastOkAt = now
    line.boundaryProbe = undefined
    recordCacheSample(state, own, r.usage)
    if (line.meter?.readFailed) line.answered = true
    // P1-06: clear only this model's own failure/silence state + account-level strikes (never clear sibling model strikes/silence).
    own.strikes = 0
    own.silent = false
    if (own.restUntil <= now) own.restKind = own.retrySource = undefined
    line.acct.strikes = 0
    if (line.acct.restUntil <= now) line.acct.restKind = line.acct.retrySource = undefined
    const { tightened, rawTps, coldPrefill } = updateOkMetrics(state, line, own, r, now, effBusy)
    if (tightened) return
    const m = r.metrics
    // INV-03a: bounded recovery back to configured epCap/groupCap after steady healthy full use; never climbs above configured cap.
    line.okRun++
    const pool = state.readBindings && state.sharedLimits().get(line.ep.group)
    const gid = pool?.tag ?? line.ep.group, cfgGCap = pool?.ceiling ?? state.configuredGroupCap(gid)
    const epCap = Math.min(state.cap(line.ep.route), state.configuredGroupCap(line.ep.group), Math.max(1, Math.round(line.ep.limit)))
    const curGCap = pool?.limit ?? state.groupCap(gid)
    const groupTight = state.groupLearned.has(gid) && curGCap < cfgGCap
    if (line.limit >= epCap && !groupTight && now - Math.max(line.decAt, line.probedAt ?? 0) >= MAX_RECOVER_HOLD_MS) {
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
    let due = line.nextProbeAt ?? line.decAt + RECOVER_HOLD_MS
    // A second alias may be the first to succeed after a refusal. It inherits the same probe hold.
    if (pool && groupTight) for (const peer of state.lines.values()) {
      if (pool.groups.has(peer.ep.group)) due = Math.max(due, peer.nextProbeAt ?? 0)
    }
    if (!state.paid(line) && line.fixed === undefined && line.full && healthy && (line.limit < epCap || groupTight)
      && line.okRun >= Math.max(4, line.limit * 2) && now >= due
      && now - Math.max(line.decAt, state.groupDecAt.get(gid) ?? 0) >= DEC_GAP_MS && now - state.probeAt >= WAIT.probeGapMs) {
      state.probeAt = now
      line.probedAt = now
      if (groupTight) {
        const nextG = Math.min(cfgGCap, curGCap + 1)
        if (nextG >= cfgGCap) state.groupLearned.delete(gid)
        else state.groupLearned.set(gid, nextG)
      }
      if (line.limit < epCap) line.limit++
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
  // P1-06: separate account-level health (401/429/quota/billing) from per-model failures/silence (5xx/connect/unknown).
  const isAccount = OF_ACCOUNT.has(kind) && !r.ofModel
  const at = isAccount ? line.acct : own
  if (!isAccount) own.silent = !state.paid(line) && (kind === 'refused:connect' || r.state === 'unknown') && (own.restUntil <= now || own.guess === true)
  if (isAccount) {
    line.okRun = 0
    if (kind === 'refused:auth' || kind === 'refused:billing') line.answered = undefined
  } else if (kind === 'refused:permission' || kind === 'refused:region') {
    line.answered = undefined
  }
  if (r.state === 'refused' && isPause(r.reason)) {
    // A person has to fix it: no retries on a timer. A key or settings change in DSH, ↻ 刷新, or their next message lifts it.
    at.paused = login && r.reason === 'auth' ? 'login' : r.reason
    if (isAccount) line.acct.keyDenied = true
    if (r.reason === 'auth' || r.reason === 'permission') maybeScheduleGoBoundaryProbe(state, line, r.reason, now)
    return
  }
  const freshBurst = at.restUntil <= now
  // Downward protection on HTTP 429: one step down per 120 s, floor >= 1. Tracks group overlap on multi-key accounts (P2-12).
  if (!state.paid(line) && kind === 'refused:rate' && freshBurst && line.fixed === undefined) {
    const dropped = effBusy >= 2 && tightenConcurrency(state, line, now, line.probedAt !== undefined)
    if (!dropped) holdRecover(line, now, false)
  }
  const strikes = freshBurst ? at.strikes++ : Math.max(0, at.strikes - 1)
  const base = fullSilent && own.silent ? WAIT.restMs * 5 : WAIT.restMs
  const backoff = Math.min(kind === 'refused:rate' ? WAIT.rateMaxMs : WAIT.restMaxMs, base * 2 ** strikes)
  const told = finite(r.retryMs) && r.retryMs > 0 ? Math.min(r.retryMs, MAX_REST_MS) : undefined
  const ms = kind === 'refused:billing' ? WAIT.unattendedMs : told ?? jittered(backoff)
  const until = now + ms
  if (until > at.restUntil) {
    at.restUntil = until
    at.backoffMs = told === undefined && kind !== 'refused:billing' ? ms : undefined
    at.restKind = kind === 'refused:quota' ? 'quota' : kind === 'refused:rate' ? 'rate'
      : kind === 'refused:billing' ? 'billing' : 'fault'
    at.guess = told === undefined
    at.retrySource = kind === 'refused:rate' ? (told === undefined ? 'router' : 'provider') : undefined
  }
  // It may have been the whole plan after all. Then its reading says so, and alone says when it is back.
  if (r.ofModel) void read(state, line).then(() => { if (line.spent && own.restUntil === until) own.restUntil = 0 })
  if (kind === 'refused:quota' && told === undefined) {
    // A slow quota reading can outlast our guessed rest. Wait for its answer before sending again.
    if (state.d.check && state.canRead(line)) line.recheck = 'reading'
    void read(state, line)
  }
  // Read now, so that a later reading can tell it was paid since, or the network came back (read).
  if (kind === 'refused:billing' || own.silent) void read(state, line)
  // Rule 3: a rate refusal may be the quota running out; its reading is taken again before new work (lines-queue.ts serve).
  if (kind === 'refused:rate' && !state.paid(line) && state.d.check) line.recheck = 'due'
}

// Only these fixed diagnostics can leave a failed check. Unknown exception text may contain a secret.
const READ_CODES = new Set([
  'CREDENTIAL_UNAVAILABLE', 'INVALID_CREDENTIAL', 'NOT_CONFIGURED', 'PROVIDER_CHANGED', 'INVALID_PROVIDER_BINDING',
  'UNAPPROVED_PROVIDER_TARGET', 'MODEL_NOT_CONFIGURED', 'FLASH_1214_NOT_CONFIRMED', 'METER_UNAVAILABLE',
  'INCLUDED_USAGE_UNKNOWN', 'SUBSCRIPTION_UNPROVEN', 'BILLING_DENIED', 'INVALID_RESPONSE', 'STALE_PERIOD',
  'RATE_LIMITED', 'DEGRADED', 'Timeout', 'TIMEOUT', 'QUOTA_UNAVAILABLE', 'FORBIDDEN', 'AUTH_INVALID', 'INVALID_WINDOW',
  'CHUTES_NO_SUBSCRIPTION', 'CHUTES_TIER_TOO_LOW', 'CHUTES_BALANCE_POSITIVE', 'CHUTES_INVOICE_ENABLED',
  'CHUTES_ME_FORBIDDEN', 'VENICE_USD_BALANCE_POSITIVE', 'QUOTA_EXHAUSTED', 'REDIRECT_BLOCKED', 'RESPONSE_TOO_LARGE',
])
function failRead(state: LinesState, line: Line, rawReason: string): void {
  const now = Date.now()
  // A failed read neither brings a used-up line back nor is retried at once (P2-14).
  if (line.spent) line.spent = nextSpentFail(line.spent, now)
  if (line.workRead) {
    line.workRead = line.workRead.tries < 2
      ? { tries: line.workRead.tries, nextAt: now + WAIT.restMs }
      : { tries: line.workRead.tries, nextAt: Infinity, failedAt: now }
  }
  // Redacted before it is cut: the reason goes to the panel and the Bridge, and an upstream error may hold a key.
  const reason = redactSecrets(rawReason).slice(0, 60) || '没读到用量'
  const ch = state.d.registry.get(line.ep.route)
  const strictKey = Boolean(ch?.catalog?.credentialKind && ch.catalog.credentialKind !== 'bearer' && ch.catalog.credentialKind !== 'bearer-ark')
  if ((reason === 'INVALID_CREDENTIAL' && strictKey) || (reason === 'SERVICE_HTTP_401' && !line.answered && ch?.custom)) line.acct.paused ??= 'auth'
  // That page answered, if only to refuse: not the network, and it is not asked again and again.
  if (reason.startsWith('SERVICE_HTTP_')) for (const own of owns(line)) own.silent = false
  if (line.meter) {
    const { quotaUnknown: _q, proof: _proof, ...prev } = line.meter
    line.meter = { ...prev, reason, readFailed: true, stale: true, lastAttemptAt: now }
  } else {
    line.meter = { eligible: false, reason, checkedAt: now, readFailed: true }
  }
}

/** Is this still the key the user confirmed the account with (plan-consent.ts)? */
async function checkKey(state: LinesState, line: Line): Promise<void> {
  if (await state.consent.check(line.ep.id)) save(state, 'consent')
  state.wake()
}
/** A key, a provider or an account may be another one now: the confirmed accounts stand still until that is looked at. */
export function recheckConsent(state: LinesState): void {
  const { store, registry } = state.d
  if (!state.consent.recheck(state.lines.keys(), () => !store.planStamp || store.planStamp()?.revision === state.storedPlan.revision)) {
    syncPlan(state)
    return
  }
  if (!store.unreadable && !store.incomplete) {
    let changed = state.consent.keepOnly(state.lines.keys())
    if (store.planStamp) for (const [id, line] of state.lines) {
      if (registry.get(line.ep.route)?.catalog?.overageConsent && state.consent.recover(id)) changed = true
    }
    if (changed) save(state, 'consent')
  }
  for (const line of state.lines.values()) {
    if (!line.ep.enabled || !state.consent.has(line.ep.id)) continue
    // Begun at once, so that a message waiting for this account waits for the answer too.
    if (line.reading || !state.canRead(line)) void checkKey(state, line)
    else void read(state, line)
  }
}

const meterSources = new WeakMap<LiveMeter, { route: string; provider: string; baseURL: string; rekeyed: number; account?: string }>()
export const meterSource = (meter: LiveMeter) => meterSources.get(meter)

function clearMeter(state: LinesState, line: Line) {
  if (line.meter) meterSources.delete(line.meter)
  line.meter = undefined
  line.readAt = 0
  line.lifted = ++state.lifts
}

/** A saved key may be the very same one. Drop the old numbers and reset date, but an exhausted
 * plan still needs a fresh reading before use, and a refused chat still needs a successful reply. */
export function credentialSaved(state: LinesState, id: string): void {
  const line = state.lines.get(id)
  if (!line) return
  const pool = state.readBindings && state.sharedLimits().get(line.ep.group)
  if (pool) { state.groupLearned.delete(pool.tag); state.groupDecAt.delete(pool.tag) }
  clearMeter(state, line)
  line.answered = undefined
  if (line.spent) line.spent = { look: 0, unread: true }
}

/** Drop a line's cached meter/proof and trigger a fresh reading when its live credential changed. */
export function invalidateProof(state: LinesState, id: string, reread = true): void {
  const line = state.lines.get(id)
  if (!line) return
  clearMeter(state, line)
  if (reread && state.current(line) && state.canRead(line)) void read(state, line)
  state.wake()
}

export function read(state: LinesState, line: Line, model?: string, gateway?: AbortSignal): Promise<void> {
  // A timer or a queued microtask may outlive the switch in another DSH window.
  if (state.d.check && !line.reading) syncPlan(state)
  if (!state.current(line)) return Promise.resolve()
  if (!state.d.check || line.reading || !state.canRead(line, model)) return line.reading ?? Promise.resolve()
  const ep = line.ep, gen = line.lifted, previous = line.readAt, asked = line.recheck
  const signal = gateway ? AbortSignal.any([state.end.signal, gateway]) : state.end.signal
  let stale = false
  const started = line.readAt = Date.now()
  const rekeyed = state.replay?.seen.get(ep.id)?.rekeyed ?? 0
  // A reading counts for the key the user confirmed, so look at that key first.
  const { check } = state.d, checking = state.consent?.has(ep.id) ? checkKey(state, line).then(() => {
    syncPlan(state)
    return !signal.aborted && state.current(line) && state.canRead(line, model) ? check(ep, signal) : undefined
  }) : check(ep, signal)
  line.reading = (gateway ? waitFor(checking, { signal }) : checking).then(b => {
    if (!b || typeof b === 'symbol' || signal.aborted || !state.current(line)) return
    if (line.lifted !== gen) { stale = true; return }
    if (b.transientError === true) { failRead(state, line, b.reason?.trim() ? b.reason : 'QUOTA_UNAVAILABLE'); return }
    if (b.proof) {
      const target = state.safeTarget(line, model)
      if (!target || target.route !== b.route || target.provider !== b.provider || target.baseURL !== b.baseURL || target.model !== b.model) {
        failRead(state, line, 'PROVIDER_CHANGED')
        return
      }
    }
    const { account, route: _r, provider: _p, model: _m, baseURL: _u, transientError: _t, ...meter } = b
    const broke = line.spent !== undefined || (line.meter?.readFailed === true && READ_REFUSED[line.meter.reason ?? ''] === 'balance')
    // Neither its send nor the reading before got through, and this one did.
    if (!gateway && silent(line) && line.meter?.readFailed && b.quotaUnknown !== true) backOn(state, line)
    const prevMeter = line.meter
    const now = Date.now()
    // A missing optional key explicitly ends monitoring for this binding. A failed read never does.
    const unmetered = b.eligible && b.reason === 'QUOTA_KEY_NOT_CONFIGURED'
      && state.d.registry.get(ep.route)?.catalog?.quotaCredential?.optional === true
    const unknown = b.quotaUnknown === true && !unmetered
    if (unknown && line.spent !== undefined && prevMeter) {
      const { readFailed: _rf, proof: _proof, reason: prevReason, ...prev } = prevMeter
      const windows = meter.windows ?? prev.windows
      const reason = meter.reason ?? (READ_REFUSED[prevReason ?? ''] ? undefined : prevReason)
      line.meter = { ...prev, ...meter, checkedAt: prev.checkedAt, stale: true, lastAttemptAt: now, ...(windows ? { windows } : {}), ...(reason ? { reason } : {}) }
    } else {
      line.meter = meter
      meterSources.set(meter, { route: b.route, provider: b.provider, baseURL: b.baseURL, rekeyed, ...(account ? { account } : {}) })
    }
    line.answered = undefined
    if (!unknown) line.workRead = undefined
    // A healthy reading begun after a 429 answers it, whoever asked. The gateway never queues, so nothing else would.
    if (asked && b.eligible && b.quotaUnknown !== true) line.recheck = undefined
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
      if (unknown) {
        line.spent = line.spent ? nextSpentFail(line.spent, now) : undefined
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
    if (broke && b.quotaUnknown !== true && b.eligible
      && ((line.acct.restKind === 'billing' && line.acct.restUntil > now) || owns(line).some(o => o.restKind === 'billing' && o.restUntil > now))) {
      lift(state, line)
    }
  }, (e: unknown) => {
    if (signal.aborted || !state.current(line)) return
    if (line.lifted !== gen) { stale = true; return }
    const code = e instanceof Error ? e.message : ''
    failRead(state, line, !gateway && (READ_CODES.has(code) || /^SERVICE_HTTP_\d{3}$/.test(code)) ? code : 'QUOTA_UNAVAILABLE')
  }).finally(() => {
    line.reading = undefined
    if (gateway?.aborted) {
      if (line.recheck === 'reading') line.recheck = 'due' // No answer came. DSH reads again for whoever waits.
      if (line.lifted === gen && line.readAt === started) line.readAt = previous
      if (state.current(line)) state.wake()
      return
    }
    // The reading a 429 asked for is in (or failed, which proves nothing either way): the line may take work again.
    if (line.recheck === 'reading') line.recheck = undefined
    // 读到一半换了设置或密钥，那次读数作废：补读一次。
    if (stale && !gateway && state.current(line) && state.canRead(line, model)) void read(state, line, model)
    if (state.current(line)) state.wake()
  })
  state.changed?.()
  return line.reading
}

/** Execute the single delayed Go monthly-boundary re-probe (P2-18). Lifts pause only if quota check confirms access. */
export async function boundaryReprobe(
  state: LinesState, line: Line, probe: NonNullable<Line['boundaryProbe']>,
): Promise<void> {
  if (!state.current(line)) return
  if (state.d.check && state.canRead(line)) {
    await read(state, line)
    if (!state.current(line) || line.meter?.readFailed || line.meter?.quotaUnknown === true) return
  }
  let cleared = false
  if (line.acct.paused === probe.reason) { line.acct.paused = line.acct.keyDenied = undefined; cleared = true }
  for (const own of owns(line)) if (own.paused === probe.reason) { own.paused = undefined; cleared = true }
  if (cleared) {
    line.lifted = ++state.lifts
    state.wake()
  }
}

/** The network is back for this account: it starts afresh. The others that went silent are read at once, each to come
 * back by its own reading. Who waits holds nothing against a subscription any more, and has its two minutes for its own
 * account from now on. */
function backOn(state: LinesState, line: Line): void {
  lift(state, line, owns(line).filter(o => o.silent))
  for (const l of state.lines.values()) if (silent(l)) {
    void read(state, l)
    if (silent(l) && l.reading) l.recheck = 'reading'
  }
  const official = (of: ReadonlySet<string>) => new Set([...of].filter(x => isOfficialBalanceRoute(state.lines.get(x)?.ep.route ?? x)))
  for (const w of state.queue) {
    const { avoid, rest } = w.want
    w.beforeRecovery ??= w.since
    w.since = Date.now()
    w.want.avoid = official(avoid)
    if (rest) w.want.rest = { ...rest, endpoints: official(rest.endpoints) }
  }
}

/** A fresh chance for a line, for the steps it refused too (choose.ts refused). */
function lift(state: LinesState, l: Line, of?: Own[]): void {
  if (of === undefined) {
    Object.assign(l.acct, { restUntil: 0, strikes: 0, paused: undefined, keyDenied: undefined, restKind: undefined, retrySource: undefined, guess: undefined })
    const key = state.keyOf(l)
    if (key) key.rest = key.denied = undefined
    l.boundaryProbe = undefined
    l.recheck = undefined
  }
  for (const own of of ?? owns(l)) Object.assign(own, { restUntil: 0, strikes: 0, paused: undefined, silent: false })
  l.lifted = ++state.lifts
}

/** Saving a different credential does not invalidate a reading whose source is still known.
 * Unresolved slots, settings changes and expired readings use the full recheck path. */
function unaffectedReadings(state: LinesState, changedRef?: string) {
  const keep = new Set<string>()
  if (!changedRef || !keyNamed(changedRef) || !state.readBindings) return keep
  const now = Date.now()
  try {
    for (const b of state.readBindings(state.plan.endpoints)) {
      if (!keyNamed(b.ref) || b.ref.toLowerCase() === changedRef.toLowerCase()) continue
      const line = state.lines.get(b.id), m = line?.meter
      if (!line || !m || !line.ep.enabled || line.spent || state.paid(line) || state.needsConsent(line)
        || !workMeterVerified(m) || m.checkedAt > now || isOld(m, now) || state.needsProof(line)) continue
      const src = meterSource(m), slot = state.replay.seen.get(b.id)
      if (src && slot?.ref === b.ref && slot.rekeyed === src.rekeyed && b.provider === src.provider
        && b.route === line.ep.route && b.route === src.route && (!b.url || b.url === src.baseURL)) keep.add(b.id)
    }
  } catch { keep.clear() }
  return keep
}

/** Recheck the affected lines, lifting any pause and clearing their old proof. */
export function invalidateProviders(state: LinesState, changedRef?: string): void {
  const keep = unaffectedReadings(state, changedRef)
  for (const l of state.lines.values()) {
    if (keep.has(l.ep.id)) continue
    lift(state, l)
    l.readAt = 0
    if (l.meter) meterSources.delete(l.meter)
    const ch = state.d.registry.get(l.ep.route)
    if (l.meter?.proof || ch?.strictMeter || ch?.catalog?.strictMeter || ch?.catalog?.requireFreshWindows || ch?.catalog?.billingBoundary === 'requires-proof' || ch?.catalog?.overageConsent) l.meter = undefined
    l.answered = undefined
    l.workRead = undefined
    // What the usage page said about the key before says nothing about this one.
    if (!l.spent && l.meter?.readFailed && READ_REFUSED[l.meter.reason ?? '']) l.meter = undefined
    // Out of quota: read again at once, back only when the reading says so (P2-14).
    if (l.spent) {
      l.spent = { ...l.spent, look: 0, fail: 0 }
      if (!l.reading && state.canRead(l)) void read(state, l)
    }
  }
  recheckConsent(state)
  state.wake()
}

/** The user asked: every enabled line gets another chance now, and fresh quota numbers. */
export async function refresh(state: LinesState): Promise<void> {
  const { store } = state.d
  state.consent.recheck(state.lines.keys(), () => !store.planStamp || store.planStamp()?.revision === state.storedPlan.revision)
  const prev = new Map([...state.lines.values()].flatMap(l => l.reading ? [[l, l.reading]] : []))
  for (const l of state.lines.values()) {
    lift(state, l)
    l.workRead = undefined
    if (l.spent) l.spent = { ...l.spent, look: 0, fail: 0 }
  }
  state.wake()
  await Promise.all([...state.lines.values()].map(async l => {
    if (l.ep.enabled && state.consent.has(l.ep.id) && !state.consent.holds(l.ep.id)) await checkKey(state, l)
    if (!state.canRead(l)) return
    if (prev.has(l)) await prev.get(l)
    if (state.current(l) && state.canRead(l)) await read(state, l)
  }))
}

/** Someone has the panel open: keep its quota numbers about a minute fresh (enabled lines only). */
export function seen(state: LinesState, subscriptions = false, only?: ReadonlySet<string>, model?: string): void {
  const now = Date.now()
  for (const l of state.lines.values()) {
    if (only && !only.has(l.ep.route)) continue
    if (state.canRead(l, model) && !(subscriptions && state.paid(l)) && l.acct.paused === undefined && meterReadDue(l.readAt, now, WAIT.readEveryMs)) void read(state, l, model)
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
  if (line && state.canRead(line)) await read(state, line)
  if (line?.reading) await line.reading
  if (!line?.meter || line.meter.readFailed || !state.canRead(line)) throw Error(line?.meter?.reason ?? '没读到用量')
  return line.meter
}
