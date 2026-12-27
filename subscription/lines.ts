/** Flash 1214 · L3 调度核心：账号表、请求队列、席位全生命周期与账号级硬帽视图。
 * 选路决策在 choose.ts，健康与限流在 line-health.ts，共享状态在 lines-state.ts，设置在 owner-settings.ts，视图在 panel-view.ts。 */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LIMIT_GUARD, type EndpointConfig, type EndpointPlan, type LimitMode } from '../src/endpoints.ts'
import { ACCOUNT_PROVIDER, DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, isOfficialBalanceRoute, type BillingKind } from './channels.ts'
import { able, noneOf, subscriptionFree, tryStopped, type Limits } from './choose.ts'
import { isLiveRefusalReason } from './contracts.ts'
import type { LiveMeter, LivePick, LiveRoute, LiveRouteReason, LiveSharePolicy, LiveWaitDetail } from './contracts.ts'
import { noLineError } from './failures.ts'
import { readState } from './files.ts'
import { hasSharedAccountCache } from './profiles/builtin.ts'
import { invalidateProviders, learn, reach, read, refresh, seen, verify } from './line-health.ts'
import { ACTIVE_HOME_MS, CLOSED, SLEPT_MS, WAIT, LinesState, finite, lostAt, offIn, owns, withinWorkRoutes, workFacts } from './lines-state.ts'
import type { AccountBinding, AcquireOptions, Line, LinesDeps, LiveWait, Receipt, Result, Seat, Waiter, Want } from './lines-state.ts'
import {
  disableOfficialInsufficient, parseModes, parseShareSnap, reload, savePlan, setLimitMode, setMonthlyResetDay, setSharePolicy, setTotalLimit, sharePolicy,
  stopOfficial, syncOfficialDefault, type SharePolicyInput,
} from './owner-settings.ts'
import { endFacts, noneWords, reportGone, reportWaits, view, waitDetail, waiting, type LinesView } from './panel-view.ts'
import { canReplay, restoreReplay, syncReplay } from './replay-epoch.ts'
import { WORK_SESSION_PREFIX, forgetSession, isBackgroundAuxiliary, parsePicks, requireSubscription, sessOf, setPick, sweepDisposed } from './sessions.ts'
import { fileOf, flush, restoreSpent, save, type SavedLines } from './state-files.ts'

/** Its old name here, for the check that upgrades an older version's settings. */
export { OFFICIAL_BALANCE_ROUTE as OFFICIAL_ROUTE } from './channels.ts'
export { type LineFacts } from './line-health.ts'
export { SLEPT_MS, WAIT, offIn, type AcquireOptions, type LinesDeps, type Seat, type Target } from './lines-state.ts'
export { keepOfficial, validateSharePolicyInput } from './owner-settings.ts'
export { nearestStatus, statusOf } from './panel-view.ts'
export { WORK_SESSION_PREFIX, isBackgroundAuxiliary, isBackgroundSession, isChildSession } from './sessions.ts'

// ------------------------------------------------------------------ the account table

function ref(state: LinesState, ep: EndpointConfig): string | undefined { return ep.providerRef ?? state.d.registry.get(ep.route)?.defaultProvider }
const closedErr = () => Object.assign(Error(CLOSED), { code: 'SMART_FLASH_LIVE_CLOSED' })
const abortErr = (signal: AbortSignal) => signal.reason instanceof Error ? signal.reason : Error('请求已取消')
const watch = <T>(set: Set<T>, fn: T): (() => void) => { set.add(fn); return () => { set.delete(fn) } }

function fileMtimeMs(file: string | undefined): number {
  if (!file) return 0
  try { const ms = statSync(file).mtimeMs; return finite(ms) && ms > 0 ? ms : 0 } catch { return 0 }
}

function rebuild(state: LinesState, saved?: SavedLines['lines'], officialOffNote?: string, savedAt = 0): void {
  const old = new Map(state.lines), rebound = new Set<string>(), now = Date.now()
  /** The owner changed a limit: written down, so that a restart does not bring back the one before. */
  let limitChanged = false
  state.lines.clear()
  for (const ep of state.plan.endpoints) {
    const previous = old.get(ep.id)
    const was = previous && previous.ep.route === ep.route && ref(state, previous.ep) === ref(state, ep) ? previous : undefined
    if (previous && !was) {
      rebound.add(ep.id)
      state.left.add(`${ep.id} ${ref(state, previous.ep)}`)
    }
    const keep = saved?.[ep.id]
    const cap = state.cap(ep.route), gCap = state.groupCap(ep.group)
    const epCap = Math.min(cap, gCap, Math.max(1, Math.round(ep.limit)))
    const keptScore = finite(keep?.score) ? keep.score : undefined
    const keptSpeedAt = keptScore !== undefined ? (finite(keep?.scoreAt) ? keep.scoreAt : savedAt) : 0
    // 开机那一刻可能还读不到供应商设置，认不出这条线路：先信存下的“已用完”，读到余量再说。
    const ch = state.d.registry.get(ep.route)
    const keptSpent = !was && state.d.check && !isOfficialBalanceRoute(ep.route) && (!ch || ch.billing === 'subscription' && ch.quota !== 'none')
      ? restoreSpent(keep?.spent, now) : undefined
    const line: Line = was ?? {
      ep, others: new Map(), slots: previous?.slots ?? { busy: 0, admitted: 0 }, open: previous?.open ?? new Set(),
      // INV-03a: auto limit starts at or below configured epCap (never climbs above configured/group ceiling).
      limit: Math.min(epCap, Math.max(1, finite(keep?.limit) ? Math.round(keep.limit) : ep.limit)),
      restUntil: 0, strikes: 0, samples: 0, speedAt: keptSpeedAt, okRun: 0, full: false, decAt: 0, readAt: 0,
      ...keptScore !== undefined ? { score: keptScore } : {},
      ...keptSpent,
    }
    if (was && was.ep.limit !== ep.limit) limitChanged = true
    if (was && (was.ep.limit !== ep.limit || line.limit > epCap)) line.limit = epCap
    line.ep = ep
    // DeepSeek official balance is always fixed; a user-fixed group/key keeps the account-level cap.
    const isFixed = isOfficialBalanceRoute(ep.route) || state.modes.groups[ep.group] === 'fixed' || state.modes.endpoints[ep.id] === 'fixed'
    const fixed = isFixed ? Math.max(1, Math.min(LIMIT_GUARD, gCap, Math.round(ep.limit))) : undefined
    if (fixed === undefined) {
      // 改回「自动」：以前数的那些不算数了。
      if (was?.fixed !== undefined) Object.assign(line, { okRun: 0, full: false, probedAt: undefined, nextProbeAt: undefined, probeHoldMs: undefined })
      delete line.fixed
    } else {
      // 开机时也照用户固定的数来：盘上存的可能是固定以前的旧上限，改回「自动」时会跌回去。
      const target = Math.min(cap, fixed)
      if (!was || was.fixed !== fixed) {
        if (was && line.limit !== target) limitChanged = true
        line.limit = target
      }
      line.fixed = fixed
    }
    state.lines.set(ep.id, line)
  }
  if (state.share.mode === 'balance') {
    const activeGroups = [...new Set([...state.lines.values()].filter(l => !state.paid(l) && state.on(l.ep)).map(l => l.ep.group))]
    const existing = activeGroups.map(g => state.share.counts[g]).filter((n): n is number => n !== undefined && n > 0)
    const floor = existing.length ? Math.min(...existing) : 0
    if (floor >= 2) {
      for (const g of activeGroups) {
        const cur = state.share.counts[g]
        if (cur === undefined || cur === 0) state.share.counts[g] = floor
        else if (cur < floor - 1) state.share.counts[g] = floor - 1
      }
    }
  }
  if (rebound.size || limitChanged || [...old.entries()].some(([id, l]) => l.spent !== undefined && !state.lines.has(id))) {
    // Do not pin a conversation or restore learned limits on a different account.
    for (const s of state.sessions.values()) {
      if (s.last && rebound.has(s.last)) s.last = undefined
      if (s.account && rebound.has(s.account.id)) s.account = undefined
    }
    save(state, 'lines')
  }
  const official = state.isOfficialEnabled()
  const note = officialOffNote ?? '官方余额已关闭，这个会话已改回「自动」'
  let moved = false
  const dropPick = (route: LivePick): boolean => {
    if (route === 'auto' || DEFAULT_REGISTRY.get(route)) return false
    const ch = state.d.registry.get(route), eps = state.plan.endpoints.filter(e => e.route === route)
    if (ch) return ch.billing !== 'subscription' || (!state.d.store.unreadable && !eps.length)
    return !state.d.store.unreadable && (!eps.length || state.d.registry.dropUnknown?.(eps.map(e => e.providerRef)) === true)
  }
  // The kept picks too: a conversation not opened since the start must not come back to the official balance later.
  for (const s of [...state.sessions.values(), ...state.picks.values()]) {
    if (!official && s.pick === OFFICIAL_BALANCE_ROUTE) Object.assign(s, { pick: 'auto', picked: { by: 'fallback', note } })
    else if (dropPick(s.pick)) Object.assign(s, { pick: 'auto', picked: { by: 'fallback' } })
    else if (official && s.picked?.by === 'fallback' && s.picked.note !== undefined) delete s.picked.note
    else continue
    moved = true
  }
  if (moved) save(state, 'picks')
  state.wake()
}

/** The plan in force: the stored one, the default official row, and an off endpoints.sqlite has not taken yet. */
function apply(state: LinesState, officialOffNote?: string, saved?: SavedLines['lines']): void {
  const plan = state.composePlan(state.storedPlan)
  state.plan = state.offPending ? offIn(plan) : plan
  rebuild(state, saved, officialOffNote)
}

// ------------------------------------------------------------------ the queue

function acquire(state: LinesState, sessionId: string, signal: AbortSignal, required?: string, purpose?: string,
  options?: AcquireOptions): Promise<Seat> {
  if (state.closed) return Promise.reject(closedErr())
  if (signal.aborted) return Promise.reject(abortErr(signal))
  const aux = purpose !== undefined
  // INV-04.3: T3's work, a session the Bridge marked and a request naming no session never pay, whatever the caller passes.
  const t3 = state.isSubscriptionOnly(sessionId) || sessionId.startsWith(WORK_SESSION_PREFIX), marked = !sessionId.trim() || t3
  const background = options?.background === true || marked
  const unattended = options?.unattended === true || background
  const rank = isBackgroundAuxiliary(purpose) ? 3 : background ? 2 : unattended ? 1 : 0
  const primary = !aux && !background && options?.primary === true
  const now = Date.now(), was = options?.answered
  if (was && !state.left.has(`${was.endpointId} ${was.provider}`)) {
    sessOf(state, sessionId).account ??= { id: was.endpointId, provider: was.provider, model: was.model }
  }
  const want: Want = {
    sessionId, rank, aux, quick: !aux && (rank === 0 || t3), cacheWarm: purpose === 'cache-warm',
    workRoutes: options?.workRoutes,
    reads: was !== undefined, image: options?.requireImage === true, primary, compare: primary && options?.afterCheckpoint === true,
    pay: options?.subscriptionOnly === true || options?.model !== undefined || aux || rank === 3 || marked ? 'never' : 'auto',
    ...options?.paidOnce ? { paidOnce: true } : {}, ...options?.model === undefined ? {} : { model: options.model },
    exclude: new Set(options?.excludeEndpoints ?? []),
    ...options?.refusedSubscriptions?.length ? { refusedSubscriptions: [...options.refusedSubscriptions] } : {},
    avoid: new Set([...options?.avoidEndpoints ?? [], ...options?.avoidRoutes ?? []]),
    ...options?.rest ? { rest: options.rest } : {},
    ...required !== undefined ? { writer: required } : {},
    ...options?.minContextTokens !== undefined ? { minContext: options.minContextTokens } : {},
  }
  const until = options?.until ?? now + (rank === 3 ? 0 : unattended ? WAIT.unattendedMs : WAIT.attendedMs)
  const attended = primary && rank === 0
  const sess = aux || options?.until === undefined ? undefined : sessOf(state, sessionId)
  if (sess && sess.step?.until !== until) sess.step = { until, at: now }
  const step = sess?.step, seat = step?.seat ?? until
  if (seat > until) want.rest = undefined
  const limit: Limits = {
    seat,
    quota: options?.noQuotaWait === true || step?.noQuota || seat <= now ? 0
      : attended && options?.until !== undefined ? seat : Math.max(seat, now + WAIT.unattendedMs),
    undated: !attended,
  }
  const who = state.who(want), facts = workFacts(want, state.facts(want.model))
  const again = tryStopped({ ...who, since: now, asked: now, limit }, facts, state.rule, now)
  if (again) return Promise.resolve(takeSeat(state, state.lines.get(again.line.id)!, want, again.why))
  const reprobe = want.rank === 0 && want.primary ? state.sessions.get(sessionId)?.reprobe : undefined
  if (reprobe && want.avoid.has(reprobe) && !want.exclude.has(reprobe) && !able(who, facts, now).length) want.reprobe = reprobe
  if (!able(who, want.reprobe ? workFacts(want, facts) : facts, now).length) return Promise.reject(noLineError(noneWords(noneOf(who, facts), facts, want.model)))
  return new Promise<Seat>((resolve, reject) => {
    const waiter: Waiter = {
      want, since: now, asked: step?.at ?? now, limit, wakeAt: now, step, resolve, reject,
      cleanup: () => signal.removeEventListener('abort', onAbort),
    }
    const onAbort = () => { slept(state, waiter); leave(state, waiter, abortErr(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    state.queue.push(waiter)
    serve(state)
    if (state.queue.includes(waiter) && rank === 3) leave(state, waiter, Error('线路都在忙，这个辅助请求（起标题等）已放弃'))
  })
}

const wanted = (state: LinesState, l: Line): boolean =>
  state.usable(l) && state.queue.some(w => !w.want.workRoutes || w.want.workRoutes.has(l.ep.route))

function serve(state: LinesState): void {
  if (state.closed) return
  const now = Date.now()
  if (state.queue.length) {
    const work = state.queue.some(w => !w.want.aux)
    for (const l of state.lines.values()) {
      if (!wanted(state, l)) continue
      if (l.spent && l.spent.look <= now) {
        l.spent.look = now + WAIT.readEveryMs
        void read(state, l)
      } else if (work && l.paused === undefined && (l.recheck === 'due' && l.restUntil <= now
        || now - lostAt(l) >= WAIT.restMs)) {
        if (l.restUntil <= now && (l.recheck || l.silent)) l.recheck = 'reading'
        void read(state, l)
      }
    }
  }
  state.queue.sort((a, b) => a.want.rank - b.want.rank || a.asked - b.asked)
  const facts = state.factsBy()
  for (const w of [...state.queue]) {
    if (!state.queue.includes(w)) continue
    const { want } = w, at = Date.now()
    // Marked while it waited (INV-04.3): from here on subscriptions only.
    if (state.isSubscriptionOnly(want.sessionId)) want.pay = 'never'
    if (slept(state, w)) facts.again()
    let d = state.choose(w, at, facts.of(want.model))
    if (d.kind !== 'wait' && w.limit.seat <= at && at < w.wakeAt) {
      extend(w, at + WAIT.attendedMs, 0)
      d = state.choose(w, at, facts.of(want.model))
    }
    // Recheck without the warm. Even a seat reserved for a foreground user must
    // keep a background job waiting instead of turning it into paid overflow.
    if (!want.aux && (d.kind !== 'take' || d.line.paid)) {
      const warm = [...state.seats].find(s => s.warmEndpoint)?.warmEndpoint
      if (warm) {
        const freed = facts.of(want.model).map(l => l.id === warm ? { ...l, busy: Math.max(0, l.busy - 1) } : l)
        const next = state.choose(w, at, freed)
        if (next.kind === 'take' ? !next.line.paid : d.kind === 'take' && d.line.paid) {
          w.wakeAt = w.limit.seat
          state.d.yieldWarm?.()
          continue
        }
      }
    }
    if (d.kind === 'take') {
      remove(state, w)
      w.resolve(takeSeat(state, state.lines.get(d.line.id)!, want, d.why))
      facts.again()
      continue
    }
    w.wakeAt = d.wakeAt
    if (d.kind === 'end') leave(state, w, noLineError(endFacts(state, w, d, at)))
  }
  reportWaits(state, facts)
  arm(state, now)
}

/** Its end was slept through: a minute more. Also when a silence check ends this wait first: the step asks again. */
function slept(state: LinesState, w: Waiter): boolean {
  const at = Date.now()
  if (at - w.wakeAt <= SLEPT_MS) return false
  const by = (end: number) => end && Math.max(end, at + WAIT.wokeMs)
  extend(w, by(w.limit.seat), by(w.limit.quota))
  // Failures from before the sleep would rest a line for that whole minute after just one more.
  for (const l of state.lines.values()) for (const own of owns(l)) own.strikes = 0
  return true
}

/** It may wait until then, and so may the next tries of its step. */
function extend(w: Waiter, seat: number, quota: number): void {
  w.limit = { ...w.limit, seat, quota }
  if (w.step) Object.assign(w.step, { seat, noQuota: !quota })
}

function remove(state: LinesState, w: Waiter): void {
  const at = state.queue.indexOf(w)
  if (at >= 0) state.queue.splice(at, 1)
  w.cleanup()
}

function leave(state: LinesState, w: Waiter, error: Error): void {
  if (!state.queue.includes(w)) return
  remove(state, w)
  w.reject(error)
  sweepDisposed(state, w.want.sessionId)
  reportGone(state)
  if (!state.queue.length) arm(state)
}

function arm(state: LinesState, seen = Date.now()): void {
  if (state.timer) clearTimeout(state.timer)
  state.timer = undefined
  if (state.closed) return
  if (state.due <= seen) state.changed()
  const now = Date.now()
  let at = Infinity
  for (const w of state.queue) at = Math.min(at, w.wakeAt, w.want.rest && w.want.rest.until > seen ? w.want.rest.until : Infinity)
  for (const l of state.lines.values()) {
    for (const { restUntil } of owns(l)) if (restUntil > seen) at = Math.min(at, restUntil)
    if (l.spent && wanted(state, l)) at = Math.min(at, l.spent.look)
  }
  if (state.queue.some(w => w.want.rank >= 2)) {
    for (const t of state.activeUserHomes.values()) {
      const releaseAt = t + ACTIVE_HOME_MS + 1
      if (releaseAt > seen) at = Math.min(at, releaseAt)
    }
  }
  state.due = at
  if (at === Infinity) return
  const look = !state.queue.length ? Infinity : [...state.lines.values()].some(l => lostAt(l) < Infinity) ? WAIT.lostMs : WAIT.lookMs
  state.timer = setTimeout(() => { state.timer = undefined; serve(state) }, Math.max(10, Math.min(at - now, look)))
  state.timer.unref?.()
}

// ------------------------------------------------------------------ a seat, from taken to given back

function takeSeat(state: LinesState, line: Line, want: Want, why: LiveRouteReason | undefined): Seat {
  syncReplay(state)
  const replayEpoch = String(state.replay.last)
  const target = state.d.target(line.ep, want.model), own = state.own(line, want.model)
  let level: string | undefined
  const now = Date.now()
  const s = sessOf(state, want.sessionId)
  if (!want.aux) Object.assign(s, { last: line.ep.id, model: want.model })
  // The balance share needs what is left this month: read subscription meters lazily while working (never blocking, never probing disabled lines).
  const lazyRead = (l: Line) => { l.readAt = now; queueMicrotask(() => { void read(state, l) }) }
  if (now - line.readAt >= WAIT.workReadMs) lazyRead(line)
  if (!state.paid(line)) {
    for (const other of state.lines.values()) {
      if ((!want.workRoutes || want.workRoutes.has(other.ep.route)) && other !== line && other.ep.enabled && !state.paid(other) && other.readAt === 0 && state.usable(other)) {
        lazyRead(other)
      }
    }
  }
  line.slots.busy++
  for (const openSeat of line.open) if (line.slots.busy > openSeat.peak) openSeat.peak = line.slots.busy
  const seatPeak = { peak: line.slots.busy }
  line.open.add(seatPeak)
  if (line.slots.busy >= state.limit(line) || state.groupBusy(line.ep.group) >= state.groupCap(line.ep.group)) line.full = true
  const paid = state.paid(line), stopped = state.as(line, want.model).paused
  const row: Receipt = {
    route: line.ep.route, endpointId: line.ep.id, label: line.ep.label,
    provider: target.provider, state: 'pending', at: now, ...want.aux ? { auxiliary: true } : {},
  }
  // Keep the lease's own receipt for settlement and usage, but never evict a request for a cache warm.
  if (!want.cacheWarm) {
    const receipts = s.receipts ??= []
    receipts.push(row)
    if (receipts.length > 30) receipts.shift()
  }
  let admitted = false, released = false, heard = false, lastAlive = now, counted = false, myTurn = 0, prevTurn: number | undefined
  // Bug backstop only: a send that keeps flowing says so (alive) and keeps its seat however long it runs.
  const armBackstop = (ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      const quiet = Date.now() - lastAlive
      if (quiet >= WAIT.seatMaxMs) release({ state: 'unknown' })
      else backstop = armBackstop(WAIT.seatMaxMs - quiet)
    }, ms)
    timer.unref?.()
    return timer
  }
  let backstop = armBackstop(WAIT.seatMaxMs)
  const entry = { sessionId: want.sessionId, warmEndpoint: want.cacheWarm ? line.ep.id : undefined, release: (r: Result) => release(r) }
  const release = (result: Result): void => {
    if (released) return
    released = true
    clearTimeout(backstop)
    state.seats.delete(entry)
    line.open.delete(seatPeak)
    const wasBusy = Math.max(line.slots.busy, seatPeak.peak)
    line.slots.busy = Math.max(0, line.slots.busy - 1)
    if (admitted) {
      line.slots.admitted = Math.max(0, line.slots.admitted - 1)
      state.admittedTotal = Math.max(0, state.admittedTotal - 1)
    }
    row.state = result.state
    if (admitted && result.state === 'unsent') {
      delete row.routeReason
      if (!want.aux) s.sent = (s.sent ?? 1) - 1
    }
    if (counted && result.state !== 'ok') {
      const g = line.ep.group, next = Math.max(0, (state.share.counts[g] ?? 1) - 1)
      state.share.counts[g] = next
      if (state.balanceTurn[g] === myTurn) { if (prevTurn === undefined || next === 0) delete state.balanceTurn[g]; else state.balanceTurn[g] = prevTurn }
      if (state.share.mode === 'ratio') save(state, 'share', 1_000)
    }
    if (result.state === 'refused' && isLiveRefusalReason(result.reason)) {
      row.refusal = result.reason
      if (admitted && !paid && !want.aux && (result.reason === 'rate' || result.reason === 'quota' || result.reason === 'upstream')
        && finite(result.retryMs) && result.retryMs > 0) row.retryAfterMs = result.retryMs
    }
    const usage = result.usage
    if (usage) {
      row.input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      row.output = usage.outputTokens
      if (usage.cacheReadTokens !== undefined) row.cacheRead = usage.cacheReadTokens
    }
    sweepDisposed(state, want.sessionId)
    if (state.current(line)) {
      if (admitted && result.state === 'ok' && !want.aux && !paid) {
        s.account = { id: line.ep.id, provider: target.provider, model: target.model }
        if (want.primary) state.activeUserHomes.set(line.ep.id, Date.now())
      }
      const fullSilent = admitted && !heard && result.state === 'unknown' && Date.now() - lastAlive >= 15_000
      const proved = result.state === 'ok' || (heard && result.state === 'unknown')
        || (result.state === 'refused' && result.reason !== 'connect' && result.reason !== 'upstream' && result.reason !== undefined)
      if (stopped && proved) for (const o of [line, own]) if (o.paused === stopped) o.paused = undefined
      s.reprobe = stopped && result.state === 'refused' && (result.reason === 'upstream' || result.reason === 'connect') ? line.ep.id : undefined
      learn(state, line, own, result, wasBusy, target.provider === ACCOUNT_PROVIDER, want.aux, fullSilent)
    } else if (!state.closed && isOfficialBalanceRoute(line.ep.route) && result.state === 'refused' && result.reason === 'billing') {
      disableOfficialInsufficient(state, Date.now())
    }
    state.wake()
  }
  state.seats.add(entry)
  return {
    endpointId: line.ep.id, provider: target.provider, model: target.model, route: target.route, baseURL: target.baseURL, replayEpoch,
    ...target.maxTokens === undefined ? {} : { maxTokens: target.maxTokens },
    billing: paid ? 'payg' : 'subscription', ...paid && line.ep.paidApproved === true ? { paidApproved: true } : {},
    ...paid ? {} : { canReplaySame: origin => !released && state.current(line) && state.on(line.ep) && origin.route === target.route
      && origin.model === target.model && origin.provider === target.provider && canReplay(state, line.ep.id, origin.endpointId, origin.replayEpoch) },
    canReplayFrom: origin => {
      if (released || !state.current(line) || !state.on(line.ep) || paid || !hasSharedAccountCache(target.route)
        || origin.route !== target.route || origin.model !== target.model) return false
      const self = state.safeTarget(line, want.model, true)
      if (self?.route !== target.route || self.provider !== target.provider || self.model !== target.model || self.baseURL !== target.baseURL) return false
      if (!canReplay(state, line.ep.id, origin.endpointId, origin.replayEpoch)) return false
      // DSH 编号可自定。按原端点重新解析当前配置，排除已移除、停用或换绑的账号。
      const source = state.lines.get(origin.endpointId)
      if (!source || !state.on(source.ep) || source.ep.route !== target.route) return false
      const bound = state.safeTarget(source, want.model, true)
      return bound?.route === target.route && bound.provider === origin.provider && bound.model === target.model && bound.baseURL === target.baseURL
        && state.d.registry.get(target.route)?.approvedBaseURLs.includes(target.baseURL) === true
    },
    admit: () => {
      const at = Date.now(), pick = state.pickOf(want.sessionId, want.model)
      if (admitted || released || !state.current(line) || !state.usable(line, want.model) || (paid && pick !== 'auto' && pick !== line.ep.route)) return false
      if (paid && state.isSubscriptionOnly(want.sessionId)) return false
      // 拿到席位以后这个账号换了密钥：请求里可能已经拼进旧思考，退回去重新来过。
      if (!canReplay(state, line.ep.id, line.ep.id, replayEpoch)) return false
      if (!withinWorkRoutes(want.workRoutes, line.ep.route, line.meter)) return false
      // INV-01d atomic TOCTOU check: reject if paused/cooling/spent or caps (total/group/line) would be exceeded.
      const cur = state.as(line, want.model)
      if ((cur.paused !== undefined && cur.paused !== stopped) || cur.restUntil > at || cur.spent !== undefined) return false
      if (state.modes.totalLimit !== undefined && state.admittedTotal + 1 > state.modes.totalLimit) return false
      if (state.groupAdmitted(line.ep.group) + 1 > state.groupCap(line.ep.group)) return false
      if (line.slots.admitted + 1 > state.limit(line)) return false
      if (paid && pick === 'auto' && subscriptionFree(state.who(want), state.facts(want.model), state.rule, at)) return false
      admitted = true
      line.slots.admitted++
      state.admittedTotal++
      lastAlive = at
      if (!want.aux) {
        s.sent = (s.sent ?? 0) + 1
        if (want.primary && !paid) state.activeUserHomes.set(line.ep.id, at)
      }
      if (why) row.routeReason = why
      if (!want.aux && !paid) {
        if (s.account?.id !== line.ep.id || s.account.provider !== target.provider || s.account.model !== target.model) {
          counted = true
          prevTurn = state.balanceTurn[line.ep.group]
          state.share.counts[line.ep.group] = (state.share.counts[line.ep.group] ?? 0) + 1
          state.balanceTurn[line.ep.group] = myTurn = ++state.balanceSeq
          if (state.share.mode === 'ratio') save(state, 'share', 1_000)
        }
      }
      return true
    },
    finish: release,
    effort: (note, sent) => { row.effort = note; level = sent },
    alive: () => { heard = true; lastAlive = Date.now() },
    lifts: () => state.lifts,
    receipt: () => Object.freeze({ ...row }),
    level: () => level,
  }
}

export class Lines {
  /** What every file here works on. */
  readonly #state: LinesState

  constructor(deps: LinesDeps) {
    // State files live together: limit-modes.json sits beside lines.json unless told otherwise.
    const d = deps.modesFile !== undefined || deps.file === undefined ? deps : { ...deps, modesFile: join(dirname(deps.file), 'limit-modes.json') }
    // 开机时设置库读不到，手里只有替身计划：存下的记录留到它读得到、真账号重新出现时再用一次。
    const state: LinesState = new LinesState(d, () => { state.changed(); serve(state) }, note => {
      const boot = state.bootLines
      if (!d.store.unreadable) state.bootLines = undefined
      apply(state, note, boot)
    })
    this.#state = state
    state.share = parseShareSnap(readState(deps.sharePolicyFile).ours) ?? state.share
    const modes = readState(state.d.modesFile), parsedModes = parseModes(modes.ours)
    // Beside a newer version's limit-modes.json, the v1 file an older version reads is there from the start, as 0.2.27 kept
    // it: the modes in force. One there is kept.
    if (parsedModes) state.modes = parsedModes
    else if (modes.newer) state.unsaved.add('modes')
    state.picks = new Map(parsePicks(readState(fileOf(state, 'picks')).ours))
    const { ours, newer } = readState(deps.file)
    const saved = ours as SavedLines | undefined
    if (d.store.unreadable) state.bootLines = saved?.lines
    restoreReplay(state, saved?.lines)
    rebuild(state, saved?.lines, undefined, fileMtimeMs(deps.file) || fileMtimeMs(deps.file && `${deps.file}.bak`))
    // An off an earlier run could not write (a 402, or the owner's), from either file: still off, and written now if the
    // disk takes it.
    const off = [saved, newer as SavedLines | undefined].find(s => s?.officialOff === true)
    if (off?.offBy === 'user') stopOfficial(state, 'user')
    else if (off) disableOfficialInsufficient(state, Date.now())
    flush(state)
  }

  /** The user's cap on all lines at once (limit-modes.json `totalLimit`), if any. */
  totalLimit(): number | undefined { return this.#state.modes.totalLimit }
  setTotalLimit(limit: number | null | undefined): void { setTotalLimit(this.#state, limit) }
  setMonthlyResetDay(groupId: string, day: number | null | undefined): void { setMonthlyResetDay(this.#state, groupId, day) }
  sharePolicy(): LiveSharePolicy { return sharePolicy(this.#state) }
  setSharePolicy(input: SharePolicyInput): LiveSharePolicy { return setSharePolicy(this.#state, input) }
  syncOfficialDefault(providerRef?: string): void { syncOfficialDefault(this.#state, providerRef) }
  isOfficialEnabled(): boolean { return this.#state.isOfficialEnabled() }
  /** An off (402, a reading, or the owner's) in force in memory but not on disk yet: the switch's off still writes it. */
  officialOffPending(): boolean { return this.#state.offPending !== false }
  /** The owner's off is not on disk yet (the store refused it): the panel says so until a write takes it. */
  officialOffUnsaved(): boolean { return this.#state.offPending === 'user' }
  /** That off is marked in lines.json, so a restart keeps it off; false when that file would not take the mark either. */
  officialOffKept(): boolean { return !this.#state.unsaved.has('lines') }
  enabledEndpoints(): readonly EndpointConfig[] { return this.#state.plan.endpoints.filter(ep => this.#state.on(ep)) }
  billingOf(route: LiveRoute): BillingKind { return this.#state.billing(route) }
  /** The plan in force, as the panel shows it (normalized, with the default official row). */
  endpointPlan(): EndpointPlan { return structuredClone(this.#state.plan) }
  save(plan: EndpointPlan, official?: boolean, fixedGroups?: readonly string[]): EndpointPlan { return savePlan(this.#state, plan, official, fixedGroups) }
  reload(): void { reload(this.#state) }
  invalidateProviders(): void { invalidateProviders(this.#state) }
  trackBindings(read: (endpoints: readonly EndpointConfig[]) => readonly AccountBinding[]): void { this.#state.readBindings = read; syncReplay(this.#state) }
  accountsChanged(changedRef?: string): void { syncReplay(this.#state, changedRef) }
  setLimitMode(groupId: string, mode: LimitMode, fixedLimit?: number): void { setLimitMode(this.#state, groupId, mode, fixedLimit) }
  pick(id: string, value: LivePick, by?: 't3' | 'user'): void { setPick(this.#state, id, value, by) }
  followPick(id: string, parent: string): void {
    const s = this.#state
    if (id === parent || s.sessions.get(id)?.follow === parent) return
    for (let d = 0, cur: string | undefined = parent; d < 8 && cur !== undefined; d++, cur = s.sessions.get(cur)?.follow) if (cur === id) return
    sessOf(s, id).follow = parent
    s.wake()
  }
  requireSubscription(id: string): () => void { return requireSubscription(this.#state, id) }
  isSubscriptionOnly(id: string): boolean { return this.#state.isSubscriptionOnly(id) }
  forgetSession(id: string, defer?: boolean): boolean { return forgetSession(this.#state, id, defer) }
  pickVersion(): number { return this.#state.version }

  acquire(sessionId: string, signal: AbortSignal, required?: string, purpose?: string, options?: AcquireOptions): Promise<Seat> {
    return acquire(this.#state, sessionId, signal, required, purpose, options)
  }
  seen(subscriptions?: boolean, only?: ReadonlySet<string>): void { seen(this.#state, subscriptions, only) }
  reach(endpointId: string): Promise<boolean> { return reach(this.#state, endpointId) }
  verify(endpointId: string): Promise<LiveMeter> { return verify(this.#state, endpointId) }
  refresh(_signal?: AbortSignal): Promise<void> { return refresh(this.#state) }

  onLinesChanged(receive: () => void): () => void { return watch(this.#state.linesWatchers, receive) }
  hasLinesWatchers(): boolean { return this.#state.linesWatchers.size > 0 }
  checkLinesChanged(): void { this.#state.changed() }

  onWait(receive: (id: string, wait: LiveWait | undefined) => void): () => void { return watch(this.#state.waitWatchers, receive) }
  waiting(id: string): LiveWait | undefined { return waiting(this.#state, id) }
  waitDetail(id: string): LiveWaitDetail | undefined { return waitDetail(this.#state, id) }
  view(sessionId: string, model?: string): LinesView { return view(this.#state, sessionId, model) }

  dispose(): void {
    const s = this.#state
    if (s.closed) return
    s.closed = true
    s.end.abort()
    clearTimeout(s.timer); s.timer = undefined
    for (const l of s.lines.values()) {
      if (l.spentUntil !== undefined && l.spentUntil <= Date.now()) { l.spent = l.spentUntil = undefined; s.unsaved.add('lines') }
      // 这次量到的快慢，下次开机给新对话挑账号要用。
      if (l.samples) s.unsaved.add('lines')
    }
    flush(s, true)
    clearTimeout(s.retryTimer); s.retryTimer = undefined
    for (const w of [...s.queue]) leave(s, w, closedErr())
    for (const seat of [...s.seats]) seat.release({ state: 'cancelled' })
    for (const c of [s.activeUserHomes, s.sessions, s.reported, s.linesWatchers, s.waitWatchers]) c.clear()
  }
  /** For tests: seats out right now. */
  seatsOut(): number { return this.#state.seats.size }
  queued(): number { return this.#state.queue.length }
}
