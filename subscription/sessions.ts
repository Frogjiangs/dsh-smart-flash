/** What each conversation remembers: what it was told to use and by whom, the account that answered it last, whom it
 * follows, the Bridge's mark. And which sessions are T3's work, or another one's. */
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, isOfficialBalanceRoute, isLivePickValue } from './channels.ts'
import { homeOf, works } from './choose.ts'
import type { LiveFollowers, LivePick } from './contracts.ts'
import { isEphemeralAuxSessionId } from './dsh-compat.mjs'
import { asObject } from './files.ts'
import { finite, type Choice, type LinesState, type Sess } from './lines-state.ts'
import { sessionTag } from './run-log.ts'
import { save } from './state-files.ts'

const MAX_SESSIONS = 256
const HARD_SESSIONS = 2048
/** Conversations whose pick is kept for the next start. */
const MAX_PICKS = 200
/** Session ids the Bridge gives the work sessions it opens: T3's work. */
export const WORK_SESSION_PREFIX = 't3-'
export { isBackgroundAuxiliary } from './session-routing.ts'
type SessionLinks = { readonly parentSession?: unknown; readonly origin?: unknown }
/** A session DSH started under another one (subagent, workflow child); side conversations and rewinds are the owner's. */
export function isChildSession(header?: SessionLinks): header is SessionLinks & { readonly parentSession: string } {
  const parent = header?.parentSession
  return typeof parent === 'string' && parent.length > 0 && header?.origin !== 'side' && header?.origin !== 'rewind'
}
export function isBackgroundSession(sessionId: string, header?: SessionLinks): boolean {
  return (typeof sessionId === 'string' && sessionId.startsWith(WORK_SESSION_PREFIX)) || isChildSession(header)
}

/** picks.json's rows; one that does not read as a pick is left out. */
export function parsePicks(raw: Record<string, unknown> | undefined): [string, Choice][] {
  const rows: unknown[] = Array.isArray(raw?.picks) ? raw.picks.slice(-MAX_PICKS) : []
  return rows.flatMap((row): [string, Choice][] => {
    const [tag, choice] = Array.isArray(row) ? row as unknown[] : []
    const { pick, picked } = asObject(choice) ?? {}, { by, at, note } = asObject(picked) ?? {}
    if (typeof tag !== 'string' || !isLivePickValue(pick)) return []
    if (by === 'fallback') return [[tag, { pick, picked: { by, ...typeof note === 'string' ? { note } : {} } }]]
    return finite(at) ? [[tag, { pick, picked: { ...by === 'user' ? { by } : {}, at } }]] : []
  })
}

const UNLINKED_NOTE = '原来指定的订阅线路已移除，这个会话已改回「自动」'

/** Reconcile active and saved choices together. A new explicit pick clears the notice for just that conversation. */
export function reconcilePicks(state: LinesState, officialOffNote?: string): void {
  const official = state.isOfficialEnabled()
  const note = officialOffNote ?? '官方余额已关闭，这个会话已改回「自动」'
  function fallback(route: LivePick): Choice['picked'] {
    if (!official && route === OFFICIAL_BALANCE_ROUTE) return { by: 'fallback', note }
    if (route === 'auto' || DEFAULT_REGISTRY.get(route)) return
    const ch = state.d.registry.get(route)
    if (ch && ch.billing !== 'subscription') return { by: 'fallback' }
    if (state.d.store.unreadable) return
    const eps = state.plan.endpoints.filter(e => e.route === route)
    if (ch) return eps.length ? undefined : { by: 'fallback', note: UNLINKED_NOTE }
    if (!eps.length || state.d.registry.dropUnknown?.(eps.map(e => e.providerRef)) === true) return { by: 'fallback' }
  }
  let moved = false
  for (const s of [...state.sessions.values(), ...state.picks.values(), ...state.memPicks.values()]) {
    const picked = fallback(s.pick)
    if (picked) Object.assign(s, { pick: 'auto', picked })
    else if (official && s.picked?.by === 'fallback' && s.picked.note !== undefined && s.picked.note !== UNLINKED_NOTE) delete s.picked.note
    else continue
    moved = true
  }
  if (moved) save(state, 'picks')
}

export function peekSess(state: LinesState, id: string): Sess {
  if (isEphemeralAuxSessionId(id)) return { pick: 'auto', t3: 0 }
  return state.sessions.get(id) ?? { pick: 'auto', t3: 0, ...(state.memPicks.get(id) ?? state.picks.get(sessionTag(id))) }
}

export function sessOf(state: LinesState, id: string): Sess {
  // A lease can own a receipt without registering a conversation or disturbing the LRU.
  if (isEphemeralAuxSessionId(id)) return { pick: 'auto', t3: 0 }
  const had = state.sessions.get(id)
  const mem = had ? undefined : state.memPicks.get(id)
  const s: Sess = had ?? { pick: 'auto', t3: 0, ...(mem ?? state.picks.get(sessionTag(id))) }
  if (mem !== undefined) state.memPicks.delete(id)
  // Refresh LRU position without extra allocation.
  state.sessions.delete(id)
  state.sessions.set(id, s)
  if (!had && state.sessions.size > MAX_SESSIONS) evict(state, id)
  return s
}

/** Oldest first. Never one in use, a Bridge mark (it keeps T3's work off the official balance), or a followed parent;
 * past HARD_SESSIONS (2048), demote idle hand-picked sessions to lightweight Choice records in `memPicks` when not in `picks` (P2-19). */
const pinnedUser = (s: Sess) => s.picked !== undefined && s.picked.by !== 't3' && s.picked.by !== 'fallback'
  && (s.pick !== 'auto' || s.follow !== undefined)
function evict(state: LinesState, keep: string): void {
  const followed = new Set<string | undefined>([...state.sessions.values()].map(s => s.follow))
  for (const cap of [MAX_SESSIONS, HARD_SESSIONS]) {
    for (const [key, s] of state.sessions) {
      if (state.sessions.size <= cap) break
      if (key === keep || s.t3 > 0 || sessBusy(state, key)) continue
      if (cap === MAX_SESSIONS && (s.picked !== undefined || followed.has(key))) continue
      if (cap === HARD_SESSIONS && (pinnedUser(s) || followed.has(key))) continue
      state.sessions.delete(key)
    }
  }
  if (state.sessions.size > HARD_SESSIONS) {
    for (const [key, s] of state.sessions) {
      if (state.sessions.size <= HARD_SESSIONS) break
      if (key === keep || s.t3 > 0 || sessBusy(state, key) || followed.has(key)) continue
      if (pinnedUser(s)) {
        const persisted = state.picks.get(sessionTag(key))
        const matchesPersisted = persisted !== undefined && persisted.pick === s.pick
          && persisted.picked?.by === s.picked?.by && s.follow === undefined
        if (!matchesPersisted) {
          state.memPicks.set(key, { pick: s.pick, ...s.picked ? { picked: s.picked } : {}, ...s.follow ? { follow: s.follow } : {} })
        }
      }
      state.sessions.delete(key)
    }
  }
}

export function sessBusy(state: LinesState, id: string): boolean {
  return state.queue.some(w => w.want.sessionId === id) || [...state.seats].some(s => s.sessionId === id)
}

export function sweepDisposed(state: LinesState, id: string): void {
  const s = state.sessions.get(id)
  if (!s?.disposed || sessBusy(state, id)) return
  // CORE-09: run deferred T3 stop callbacks once the disposed session finishes its last seat/waiter (zero permanent s.t3 > 0 leak).
  const callbacks = s.onDisposedIdle
  if (callbacks?.length) {
    s.onDisposedIdle = undefined
    for (const fn of callbacks) fn()
  }
  if (state.sessions.get(id) === s && s.t3 <= 0 && !sessBusy(state, id)) {
    state.sessions.delete(id)
    state.reported.delete(id)
  }
}

export function forgetSession(state: LinesState, id: string, defer = false, onIdle?: () => void): boolean {
  state.memPicks.delete(id)
  const s = state.sessions.get(id)
  if (sessBusy(state, id) || (s?.t3 ?? 0) > 0) {
    // Its Bridge mark stays until the step still running ends: a retry within it must not reach the official balance.
    if (defer && s) {
      s.disposed = true
      if (onIdle) (s.onDisposedIdle ??= []).push(onIdle)
    }
    return false
  }
  state.reported.delete(id)
  return state.sessions.delete(id)
}

/** CORE-09 Sub-bug C: when a fresh Session object reuses `id` while a prior disposed generation is still finishing,
 * detach the disposed Sess and its in-flight seats/waiters onto a tombstone key so the recreated session starts clean. */
export function detachDisposed(state: LinesState, id: string): void {
  const s = state.sessions.get(id)
  if (!s?.disposed) return
  if (!sessBusy(state, id)) {
    sweepDisposed(state, id)
    return
  }
  const tombstone = `${id}\0disposed#${++state.disposeSeq}`
  state.sessions.delete(id)
  state.sessions.set(tombstone, s)
  for (const w of state.queue) if (w.want.sessionId === id) w.want.sessionId = tombstone
  for (const seat of state.seats) if (seat.sessionId === id) seat.sessionId = tombstone
  state.reported.delete(id)
}

export function followPick(s: LinesState, id: string, parent: string): void {
  if (id === parent || s.sessions.get(id)?.follow === parent) return
  for (let d = 0, cur: string | undefined = parent; d < 8 && cur !== undefined; d++, cur = s.sessions.get(cur)?.follow) if (cur === id) return
  sessOf(s, id).follow = parent
  s.wake()
}

export function setPick(state: LinesState, id: string, value: LivePick, by?: 't3' | 'user'): void {
  if (isEphemeralAuxSessionId(id)) return
  // T3's work never pays: it may choose 「自动」 or a subscription line, never the official balance.
  if (value !== 'auto' && by === 't3' && (isOfficialBalanceRoute(value) || state.billing(value) !== 'subscription')) {
    throw Error('T3 只能选「自动」或已打开的订阅线路，不能指定官方余额。')
  }
  if (isOfficialBalanceRoute(value) && !state.isOfficialEnabled()) {
    throw Error('官方余额没打开。要用请打开闪电面板左下角或「管理线路和账号」里的开关，用到会扣费。')
  }
  const s = sessOf(state, id)
  state.memPicks.delete(id)
  s.pick = value
  s.picked = { ...by ? { by } : {}, at: Date.now() }
  // Written at once: DSH may quit right after. 「自动」 is what no pick means, except where it overrides a followed one.
  const tag = sessionTag(id), had = state.picks.delete(tag), keep = by !== 't3' && (value !== 'auto' || s.follow !== undefined)
  if (keep) state.picks.set(tag, { pick: value, picked: s.picked })
  if (state.picks.size > MAX_PICKS) state.picks.delete(state.picks.keys().next().value!)
  if (had || keep) save(state, 'picks')
  // A waiting conversation moved to a line that is free takes it now, not at the next wake.
  state.wake()
}

function follows(state: LinesState, key: string, s: Sess, target: string): boolean {
  if (s.picked !== undefined || s.disposed) return false
  let cur: Sess | undefined = s
  const seen = new Set([key])
  for (let d = 0; d < 8 && cur?.follow !== undefined && cur.picked === undefined; d++) {
    const next = cur.follow
    if (next === target) return true
    if (seen.has(next)) return false
    seen.add(next)
    cur = state.sessions.get(next)
  }
  return false
}

/** Whom a pick in `id` moves too: the sessions open now that follow it and never got a pick of their own (lines-state.ts pickOf).
 * T3's work session follows one as well, and may pay, while the Bridge sends its turn there (`t3`). Between two turns it
 * has no work a pick could move. */
export function followersOf(state: LinesState, id: string, model?: string): LiveFollowers | undefined {
  let total = 0
  let waiting = 0
  let sending = 0
  const on = new Map<string, number>()
  const by = state.factsBy()
  for (const [key, s] of state.sessions) {
    if (!follows(state, key, s, id) || (key.startsWith(WORK_SESSION_PREFIX) && !s.t3)) continue
    total++
    if (state.queue.some(w => w.want.sessionId === key && !w.want.aux)) {
      waiting++
      continue
    }
    const last = s.receipts?.findLast(r => !r.auxiliary)
    if (last?.state === 'pending') sending++
    const pick = state.pickOf(id, s.model ?? model)
    const facts = by.of(s.model)
    // Between two requests a new pick leaves the next account open: then it is on none.
    const line = last && (last.state === 'pending' || last.route === pick) ? facts.find(l => l.id === last.endpointId)
      : pick === 'auto' ? homeOf(s.account, facts) : undefined
    if (line && (last?.state === 'pending' || works(line, Date.now()))) on.set(line.group, (on.get(line.group) ?? 0) + 1)
  }
  if (!total) return undefined
  return { total, waiting, sending, accounts: state.plan.groups.flatMap(g => on.has(g.id) ? [{ group: g.id, count: on.get(g.id)! }] : []) }
}

/** The Bridge observes T3's steps in this session: it queues behind the owner, leaves the owner a seat, and stays on
 * subscription lines (bridge-port.ts `subscriptionOnly`). */
export function requireSubscription(state: LinesState, id: string): () => void {
  const s = sessOf(state, id)
  s.t3++
  let undone = false
  return () => {
    if (undone) return
    undone = true
    s.t3 = Math.max(0, s.t3 - 1)
    if (s.t3 === 0) sweepDisposed(state, id)
  }
}
