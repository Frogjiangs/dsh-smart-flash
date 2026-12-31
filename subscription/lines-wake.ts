import { boundaryReprobe, read } from './line-health.ts'
import { ACTIVE_HOME_MS, SLEPT_MS, WAIT, lostAt, meterReadDue, owns, workMeterVerified, type Line, type LinesState, type Waiter } from './lines-state.ts'

const wanted = (state: LinesState, l: Line): boolean =>
  state.canRead(l) && state.queue.some(w => !w.want.workRoutes || w.want.workRoutes.has(l.ep.route))

const needsWorkRead = (state: LinesState, l: Line): boolean =>
  state.d.check !== undefined && !state.paid(l) && !l.spent && l.acct.paused === undefined
  && state.d.registry.get(l.ep.route)?.quota !== 'none' && l.meter?.quotaUnknown !== true
  && !workMeterVerified(l.meter) && state.canRead(l)
  && state.queue.some(w => w.want.workRoutes?.has(l.ep.route) === true)

export function refreshDue(state: LinesState, now: number): void {
  // P2-18: fire any due Go monthly-boundary single delayed re-probe even when the queue is empty.
  for (const l of state.lines.values()) {
    if (l.boundaryProbe && l.boundaryProbe.at <= now && state.on(l.ep)) {
      const probe = l.boundaryProbe
      l.boundaryProbe = undefined
      void boundaryReprobe(state, l, probe)
    }
  }
  if (state.queue.length) {
    const work = state.queue.some(w => !w.want.aux)
    for (const l of state.lines.values()) {
      if (!wanted(state, l)) continue
      if (l.spent && !l.reading && l.spent.look <= now) {
        // P2-14: let read()/failRead() manage exponential backoff instead of eagerly resetting look here.
        void read(state, l)
      } else if (work && !l.reading && !l.spent && l.acct.paused === undefined && l.meter?.eligible
        && meterReadDue(l.readAt, now, WAIT.workReadMs) && state.needsProof(l)) {
        // The meter can expire during a long provider cooldown. Refresh before reconsidering the waiter.
        void read(state, l)
      } else if (needsWorkRead(state, l)) {
        // P1-04: share one bounded re-read across allowed work-routes waiters before admitting any inference.
        const wr = l.workRead
        if (l.reading) {
          if (!wr) l.workRead = { tries: 1, nextAt: Infinity }
        } else {
          const freshWindow = wr?.failedAt !== undefined && now - wr.failedAt >= WAIT.readEveryMs
          if (!wr || freshWindow) {
            l.workRead = { tries: !wr && l.meter?.readFailed === true ? 2 : 1, nextAt: Infinity }
            void read(state, l)
          } else if (wr.tries < 2 && wr.nextAt <= now) {
            l.workRead = { tries: wr.tries + 1, nextAt: Infinity }
            void read(state, l)
          }
        }
      } else if (work && l.acct.paused === undefined && (l.recheck === 'due' && l.acct.restUntil <= now
        || now - lostAt(l) >= WAIT.restMs)) {
        if (l.acct.restUntil <= now && (l.recheck || owns(l).some(o => o.silent && o.restUntil <= now))) l.recheck = 'reading'
        void read(state, l)
      }
    }
  }
}

export function nextWake(state: LinesState, seen: number): number {
  let at = Infinity
  for (const w of state.queue) at = Math.min(at, w.wakeAt, w.want.rest && w.want.rest.until > seen ? w.want.rest.until : Infinity)
  for (const l of state.lines.values()) {
    const shared = state.keyOf(l)?.rest?.restUntil
    if (shared && shared > seen) at = Math.min(at, shared)
    if (l.acct.restUntil > seen) at = Math.min(at, l.acct.restUntil)
    for (const { restUntil } of owns(l)) if (restUntil > seen) at = Math.min(at, restUntil)
    if (l.spent && !l.reading && wanted(state, l)) at = Math.min(at, l.spent.look)
    if (l.workRead && !l.reading && l.workRead.tries < 2 && l.workRead.nextAt < Infinity && needsWorkRead(state, l)) {
      at = Math.min(at, l.workRead.nextAt)
    }
    if (l.boundaryProbe && state.on(l.ep)) at = Math.min(at, l.boundaryProbe.at)
  }
  if (state.queue.some(w => w.want.rank >= 2)) {
    for (const t of state.activeUserHomes.values()) {
      const releaseAt = t + ACTIVE_HOME_MS + 1
      if (releaseAt > seen) at = Math.min(at, releaseAt)
    }
  }
  return at
}

/** Its end was slept through: a minute more. Also when a silence check ends this wait first: the step asks again. */
export function slept(state: LinesState, w: Waiter): boolean {
  const at = Date.now()
  if (at - w.wakeAt <= SLEPT_MS) return false
  const by = (end: number) => end && Math.max(end, at + WAIT.wokeMs)
  extend(w, by(w.limit.seat), by(w.limit.quota))
  // Failures from before the sleep would rest a line for that whole minute after just one more.
  for (const l of state.lines.values()) {
    l.acct.strikes = 0
    for (const own of owns(l)) own.strikes = 0
  }
  return true
}

/** It may wait until then, and so may the next tries of its step. */
export function extend(w: Waiter, seat: number, quota: number): void {
  w.limit = { ...w.limit, seat, quota }
  if (w.step) Object.assign(w.step, { seat, noQuota: !quota })
}
