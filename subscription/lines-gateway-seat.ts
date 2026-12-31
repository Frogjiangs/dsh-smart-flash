/** Gateway seat selection extracted from `lines-queue.ts` (acyclic DAG: `lines.ts` -> `lines-gateway-seat.ts` -> `lines-queue.ts`). */
import { capacityGroup } from './choose-share.ts'
import { able, choose, type Account } from './choose.ts'
import { takeSeat } from './lines-queue.ts'
import { ACTIVE_HOME_MS, WAIT, LinesState, workFacts, type GatewayOccupant, type Seat, type Want } from './lines-state.ts'

/** A desktop chat comes back for its seat within seconds: the tool calls between two steps rarely take longer. Without this
 * pause an outside tool gets the seat in every gap and is stopped at every step, each time with a full prompt on the bill. */
const GIVE_BACK_MS = 12_000

export type GatewaySeatRequest = {
  ids: ReadonlySet<string>; avoid?: ReadonlySet<string>; model?: string; sessionId: string; deadline: number
  home?: Account; since?: number; occupant?: GatewayOccupant; onWait?(at: number): void
  /** Only keeps a cache alive: anybody else who needs the seat gets it. */
  warm?: boolean
}

/** Seats an outside tool leaves alone, by line: those the desktop used moments ago, where it had to take one back. */
function kept(state: LinesState, now: number): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const [id, left] of state.takenBack) {
    const recent = left.filter(at => at <= now && now - at < GIVE_BACK_MS)
    if (recent.length) out.set(id, recent)
    if (recent.length || [...state.seats].some(s => s.desk === id)) state.takenBack.set(id, recent)
    else state.takenBack.delete(id)
  }
  return out
}

/** No queue, warm eviction, lazy discovery or DSH conversation. Keep every busy slot in the facts. */
export function tryGatewaySeat(state: LinesState, request: GatewaySeatRequest): Seat | undefined {
  const { ids, model, sessionId, deadline, avoid, home, since, occupant, warm = false } = request
  const now = Date.now()
  if (state.closed || deadline <= now || !/^ephemeral-aux:gateway:[1-9]\d*$/.test(sessionId)) return
  const want: Want = {
    sessionId, model, rank: 3, aux: true, primary: false, quick: false, cacheWarm: warm, reads: false,
    image: false, compare: false, pay: 'never', exclude: new Set(), avoid: avoid ?? new Set(),
  }
  // The desktop goes first wherever it can go. An account it cannot use is no reason to keep anyone waiting.
  const pass = state.factsBy()
  const first = new Set(state.queue.filter(w => w.want.primary || w.want.rank === 0).flatMap(({ want: w }) => {
    const facts = pass.of(w.model)
    return able(state.who(w, facts), workFacts(w, facts, id => state.canWorkVerify(id, now)), now).map(l => l.id)
  }))
  // The gateway advertises each model's own window. It does not prepare a DSH subscription call.
  const back = kept(state, now), all = state.facts(model, undefined, undefined, 'gateway')
  const firstPools = new Set(all.filter(l => first.has(l.id) && l.capacityGroup !== undefined).map(capacityGroup))
  const seats = (group?: string) => all.reduce((n, l) => n + (group === undefined || l.group === group || l.capacityGroup === group || l.keyPool?.id === group ? back.get(l.id)?.length ?? 0 : 0), 0)
  const facts = all.map(l => {
    if (!ids.has(l.id) || l.paid) return { ...l, on: false }
    const limit = first.has(l.id) || firstPools.has(capacityGroup(l)) ? Math.min(l.busy, l.limit) : Math.max(0, l.limit - (back.get(l.id)?.length ?? 0))
    const open = { ...l, limit,
      ...l.groupLimit === undefined ? {} : { groupLimit: l.groupLimit - seats(l.group) },
      ...l.capacityLimit === undefined ? {} : { capacityLimit: l.capacityLimit - seats(l.capacityGroup) },
      ...l.keyPool ? { keyPool: { ...l.keyPool, limit: l.keyPool.limit - seats(l.keyPool.id) } } : {},
    }
    // Keep soft-avoided accounts from looking weak to keepGood() and displacing an available healthy seat.
    return avoid?.has(l.id) ? { ...open, strikes: 0, ttft: l.ttft ?? 0 } : open
  })
  // Only the choice uses conversation affinity. The seat stays auxiliary, without a DSH session or share counters.
  // A desktop chat that is being answered has its seat. The free one beside it is of use only to a tool, and a second chat can
  // still take it back. With no chat being answered, the recent one finds its seat free.
  const { cap, activeUserHomes: recent = new Set<string>(), ...settings } = state.rule, working = new Set([...state.seats].flatMap(s => s.desk ?? []))
  const rule = { ...settings, cap: cap === undefined ? undefined : cap - seats(), attendedMs: WAIT.gatewayHomeMs,
    activeUserHomes: new Set([...recent].filter(id => !working.has(id))) }
  const decision = choose({ ...want, aux: false, rank: recent.size ? 3 : 1, last: working.size > 0,
    account: home, pick: 'auto', since: since ?? now, asked: since ?? now,
    limit: { seat: deadline, quota: 0, undated: false } }, facts, rule, now)
  if (decision.kind !== 'take') {
    if (decision.kind === 'wait') request.onWait?.(decision.wakeAt)
    for (const at of state.activeUserHomes.values()) request.onWait?.(at + ACTIVE_HOME_MS + 1)
    for (const at of [...back.values()].flat()) request.onWait?.(at + GIVE_BACK_MS)
  }
  if (decision.kind !== 'take' || decision.line.paid || !ids.has(decision.line.id)) return
  const line = state.lines.get(decision.line.id)
  if (!line || !state.usable(line, model) || state.billing(line.ep.route) !== 'subscription') return
  return takeSeat(state, line, want, decision, true, occupant)
}
