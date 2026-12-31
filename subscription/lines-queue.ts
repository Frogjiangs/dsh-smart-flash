/** Pure acyclic queue, waiter scheduling, wakeup timer & seat lifecycle helper for `lines.ts`.
 * Keeps `lines.ts` concise while avoiding any circular dependency (`lines.ts` -> `lines-queue.ts` -> state/health/choose/view). */
import { ACCOUNT_PROVIDER, isOfficialBalanceRoute, planGuideRef } from './channels.ts'
import { able, subscriptionRoom, tryStopped, type Decision, type Limits } from './choose.ts'
import { isLiveRefusalReason } from './contracts.ts'
import { isPause, noLineError } from './failures.ts'
import { learn, noteRefusal, read } from './line-health.ts'
import { extend, nextWake, refreshDue, slept } from './lines-wake.ts'
import {
  CLOSED, WAIT, LinesState, finite, lostAt, meterReadDue, withinWorkRoutes, workFacts,
  type AcquireOptions, type GatewayOccupant, type Line, type Receipt, type Result, type Seat, type Waiter, type Want,
} from './lines-state.ts'
import { disableOfficialInsufficient, syncPlan } from './owner-settings.ts'
import { endFacts, noLineFacts, noteSentAccount, reportGone, reportWaits } from './panel-view.ts'
import { hasSharedAccountCache, knownModelId } from './profiles/builtin.ts'
import { canReplay, syncReplay } from './replay-epoch.ts'
import { bindingId } from './account-references.ts'
import { WORK_SESSION_PREFIX, isBackgroundAuxiliary, sessOf, sweepDisposed } from './sessions.ts'
import { save } from './state-files.ts'

export const closedErr = () => Object.assign(Error(CLOSED), { code: 'SMART_FLASH_LIVE_CLOSED' })
const abortErr = (signal: AbortSignal) => signal.reason instanceof Error ? signal.reason : Error('请求已取消')

export function acquire(state: LinesState, sessionId: string, signal: AbortSignal, required?: string, purpose?: string,
  options?: AcquireOptions): Promise<Seat> {
  if (state.closed) return Promise.reject(closedErr())
  if (signal.aborted) return Promise.reject(abortErr(signal))
  syncPlan(state)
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
    sessionId, rank, aux, stepKey: options?.stepKey, quick: !aux && (rank === 0 || t3), cacheWarm: purpose === 'cache-warm',
    title: purpose === 'session-title' || purpose === 'title-gen',
    workRoutes: options?.workRoutes,
    reads: was !== undefined, image: options?.requireImage === true, primary, compare: primary && options?.afterCheckpoint === true,
    pay: options?.subscriptionOnly === true || options?.allowOfficialFallback === false || options?.model !== undefined || aux || rank === 3 || marked ? 'never' : 'auto',
    ...options?.paidOnce ? { paidOnce: true } : {}, ...options?.model === undefined ? {} : { model: options.model },
    exclude: new Set(options?.excludeEndpoints ?? []),
    ...options?.refusedSubscriptions?.length ? { refusedSubscriptions: [...options.refusedSubscriptions] } : {},
    avoid: new Set([...options?.avoidEndpoints ?? [], ...options?.avoidRoutes ?? []]),
    ...options?.rest ? { rest: options.rest } : {},
    ...required !== undefined ? { writer: required } : {},
    ...options?.minContextTokens !== undefined ? { minContext: options.minContextTokens } : {},
    ...options?.roomyContext ? { roomyContext: options.roomyContext } : {},
    ...options?.estimatedInputTokens !== undefined ? { inputTokens: options.estimatedInputTokens } : {},
    ...options?.timedOutOthers?.length ? { timedOutOthers: [...options.timedOutOthers] } : {},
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
  const canVerify = (id: string) => state.canWorkVerify(id, now)
  // A newly enabled metered account may have no reading yet. Start only its
  // quota check and let the queue wait for proof or use another eligible line.
  for (const line of state.lines.values()) {
    if (!line.ep.enabled || line.spent || line.reading || !state.needsProof(line)) continue
    if (want.workRoutes && !want.workRoutes.has(line.ep.route)) continue
    if (state.safeTarget(line, want.model) && (!line.readAt || meterReadDue(line.readAt, now, WAIT.workReadMs)))
      void read(state, line, want.model)
  }
  let rawFacts = state.facts(want.model), facts = workFacts(want, rawFacts, canVerify)
  let who = state.who(want, rawFacts)
  const again = tryStopped({ ...who, since: now, asked: now, limit }, facts, state.rule, now)
  if (again) {
    // CORE-08: never let a synchronous target() throw escape acquire(); fall through to normal queue evaluation.
    try { return Promise.resolve(takeSeat(state, state.lines.get(again.line.id)!, want, again)) }
    catch {
      rawFacts = state.facts(want.model)
      facts = workFacts(want, rawFacts, canVerify)
      who = state.who(want, rawFacts)
    }
  }
  const reprobe = want.rank === 0 && want.primary ? state.sessions.get(sessionId)?.reprobe : undefined
  if (reprobe && want.avoid.has(reprobe) && !want.exclude.has(reprobe) && !able(who, facts, now).length) want.reprobe = reprobe
  if (!able(who, want.reprobe ? workFacts(want, rawFacts, canVerify) : facts, now).length) {
    return Promise.reject(noLineError(noLineFacts(state, who, rawFacts, want, now)))
  }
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

export function serve(state: LinesState): void {
  if (state.closed) return
  if (state.queue.length) syncPlan(state)
  const now = Date.now()
  refreshDue(state, now)
  state.queue.sort((a, b) => a.want.rank - b.want.rank || a.asked - b.asked)
  const facts = state.factsBy()
  waiters: for (const w of [...state.queue]) {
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
    if (want.primary && w.beforeRecovery !== undefined && at - w.beforeRecovery >= WAIT.attendedMs
      && d.kind === 'wait' && d.first) {
      const { places } = d
      const contested = state.queue.some(q => {
        if (q.want.rank !== 2 || q.want.aux || q.asked <= w.asked) return false
        const next = state.choose(q, at, facts.of(q.want.model))
        return next.kind === 'take' && !next.line.paid
          && places.some(p => p.seat === 'free' && p.line.id === next.line.id)
      })
      if (contested) d = state.choose({ ...w, since: w.beforeRecovery }, at, facts.of(want.model))
    }
    // CORE-11: skip warm-yield override once the waiter's deadline has expired (d.kind === 'end' or at >= limit.seat).
    if (!want.aux && d.kind !== 'end' && at < w.limit.seat && (d.kind !== 'take' || d.line.paid)) {
      // The desktop and the connected tools can each have a ping under way, on different accounts.
      const helps = [...state.seats].some(({ warmEndpoint: warm }) => {
        if (!warm) return false
        const freed = facts.of(want.model).map(l => l.id === warm ? { ...l, busy: Math.max(0, l.busy - 1) } : l)
        const next = state.choose(w, at, freed)
        return next.kind === 'take' ? !next.line.paid : d.kind === 'take' && d.line.paid
      })
      if (helps) {
        w.wakeAt = w.limit.seat
        state.d.yieldWarm?.()
        continue
      }
    }
    // Only a fresh foreground send may interrupt a title. A tool continuation or recovery
    // still belongs to the chat, but rerouting it can displace the next user message.
    const freshChat = want.primary && want.rank === 0 && !want.avoid.size && !want.exclude.size
    if (d.kind === 'take' && d.line.paid && freshChat && at < w.limit.seat && state.pickOf(want.sessionId, want.model) === 'auto') {
      for (const { title, endpointId, slots } of state.seats) {
        if (!title || slots !== state.lines.get(endpointId)?.slots) continue
        const freed = facts.of(want.model).map(l => l.id === endpointId ? { ...l, busy: Math.max(0, l.busy - 1) } : l)
        const next = state.choose(w, at, freed)
        if (next.kind !== 'take' || next.line.paid) continue
        w.wakeAt = w.limit.seat
        title.abort()
        continue waiters
      }
    }
    // A full subscription can otherwise push an automatic desktop turn straight onto paid fallback.
    const needsSeat = d.kind === 'wait' ? d.on === 'seat' : d.kind === 'take' && d.line.paid
    if (needsSeat && at < w.limit.seat && atDesk(want)) {
      // Simulate returning exactly one seat. The normal choice still enforces home, quota, group and global limits.
      let victim: GatewayOccupant | undefined, taken = ''
      for (const { external } of state.seats) {
        if (!external || (external.occupant.committed && victim && !victim.committed)) continue
        const freed = facts.of(want.model).map(l => l.id === external.id ? { ...l, busy: Math.max(0, l.busy - 1) } : l)
        const next = state.choose(w, at, freed)
        if (next.kind === 'take' && !next.line.paid) { victim = external.occupant; taken = next.line.id }
      }
      if (victim && !state.takenBack.has(taken)) state.takenBack.set(taken, [])
      // finish() runs wake()/serve() synchronously, including the remaining waiters.
      if (victim) return victim.preempt()
    }
    if (d.kind === 'take') {
      // CORE-08: acquire seat inside try/catch BEFORE removing waiter; on throw clear ready+facts and re-evaluate cleanly.
      const broken = new Set<string>()
      while (d.kind === 'take') {
        let seat: Seat | undefined
        const line = state.lines.get(d.line.id)
        if (line) {
          try {
            seat = takeSeat(state, line, want, d)
          } catch { /* Retry the other targets below. */ }
        }
        if (seat) {
          remove(state, w)
          w.resolve(seat)
          facts.again()
          continue waiters
        }
        broken.add(d.line.id)
        facts.again()
        const refreshed = facts.of(want.model).map(l => broken.has(l.id) ? { ...l, at: undefined } : l)
        d = state.choose(w, Date.now(), refreshed)
      }
      if (!state.queue.includes(w)) continue
    }
    w.wakeAt = d.wakeAt
    if (d.kind === 'wait' && d.keyWait === 'shared') w.keyWait = true
    if (d.kind === 'wait' && d.keyWait === 'brief' && w.step) w.step.rateBy ??= d.wakeAt
    if (d.kind === 'end') leave(state, w, noLineError(endFacts(state, w, d, at)))
  }
  reportWaits(state, facts)
  arm(state, now)
}

function remove(state: LinesState, w: Waiter): void {
  const at = state.queue.indexOf(w)
  if (at >= 0) state.queue.splice(at, 1)
  w.cleanup()
}

export function leave(state: LinesState, w: Waiter, error: Error): void {
  if (!state.queue.includes(w)) return
  remove(state, w)
  // P2-13: clear pending reprobe token if a reprobing main waiter leaves/cancels.
  if (w.want.reprobe !== undefined) {
    const s = state.sessions.get(w.want.sessionId)
    if (s && s.reprobe === w.want.reprobe) s.reprobe = undefined
  }
  w.reject(error)
  sweepDisposed(state, w.want.sessionId)
  reportGone(state)
  if (!state.queue.length) arm(state)
}

export function arm(state: LinesState, seen = Date.now()): void {
  if (state.timer) clearTimeout(state.timer)
  state.timer = undefined
  if (state.closed) return
  if (state.due <= seen) state.changed()
  const now = Date.now()
  const at = nextWake(state, seen)
  state.due = at
  if (at === Infinity) return
  const look = !state.queue.length ? Infinity : [...state.lines.values()].some(l => lostAt(l) < Infinity) ? WAIT.lostMs : WAIT.lookMs
  state.timer = setTimeout(() => { state.timer = undefined; serve(state) }, Math.max(10, Math.min(at - now, look)))
  state.timer.unref?.()
}

// ------------------------------------------------------------------ a seat, from taken to given back

const atDesk = (want: Want): boolean => want.primary || (want.aux && want.rank === 0)

export function takeSeat(state: LinesState, line: Line, want: Want,
  { why, line: chosen }: Extract<Decision, { kind: 'take' }>, gateway = false, occupant?: GatewayOccupant): Seat {
  if (state.needsProof(line)) throw Error('SUBSCRIPTION_UNPROVEN')
  const { store } = state.d
  const offered = store.planStamp?.(line.ep.id)
  const generation = offered?.revision === state.storedPlan.revision ? offered.generation : undefined
  syncReplay(state)
  const replayEpoch = String(state.replay.last)
  const sentKey = !gateway && !want.aux && !state.paid(line) ? state.keyOf(line) : undefined
  const target = state.d.target(line.ep, want.model), own = state.own(line, want.model)
  let level: string | undefined, step: object | undefined
  const now = Date.now()
  const s = sessOf(state, want.sessionId)
  if (!want.aux) Object.assign(s, { last: line.ep.id, model: want.model })
  // The balance share needs what is left this month: read subscription meters lazily while working (never blocking, never probing disabled lines).
  const lazyRead = (l: Line) => { l.readAt = now; queueMicrotask(() => { void read(state, l, want.model) }) }
  if (!gateway && meterReadDue(line.readAt, now, WAIT.workReadMs)) lazyRead(line)
  if (!gateway && !state.paid(line)) {
    for (const other of state.lines.values()) {
      if ((!want.workRoutes || want.workRoutes.has(other.ep.route)) && other !== line && other.ep.enabled && !state.paid(other) && other.readAt === 0 && state.canRead(other, want.model)) {
        lazyRead(other)
      }
    }
  }
  // Resolve live bindings before taking a slot. A read failure must not leak a reservation.
  const shared = state.sharedLimits().get(line.ep.group)
  const sentWith = state.d.onSettlement && state.usageBinding(line.ep, shared?.id)
  line.slots.busy++
  const gBusy = shared ? shared.busy + 1 : state.groupBusy(line.ep.group)
  for (const sibling of state.lines.values()) {
    if (sibling.ep.group !== line.ep.group && !shared?.groups.has(sibling.ep.group)) continue
    for (const openSeat of sibling.open) {
      if (gBusy > openSeat.groupPeak) openSeat.groupPeak = gBusy
      if (sibling === line && line.slots.busy > openSeat.peak) openSeat.peak = line.slots.busy
    }
  }
  const seatPeak = { peak: line.slots.busy, groupPeak: gBusy }
  line.open.add(seatPeak)
  if (!gateway && (line.slots.busy >= state.limit(line) || gBusy >= (shared?.limit ?? state.groupCap(line.ep.group)))) line.full = true
  const paid = state.paid(line), stopped = state.as(line, want.model).paused
  const channel = state.d.registry.get(line.ep.route)
  const requiresProof = channel?.catalog?.billingBoundary === 'requires-proof'
  const row: Receipt = {
    route: line.ep.route, endpointId: line.ep.id, label: line.ep.label, ...planGuideRef(channel),
    provider: target.provider, state: 'pending', at: now, ...want.aux ? { auxiliary: true } : {},
  }
  // Keep the lease's own receipt for settlement and usage, but never evict a request for a cache warm.
  if (!want.cacheWarm) {
    const receipts = s.receipts ??= []
    row.localSequence = (receipts.at(-1)?.localSequence ?? 0) + 1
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
  const binding = paid ? undefined : bindingId(line.ep.route, state.replay.seen.get(line.ep.id)?.ref)
  const title = !gateway && want.title ? new AbortController() : undefined
  const entry = { endpointId: line.ep.id, route: line.ep.route, slots: line.slots, binding, admitted: false, title,
    sessionId: want.sessionId, warmEndpoint: want.cacheWarm ? line.ep.id : undefined, release: (r: Result) => release(r),
    external: occupant && { id: line.ep.id, occupant }, desk: !gateway && atDesk(want) ? line.ep.id : undefined }
  if (entry.desk) state.takenBack.get(entry.desk)?.pop()
  const release = (result: Result): void => {
    if (released) return
    released = true
    clearTimeout(backstop)
    state.seats.delete(entry)
    if (entry.desk) state.takenBack.get(entry.desk)?.push(Date.now())
    line.open.delete(seatPeak)
    const wasBusy = Math.max(line.slots.busy, seatPeak.peak)
    const wasGroupBusy = Math.max(state.groupBusy(line.ep.group), seatPeak.groupPeak)
    line.slots.busy = Math.max(0, line.slots.busy - 1)
    if (admitted) {
      line.slots.admitted = Math.max(0, line.slots.admitted - 1)
      state.admittedTotal = Math.max(0, state.admittedTotal - 1)
      try { state.d.onSettlement?.(line.ep.route, line.ep.group, result, want.cacheWarm, step, sentWith) }
      catch { /* Statistics must never interfere with a settlement. */ }
    }
    row.state = result.state
    if (admitted && !want.aux && !gateway) {
      if (result.state === 'ok' && result.outputLimited) row.tokenLimit = 'output'
      if (result.state === 'refused' && result.reason === 'request' && result.contextOverflow) row.tokenLimit = 'context'
    }
    if (admitted && result.state !== 'unsent') row.endedAt = Date.now()
    if (admitted && result.state === 'unsent') {
      delete row.sentAt
      delete row.model
      delete row.routeReason
      delete row.balancePick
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
      if (usage.cacheWriteTokens !== undefined) row.cacheWrite = usage.cacheWriteTokens
      // Some adapters clamp a negative prompt remainder to zero or drop an invalid cache count.
      // Preserve the counters as reported, but do not quote an allowance for ambiguous usage.
      if (!Number.isSafeInteger(usage.inputTokens) || usage.inputTokens <= 0 ||
          (usage.totalTokens !== undefined && usage.totalTokens !== row.input + usage.outputTokens) ||
          (usage.reasoningTokens !== undefined && (!Number.isSafeInteger(usage.reasoningTokens)
            || usage.reasoningTokens < 0 || usage.reasoningTokens > usage.outputTokens))) row.usageUncertain = true
    }
    sweepDisposed(state, entry.sessionId)
    // Keep the receipt but do not teach a replacement account the previous key's result.
    const sameKey = (state.replay.seen.get(line.ep.id)?.rekeyed ?? 0) <= Number(replayEpoch)
    const current = state.current(line) && sameKey
    if (current) {
      if (admitted && !want.aux && !paid) {
        const { model, inputTokens } = want, route = line.ep.route
        if (result.state === 'refused' && result.reason === 'request' && !want.image && inputTokens !== undefined) {
          const window = chosen.window || chosen.lastWindow
          const overflow = result.contextOverflow && window && want.primary && want.rank === 0 && want.stepKey && !gateway
            ? { id: line.ep.id, provider: target.provider, model: target.model, step: want.stepKey, epoch: Number(replayEpoch),
                window, reported: row.usageUncertain ? undefined : row.input }
            : undefined
          s.declined = { route, model, inputTokens, overflow }
        } else if (result.state === 'ok') {
          const prior = s.declined
          if (prior && prior.model === model) {
            if (prior.route === route || (inputTokens !== undefined && inputTokens < prior.inputTokens)) delete s.declined
            else delete prior.overflow
          }
          // Only the last completed conversation request predicts a future peak switch. Never take a title’s size.
          const size = inputTokens ?? (row.usageUncertain ? undefined : row.input)
          s.account = { id: line.ep.id, provider: target.provider, model: target.model, selectedModel: model, inputTokens: size }
          if (want.primary) state.activeUserHomes.set(line.ep.id, Date.now())
        }
      }
      const fullSilent = admitted && !heard && result.state === 'unknown' && Date.now() - lastAlive >= 15_000
      // A successful usage lookup or a title is not a successful chat. Keep this separate from
      // the scheduler's pause, which Refresh deliberately lifts. Never inherit an earlier key's reply.
      if (!gateway && !paid && !want.aux) {
        const denied = result.state === 'refused' && isPause(result.reason)
        if ((denied || result.state === 'ok') && denied !== !!own.chatDenied) {
          if (denied) own.chatDenied = true
          else delete own.chatDenied
          if (line === own) save(state, 'lines', 500)
        }
      }
      // P2-13: auxiliary settlements never mutate pause evidence or main reprobe state.
      if (!want.aux) {
        const proved = result.state === 'ok' || (heard && result.state === 'unknown')
          || (result.state === 'refused' && result.reason !== 'connect' && result.reason !== 'upstream' && result.reason !== undefined)
        if (stopped && proved) {
          for (const o of [line.acct, own]) if (o.paused === stopped) o.paused = undefined
          // The key was tried again, whichever row it was first refused on.
          if (sentKey) sentKey.denied = undefined
          for (const l of state.lines.values()) if (l.acct.keyDenied && (l === line || sentKey && state.keyOf(l) === sentKey)) l.acct.paused = l.acct.keyDenied = undefined
        }
        if (want.rank === 0 && want.primary) {
          s.reprobe = stopped && result.state === 'refused' && (result.reason === 'upstream' || result.reason === 'connect') ? line.ep.id : undefined
        }
      }
      if (!gateway) learn(state, line, own, result, wasBusy, target.provider === ACCOUNT_PROVIDER, want.aux, fullSilent, wasGroupBusy)
    } else if (!state.closed && isOfficialBalanceRoute(line.ep.route) && result.state === 'refused' && result.reason === 'billing') {
      disableOfficialInsufficient(state, Date.now())
    }
    if (sentKey && admitted) noteRefusal(sentKey, result, current ? line.acct : undefined)
    state.wake()
  }
  state.seats.add(entry)
  return {
    endpointId: line.ep.id, provider: target.provider, model: target.model, route: target.route, baseURL: target.baseURL, replayEpoch,
    ...title ? { titleSignal: title.signal } : {},
    ...target.maxTokens === undefined ? {} : { maxTokens: target.maxTokens }, ...want.cacheWarm ? { warm: true as const } : {},
    get billing(): Seat['billing'] {
      if (paid) return 'payg'
      if (requiresProof && (!state.current(line) || !line.ep.enabled || state.needsProof(line))) return 'unknown'
      return 'subscription'
    },
    ...paid && line.ep.paidApproved === true ? { paidApproved: true } : {},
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
      if (admitted || released || state.closed || title?.signal.aborted) return false
      syncPlan(state)
      const at = Date.now(), pick = state.pickOf(entry.sessionId, want.model)
      if (!state.current(line) || !state.usable(line, want.model) || (paid && pick !== 'auto' && pick !== line.ep.route)) return false
      if (paid && state.isSubscriptionOnly(entry.sessionId)) return false
      // 拿到席位以后这个账号换了密钥：请求里可能已经拼进旧思考，退回去重新来过。
      if (!canReplay(state, line.ep.id, line.ep.id, replayEpoch)) return false
      if (!withinWorkRoutes(want.workRoutes, line.ep.route, line.meter)) return false
      // INV-01d atomic TOCTOU check: reject if paused/cooling/spent or caps (total/group/line) would be exceeded.
      const cur = state.as(line, want.model)
      if ((cur.paused !== undefined && cur.paused !== stopped) || cur.restUntil > at || cur.spent !== undefined) return false
      if (state.modes.totalLimit !== undefined && state.admittedTotal + 1 > state.modes.totalLimit) return false
      if (state.groupAdmitted(line.ep.group) + 1 > state.groupCap(line.ep.group)) return false
      if (line.slots.admitted + 1 > state.limit(line)) return false
      const pool = state.sharedLimits().get(line.ep.group), key = pool?.keys.get(line.ep.id)
      if (pool && pool.admitted >= pool.limit || key && key.admitted >= key.limit) return false
      const facts = paid && pick === 'auto' ? state.facts(want.model) : undefined
      const who = facts && state.who(want, facts)
      if (who?.pay === 'never') return false
      const reason = who && facts ? subscriptionRoom(who, facts, state.rule, at) : 'specified'
      if (reason === 'free') return false
      if (paid && state.d.paymentCurrent && !state.d.paymentCurrent(line.ep.id, target.provider)) return false
      if (store.planStamp) {
        const current = store.planStamp(line.ep.id)
        if (!current || current.revision !== state.storedPlan.revision || current.generation !== generation) return false
      }
      admitted = entry.admitted = true
      row.sentAt = at
      if (!paid && !gateway && !want.cacheWarm) noteSentAccount(state, line, row)
      const modelId = knownModelId(target.model)
      if (modelId) row.model = modelId
      line.slots.admitted++
      state.admittedTotal++
      lastAlive = at
      if (!want.aux) {
        s.sent = (s.sent ?? 0) + 1
        if (want.primary && !paid) state.activeUserHomes.set(line.ep.id, at)
      }
      if (why) row.routeReason = why
      if (paid && !gateway && !want.aux && isOfficialBalanceRoute(line.ep.route)) row.balancePick = reason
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
    finish: release, bindStep: id => { step = id },
    effort: (note, sent) => { row.effort = note; level = sent },
    alive: () => { heard = true; lastAlive = Date.now() },
    lifts: () => state.lifts,
    receipt: () => Object.freeze({ ...row }),
    level: () => level,
  }
}
