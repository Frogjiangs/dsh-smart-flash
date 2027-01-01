/** What the owner sets on the panel: the switches and with them the official balance, how many at once, how new work is
 * shared out, the day a quota starts again. Only their switch turns the official balance on; a 402 turns it off too. */
import { LIMIT_GUARD, isValidMonthlyResetDay, type EndpointPlan, type LimitMode } from '../src/endpoints.ts'
import { OFFICIAL_BALANCE_ROUTE, isOfficialBalanceRoute } from './channels.ts'
import { DEFAULT_WEIGHT } from './choose.ts'
import type { LiveSharePolicy } from './contracts.ts'
import { CLOSED, officialOnIn, type LinesState, type ModesSnapshot, type OfficialOffBy } from './lines-state.ts'
import { reconcilePicks } from './sessions.ts'
import { applyShareEdit, followModes, followPicks, followShare, isLimitMode, type SharePolicyInput } from './shared-settings.ts'
import { flush, pendingOff, save, saveStore, write } from './state-files.ts'

export { parseModes, parseShareSnap, validateSharePolicyInput, type SharePolicyInput } from './shared-settings.ts'

const OFFICIAL_OFF_NOTE = '官方余额不足，已自动关闭。这个会话已改回「自动」'
/** Only the switch (setOfficial) turns the official balance on or off: any other save keeps every official row's switch
 * as in force, whatever the plan sent says (a draft read before an off must not turn it back on); a row not in force
 * comes in off. */
export const keepOfficial = (plan: EndpointPlan, inForce: EndpointPlan): EndpointPlan => {
  const was = new Map(inForce.endpoints.filter(e => isOfficialBalanceRoute(e.route)).map(e => [e.id, e]))
  return {
    ...plan,
    endpoints: plan.endpoints.map(e => isOfficialBalanceRoute(e.route)
      ? { ...e, enabled: was.get(e.id)?.enabled === true, paidApproved: was.get(e.id)?.paidApproved === true } : e),
  }
}
/** Everything a save sets but the official balance's switch, in a stable order. A save that differs from the plan in
 * force only there is the owner flipping that switch; any other was read before the last off, or changes more. */
const routingRows = (plan: EndpointPlan): string => JSON.stringify([
  ...plan.groups.map(g => JSON.stringify([g.id, g.route, g.label, g.limit, g.monthlyResetDay ?? null])),
  ...plan.endpoints.map(e => JSON.stringify([e.id, e.route, e.group, e.label, e.limit,
    isOfficialBalanceRoute(e.route) ? null : e.enabled, e.providerRef ?? null])),
].sort())

/** Store the owner's plan. Only the switch (`official`: setOfficial) moves the official balance; any other save keeps
 * every official row's switch as in force (keepOfficial). The switch is the consent: on approves, off withdraws. Off
 * never waits for the disk: when the store refuses, it is off in memory at once and written later; on, and any
 * other change, is refused until the store takes it. While an off waits for the disk, only the owner flipping that one
 * switch (a plan that matches the one in force in everything else) may turn it on. */
export function savePlan(state: LinesState, plan: EndpointPlan, official = false, fixedGroups?: readonly string[]): EndpointPlan {
  const draft = official ? structuredClone(plan) : keepOfficial(structuredClone(plan), state.plan)
  if (official) for (const ep of draft.endpoints) if (isOfficialBalanceRoute(ep.route)) ep.paidApproved = ep.enabled
  // Single-key group compatibility: sync group.limit and sole endpoint.limit when only one side changed
  // (multi-key groups strictly keep group.limit as the account-level hard cap, INV-01a/b).
  const validLimit = (n: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= LIMIT_GUARD
  for (const g of draft.groups) {
    const eps = draft.endpoints.filter(e => e.group === g.id)
    if (eps.length !== 1) continue
    const ep = eps[0]!, prevG = state.plan.groups.find(x => x.id === g.id), prevE = state.plan.endpoints.find(x => x.id === ep.id)
    if (prevG && prevE && g.limit === prevG.limit && ep.limit !== prevE.limit && validLimit(ep.limit)) g.limit = ep.limit
    else if (prevG && prevE && g.limit !== prevG.limit && ep.limit === prevE.limit && validLimit(g.limit)) ep.limit = g.limit
  }
  const onlySwitch = routingRows(draft) === routingRows(state.plan)
  const next = state.normalized(draft)
  const toFix = new Set<string>()
  for (const gid of fixedGroups ?? []) {
    const g = next.groups.find(x => x.id === gid)
    if (g && !isOfficialBalanceRoute(g.route)) toFix.add(gid)
  }
  for (const g of next.groups) {
    if (isOfficialBalanceRoute(g.route)) continue
    const prev = state.plan.groups.find(x => x.id === g.id)
    if (prev && prev.limit !== g.limit) toFix.add(g.id)
  }
  const on = officialOnIn(next) && (onlySwitch || !state.offPending)
  const wasOn = state.isOfficialEnabled()
  try {
    saveStore(state, next, !(official && onlySwitch))
  } catch (error) {
    // On needs the disk, and so does any change but the off. The off alone is in force at once, said so by the caller.
    if (!official || on || (!wasOn && !(onlySwitch && state.offPending))) throw error
    stopOfficial(state, 'user', true)
    if (onlySwitch) return state.plan
    throw Error(`官方余额已关闭。其他改动没存上：${error instanceof Error ? error.message : String(error)}`)
  }
  if (toFix.size > 0) changeModes(state, modes => {
    const groups = { ...modes.groups }
    const endpoints = { ...modes.endpoints }
    let changed = false
    for (const gid of toFix) {
      if (groups[gid] !== 'fixed') { groups[gid] = 'fixed'; changed = true }
      for (const e of next.endpoints) if (e.group === gid && endpoints[e.id] !== undefined) { delete endpoints[e.id]; changed = true }
    }
    return changed ? { ...modes, groups, endpoints } : modes
  })
  // An official switched on again leaves an earlier 402 behind, and re-reads the newly bound source on next view.
  if (official && on && (!wasOn || state.insufficient)) {
    const insufficient = state.insufficient
    state.insufficient = undefined
    for (const l of state.lines.values()) {
      if (!state.paid(l)) continue
      l.lifted = (l.lifted ?? 0) + 1
      l.meter = undefined
      l.readAt = 0
      if (insufficient) Object.assign(l, { restUntil: 0, strikes: 0, paused: undefined })
    }
  }
  state.apply()
  return state.plan
}

export function reload(state: LinesState): void {
  let stored: EndpointPlan
  try { stored = state.d.store.read() } catch { return }
  // 这一下没读到，拿回来的是替身：手里的方案照用（“已用完”也在里面），读得到时 syncDiscovery 会再来一次。
  if (state.d.store.unreadable === true) return
  const peer = stored.revision !== state.storedPlan.revision
  if (peer) state.observeEdit(stored)
  // Another DSH writes its reset days just after its plan. This read may have come between the two.
  state.rereadAt = peer ? Date.now() + 1_000 : 0
  state.storedPlan = state.normalized(stored)
  // An off not on disk yet (402 or the owner's) stays off (lines.ts apply), and goes there now if the store takes it.
  if (state.offPending) flush(state, true)
  state.apply()
}

/** Read the two shared switches, and the settings beside them, before using a cached plan. A reload wakes the queue synchronously. */
export function syncPlan(state: LinesState): void {
  const store = state.d.store
  if (state.closed || !store?.planStamp || state.syncingPlan) return
  state.syncingPlan = true
  try {
    const moved = followModes(state)
    followShare(state)
    const picksMoved = followPicks(state)
    if (store.planStamp()?.revision !== state.storedPlan.revision || (state.rereadAt && Date.now() >= state.rereadAt)) reload(state)
    else if (moved) state.apply()
    else if (picksMoved) { reconcilePicks(state); state.wake() }
    if (state.offPending || !state.isOfficialEnabled()) return
    const by = pendingOff(state)
    if (by) stopOfficial(state, by, true)
  } finally { state.syncingPlan = false }
}

/** A 402, or a reading that says the official balance is gone: off at once (rule 5). */
export function disableOfficialInsufficient(state: LinesState, now: number, balance?: { balanceCny?: number; balanceUsd?: number }): void {
  const has = balance?.balanceCny !== undefined || balance?.balanceUsd !== undefined
  const bal = has ? balance : state.insufficient?.bal
  state.insufficient = { at: now, ...bal ? { bal } : {} }
  stopOfficial(state, 'balance')
}

/** The one way the official balance goes off without the disk: off in memory at once (a seat not yet admitted
 * included), marked in lines.json so a restart keeps it off, into endpoints.sqlite now or, while the store refuses
 * (`refused`: it just did), later (state-files.ts flush). */
export function stopOfficial(state: LinesState, by: OfficialOffBy, refused = false): void {
  state.offPending = by
  state.unsaved.add('lines')
  flush(state, !refused)
  state.apply(by === 'balance' ? OFFICIAL_OFF_NOTE : undefined)
}

/** Overlay a default-OFF DeepSeek 官方余额 entry when an existing endpoints.sqlite does not yet contain one. */
export function syncOfficialDefault(state: LinesState, providerRef = 'deepseek'): void {
  if (state.closed) return
  const ch = state.d.registry.get(OFFICIAL_BALANCE_ROUTE)
  if (!ch || state.d.store.unreadable === true || state.storedPlan.endpoints.some(e => isOfficialBalanceRoute(e.route))) {
    if (state.officialOverlay.endpoints.length) {
      state.officialOverlay = { groups: [], endpoints: [] }
      state.apply()
    }
    return
  }
  const gIds = new Set(state.storedPlan.groups.map(g => g.id.toLowerCase()))
  const eIds = new Set(state.storedPlan.endpoints.map(e => e.id.toLowerCase()))
  let gid = `${OFFICIAL_BALANCE_ROUTE}-main`
  for (let n = 2; gIds.has(gid.toLowerCase()); n++) gid = `${OFFICIAL_BALANCE_ROUTE}-g${n}`
  let eid = `${OFFICIAL_BALANCE_ROUTE}-1`
  for (let n = 2; eIds.has(eid.toLowerCase()); n++) eid = `${OFFICIAL_BALANCE_ROUTE}-${n}`
  const nextOverlay = {
    groups: [{ id: gid, route: OFFICIAL_BALANCE_ROUTE, label: '默认账号', limit: ch.defaultLimit, limitSource: ch.limitSource }],
    endpoints: [{
      id: eid, label: ch.name, route: OFFICIAL_BALANCE_ROUTE, group: gid, limit: ch.defaultLimit, limitSource: ch.limitSource,
      enabled: false, providerRef,
    }],
  }
  if (JSON.stringify(nextOverlay) === JSON.stringify(state.officialOverlay)) return
  state.officialOverlay = nextOverlay
  state.apply()
}

/** The owner's change goes on top of what the file says now. True: another DSH's was taken over with it (state.apply). */
function changeModes(state: LinesState, change: (now: ModesSnapshot) => ModesSnapshot): boolean {
  const moved = followModes(state), next = change(state.modes)
  if (next === state.modes) return moved
  state.modes = next
  state.unreadableSettings.delete('modes')
  save(state, 'modes')
  return moved
}

export function setTotalLimit(state: LinesState, limit: number | null | undefined): void {
  if (state.closed) throw Error(CLOSED)
  const ok = typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= LIMIT_GUARD
  if (limit !== null && limit !== undefined && !ok) throw Error('合计上限请填正整数，或选自动。')
  const moved = changeModes(state, ({ totalLimit: _old, ...rest }) => ok ? { ...rest, totalLimit: limit as number } : rest)
  if (moved) state.apply()
  else state.wake()
}

/** 「自动 / 固定 N 条」 for one account. As in 0.2.25/0.2.26: the mode goes to limit-modes.json and a fixed value
 * into the stored group (and its endpoints), never a new field in endpoints.sqlite. */
export function setLimitMode(state: LinesState, groupId: string, mode: LimitMode, fixedLimit?: number): void {
  if (state.closed) throw Error(CLOSED)
  if (!isLimitMode(mode)) throw Error('并发上限模式只能是自动或固定。')
  const group = state.plan.groups.find(g => g.id === groupId)
  if (!group) throw Error('找不到这个账号，可能在别处删了。')
  if (fixedLimit !== undefined && (!Number.isSafeInteger(fixedLimit) || fixedLimit < 1 || fixedLimit > LIMIT_GUARD)) {
    throw Error('最多同时几条，请填正整数。')
  }
  const own = [...state.lines.values()].filter(l => l.ep.group === groupId)
  const value = fixedLimit ?? Math.max(1, ...own.map(l => state.limit(l)))
  const official = isOfficialBalanceRoute(group.route)
  if (mode === 'fixed' || official) saveGroupLimit(state, groupId, value)
  if (!official) changeModes(state, modes => {
    const endpoints = { ...modes.endpoints }
    for (const l of own) delete endpoints[l.ep.id]
    return { ...modes, groups: { ...modes.groups, [groupId]: mode }, endpoints }
  })
  state.apply()
}

function saveGroupLimit(state: LinesState, groupId: string, n: number): void {
  const next = structuredClone(state.storedPlan)
  let group = next.groups.find(g => g.id === groupId)
  if (!group) {
    // The default official row lives in memory until its first change: written now, still off and not approved.
    const og = state.officialOverlay.groups.find(g => g.id === groupId)
    if (!og) return
    next.groups.push({ ...og })
    for (const e of state.officialOverlay.endpoints) if (e.group === groupId) next.endpoints.push({ ...e, enabled: false, paidApproved: false })
    group = next.groups.at(-1)!
  }
  const old = group.limit
  const eps = next.endpoints.filter(e => e.group === groupId)
  group.limit = n
  for (const e of eps) if (eps.length === 1 || e.limit === old || e.limit > n) e.limit = n
  saveStore(state, next)
  if (state.storedPlan.endpoints.some(e => isOfficialBalanceRoute(e.route))) state.officialOverlay = { groups: [], endpoints: [] }
}

/** One account's day of the month its quota starts again (1–31; null: upstream's date, else 30 days). The store keeps
 * it in endpoints.monthly-resets.json beside endpoints.sqlite, as 0.2.27 does. */
export function setMonthlyResetDay(state: LinesState, groupId: string, day: number | null | undefined): void {
  if (state.closed) throw Error(CLOSED)
  if (day !== null && day !== undefined && !isValidMonthlyResetDay(day)) throw Error('请填 1 到 31 的整数，或留空自动')
  const next = structuredClone(state.storedPlan)
  const group = next.groups.find(g => g.id === groupId && !isOfficialBalanceRoute(g.route))
  if (!group) throw Error('找不到这个账号，可能在别处删了。')
  if (group.monthlyResetDay === (day ?? undefined)) return
  if (day === null || day === undefined) delete group.monthlyResetDay
  else group.monthlyResetDay = day
  saveStore(state, next)
  state.apply()
}

export function sharePolicy(state: LinesState): LiveSharePolicy {
  const { version: _v, countsSince, ...p } = state.share
  return { ...p, weights: { ...p.weights }, order: [...p.order], counts: { ...p.counts }, ...countsSince > 0 ? { countsSince } : {} }
}

export function setSharePolicy(state: LinesState, input: SharePolicyInput): LiveSharePolicy {
  if (state.closed) throw Error(CLOSED)
  followShare(state)
  const validated = applyShareEdit(state, input)
  const was = state.share
  const diff = (validated.mode === 'ratio' && was.mode !== 'ratio') || Object.keys({ ...was.weights, ...validated.weights })
    .some(k => (was.weights[k] ?? DEFAULT_WEIGHT) !== (validated.weights[k] ?? DEFAULT_WEIGHT))
  state.share = { version: 1, ...validated, counts: diff ? {} : { ...was.counts }, countsSince: diff ? Date.now() : was.countsSince }
  if (!write(state, 'share')) {
    state.share = was
    throw Error('设置没存上：磁盘写不进去。请稍后再点一次')
  }
  state.unsaved.delete('share')
  state.unreadableSettings.delete('share')
  state.wake()
  return sharePolicy(state)
}
