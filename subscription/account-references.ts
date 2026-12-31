import { keyNamed } from './channels-helpers.ts'

export const REFERENCE_IN_USE = '同一套餐的另一个账号正在使用这把密钥。要改用这个账号，请先在「管理线路和账号」停用另一个账号。'
export const SHARED_MODELS = '这个配置可增加可选型号，与已有账号共用密钥、额度和并发上限。'

export type ReferenceCheck = {
  ref(provider: string): unknown
  models(provider: string, route: string): readonly string[]
}

/** The same credential may add a genuinely different model. Only count models the host can resolve. */
export function addsModels(check: ReferenceCheck | undefined, route: string, provider: string, active: readonly string[]): boolean {
  if (!check || !active.length) return false
  const offered = new Set(active.flatMap(id => check.models(id, route)))
  return offered.size > 0 && check.models(provider, route).some(model => !offered.has(model))
}

/** Compare DSH reference names within a route. Never read, retain or return the key itself. */
export function repeatedReferences<T extends { route?: string }>(items: readonly T[], reference: (item: T) => unknown): T[][] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    if (!item.route) continue
    const ref = reference(item)
    const id = typeof ref === 'string' && bindingId(item.route, ref)
    if (!id) continue
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return [...groups.values()].filter(group => group.length > 1)
}

type SeatSlots = { busy: number; admitted: number }
type KeyCapacity = { admitted: number; id: string; limit: number; fixed?: number; away: number; members: number }
type CapacityPool = SeatSlots & {
  id: string; groups: Set<string>; keys: Map<string, KeyCapacity>
  limit: number; ceiling: number; away: number; fixed: boolean; tag: string
}

export function bindingId(route: string, ref?: string): string | undefined {
  return ref && keyNamed(ref) ? route + '\0' + ref : undefined
}

/** A detached request still occupies the reference it used. Keep the name in memory only.
 * Slot object identity distinguishes a deleted and recreated row with the same ID. */
export type SeatBinding = { endpointId: string; slots: SeatSlots; binding?: string; admitted: boolean }

function newPool(id: string): CapacityPool {
  return { id, groups: new Set(), keys: new Map(), limit: 0, ceiling: 0, away: 0, busy: 0, admitted: 0, fixed: false, tag: '' }
}

/** Join account groups sharing a reference without changing any saved row. Each group retains its own
 * upper bound. A second copy of a key cannot create extra seats, even in a multi-key account. */
export function sharedCapacity<T extends {
  ep: { id: string; route: string; group: string; enabled: boolean }
  slots: SeatSlots; fixed?: number
}>(lines: ReadonlyMap<string, T>, bindings: readonly { id: string; route: string; ref: string }[],
    seats: ReadonlySet<SeatBinding>, limits: { group(id: string): number; line(line: T): number; learned: ReadonlyMap<string, number> }) {
  const pools = new Map<string, CapacityPool>(), byRef = new Map<string, CapacityPool>(), keys = new Map<string, KeyCapacity>()
  if (!bindings.length || (bindings.length < 2 && !seats.size)) return pools
  for (const b of bindings) {
    const l = lines.get(b.id), key = bindingId(b.route, b.ref)
    if (!key || !l?.ep.enabled || l.ep.route !== b.route) continue
    const group = l.ep.group, left = pools.get(group), right = byRef.get(key)
    const pool = left ?? right ?? newPool(group)
    if (left && right && left !== right) {
      for (const g of right.groups) { pool.groups.add(g); pools.set(g, pool) }
      for (const [k, v] of byRef) if (v === right) byRef.set(k, pool)
      for (const [id, cap] of right.keys) pool.keys.set(id, cap)
    }
    pool.groups.add(group)
    pools.set(group, pool)
    byRef.set(key, pool)
    const cap: KeyCapacity = keys.get(key) ?? { id: '\0key:' + b.id, limit: Infinity, admitted: 0, away: 0, members: 0 }
    cap.members++
    cap.admitted += l.slots.admitted
    keys.set(key, cap)
    pool.keys.set(b.id, cap)
  }
  for (const l of lines.values()) {
    const pool = pools.get(l.ep.group)
    if (pool) { pool.busy += l.slots.busy; pool.admitted += l.slots.admitted }
  }
  for (const seat of seats) {
    if (!seat.binding) continue
    const pool = byRef.get(seat.binding), key = keys.get(seat.binding)
    if (!pool || !key) continue
    const current = lines.get(seat.endpointId), same = current?.slots === seat.slots
    if (!same || pool.keys.get(seat.endpointId) !== key) {
      key.away++
      if (seat.admitted) key.admitted++
    }
    if (same && pool.groups.has(current.ep.group)) continue
    pool.away++
    pool.busy++
    if (seat.admitted) pool.admitted++
  }
  for (const pool of new Set(pools.values())) {
    const unique = new Set(pool.keys.values())
    const shared = unique.size < pool.keys.size
    if (!shared && !pool.away && ![...unique].some(k => k.away)) {
      pools.delete(pool.id)
      continue
    }
    // Avoid recomputing per-line limits on the common path with independent references.
    for (const [id, key] of pool.keys) {
      const line = lines.get(id)!, limit = limits.line(line)
      key.limit = Math.min(key.limit, limit)
      // Explicit settings take priority. If they disagree, keep the smaller hard limit.
      if (line.fixed !== undefined) key.fixed = Math.min(key.fixed ?? Infinity, limit)
    }
    let total = 0
    for (const key of unique) {
      if (key.fixed !== undefined) { key.limit = key.fixed; pool.fixed = true }
      total += key.limit
    }
    const groups = [...pool.groups].sort()
    pool.tag = '\0pool:' + JSON.stringify(groups)
    pool.ceiling = Math.min(total, Math.max(...groups.map(limits.group)))
    pool.limit = Math.min(pool.ceiling, pool.fixed ? Infinity : limits.learned.get(pool.tag) ?? Infinity)
  }
  return pools
}

/** Selection facts use only row and group IDs. Reference names stay inside the host. */
export function sharedFacts(pool: CapacityPool, endpoint: string) {
  const key = pool.keys.get(endpoint)
  return {
    capacityGroup: pool.tag, capacityPeers: [...pool.groups], capacityLimit: pool.limit, capacityAway: pool.away,
    ...key && (key.members > 1 || key.away) ? { keyPool: { id: key.id, limit: key.limit, away: key.away } } : {},
  }
}
