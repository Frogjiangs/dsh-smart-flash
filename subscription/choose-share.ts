/** Pure data types, group capacity stats, and share-policy ordering extracted from `choose.ts` (0 behavior change). */
import type { AddressIssue } from './address-issues.ts'
import { effectiveAllowanceOf } from './allowance.ts'
import type { LiveAcquireHandover, LiveMeter, LiveRouteReason, LiveView, QuotaKind, ShareMode } from './contracts.ts'
import type { Pause, Rest } from './failures.ts'

// ------------------------------------------------------------------ 吃进来的

/** 一条线此刻的事实。开着没开着的都在，照管理页里的顺序。 */
export interface LineNow {
  readonly id: string; readonly route: string
  /** 哪个账号（一个账号可以有几把 Key），它在管理页里排第几。 */
  readonly group: string; readonly groupAt: number
  /** 按量计费（DeepSeek 官方余额或未知自定义 payg 商）。其余均为订阅。 */
  readonly paid: boolean
  /** 开着（按量/官方还要已明确同意且未欠费）。 */
  readonly on: boolean
  /** DSH 里它接的是哪个服务商的哪个模型；没接好就没有。 */
  readonly at?: { readonly provider: string; readonly model: string }
  readonly busy: number; readonly limit: number
  /** 所属账号组（同 group 所有 Key）共享的总并发硬上限；未填时仅受单线 limit 约束。 */
  readonly groupLimit?: number
  /** A shared concurrency budget does not change account order or routing weights. */
  readonly capacityGroup?: string; readonly capacityPeers?: readonly string[]
  readonly capacityLimit?: number; readonly capacityAway?: number
  readonly keyPool?: { readonly id: string; readonly limit: number; readonly away: number }
  /** 同路由多账号间上游是否 100% 共享 KV 缓存（共享池 0s 自由分流，隔离商短等 <=15s + 前台软预留）。 */
  readonly sharedAccountCache?: boolean
  /** 只有人能修的毛病：Key 失效、没权限、模型名不对。 */
  readonly paused?: Pause
  readonly restUntil: number; readonly restKind?: Rest; readonly guess?: boolean; readonly strikes: number
  /** 自己没出错，只因为同一把密钥在另一行被限流才歇着。 */
  readonly keyRest?: true
  readonly retrySource?: 'provider' | 'router'
  readonly silent?: boolean
  readonly spent?: { readonly back?: number; readonly look: number; readonly billing?: true; readonly unread?: true }
  readonly reading: boolean; readonly recheck?: 'due' | 'reading'
  readonly lifted?: number
  readonly score?: number; readonly ttft?: number; readonly speedAt?: number
  readonly meter?: LiveMeter; readonly resetDay?: number; readonly quota?: QuotaKind
  readonly sees: boolean; readonly window: number; readonly lastWindow?: number
  /** Compatibility check shared by every automatic choice in this pass. */
  readonly paymentHold?: AddressIssue | 'retired'
}

export interface Account { readonly id: string; readonly provider: string; readonly model: string; readonly selectedModel?: string }

/** 这条消息要什么。 */
export interface Want {
  model?: string
  /** 谁在问，小的先挑：0 主对话与压缩；1 自动续步；2 子任务与 T3；3 起标题等可丢弃辅助。 */
  rank: number
  /** 有人等着它答完：他自己发的话、T3 派来的任务。先挑答得快的（quickOf）。 */
  quick?: boolean
  aux: boolean
  primary: boolean; compare: boolean
  pay: 'auto' | 'never'
  image: boolean; minContext?: number; inputTokens?: number
  roomyContext?: LiveAcquireHandover['roomyContext']
  reads: boolean
  writer?: string
  exclude: ReadonlySet<string>; avoid: ReadonlySet<string>
  refusedSubscriptions?: readonly { readonly endpointId: string; readonly route: string; readonly provider?: string; readonly lifts?: number }[]
  rest?: { readonly endpoints: ReadonlySet<string>; readonly until: number }
}

export interface Who extends Readonly<Want> {
  readonly pick: string
  readonly account?: Account
  readonly declinedRoute?: string
  readonly overflow?: Account & { window: number; reported?: number }
  readonly sent?: number; readonly receipts?: LiveView['receipts']
  /** 可以拿走最后一个空位：他的对话此刻已经占着座位，用不着再给他留。只有外部工具的请求会带。 */
  readonly last?: boolean
}

export interface Limits {
  readonly seat: number
  readonly quota: number
  readonly undated: boolean
}

export interface Ask extends Who {
  readonly since: number; readonly asked: number
  /** 已经为同一把密钥的限流等过一阵。 */
  readonly keyWait?: boolean
  /** One short Retry-After deadline for the whole step, even across seat changes. */
  readonly rateBy?: number
  readonly limit: Limits
}

export interface Rule {
  readonly mode: ShareMode
  readonly weights: Readonly<Record<string, number>>; readonly order: readonly string[]; readonly counts: Readonly<Record<string, number>>
  readonly balanceTurn?: Readonly<Record<string, number>>
  readonly cap?: number
  readonly attendedMs: number
  /** 近 5 分钟活跃前台主会话用过的热端点集合（用于隔离商软预留 1 槽给前台）。 */
  readonly activeUserHomes?: ReadonlySet<string>
}

// ------------------------------------------------------------------ 吐出去的

export interface Place {
  readonly line: LineNow
  readonly seat: 'free' | 'kept' | 'checking' | 'none'
  readonly out?: Rest
  readonly back: number; readonly look: number
}

export type Ranked = { readonly line: LineNow; readonly quick: boolean; readonly share: number; readonly keys: readonly number[] }

export type Decision = {
  readonly places: readonly Place[]; readonly home?: Place
} & ({
  readonly kind: 'take'; readonly line: LineNow; readonly why?: LiveRouteReason; readonly ranked: readonly Ranked[]
} | {
  readonly kind: 'wait' | 'end'
  readonly on: 'seat' | 'rest' | 'quota'
  readonly first?: { readonly place: Place; readonly until: number }
  readonly keyWait?: 'shared' | 'brief'
  readonly wakeAt: number
})

export type None = { readonly why: 'unset' | 'signin' | 'off' | 'unfit' } | { readonly why: 'paused'; readonly lines: readonly LineNow[] }

export interface Preview {
  readonly line: LineNow
  /** 中文在 panel-view.ts 的 NEXT_WORDS。 */
  readonly why: 'paid' | 'busy' | 'first' | 'before-full' | 'before-out' | 'all-zero' | 'zero' | 'due-full' | 'due'
    | 'quick' | 'quick-full' | 'most-full' | 'other-full' | 'open' | 'turn' | 'sooner' | 'most'
  readonly pct?: number; readonly nth?: number
}

// ------------------------------------------------------------------ 账号组级容量统计

export type GroupStats = { readonly busy: Map<string, number>; readonly cap: Map<string, number> }

export const capacityGroup = (l: LineNow): string => l.capacityGroup ?? l.group

export function groupStats(lines: readonly LineNow[]): GroupStats {
  const busy = new Map<string, number>(), cap = new Map<string, number>()
  const add = (id: string, n: number, limit?: number, away = 0) => {
    busy.set(id, (busy.get(id) ?? away) + n)
    if (limit !== undefined) cap.set(id, Math.min(cap.get(id) ?? Infinity, limit))
  }
  for (const l of lines) {
    add(l.group, l.busy, l.groupLimit)
    if (l.capacityGroup) add(l.capacityGroup, l.busy, l.capacityLimit, l.capacityAway)
    if (l.keyPool) add(l.keyPool.id, l.busy, l.keyPool.limit, l.keyPool.away)
  }
  return { busy, cap }
}

const available = (stats: GroupStats, id: string, free = true) =>
  Math.max(0, (stats.cap.get(id) ?? Infinity) - (free ? stats.busy.get(id) ?? 0 : 0))

export const freeInLine = (l: LineNow, stats: GroupStats): number => Math.max(0, Math.min(
  l.limit - l.busy, available(stats, l.group),
  l.capacityGroup ? available(stats, l.capacityGroup) : Infinity,
  l.keyPool ? available(stats, l.keyPool.id) : Infinity,
))

/** Bound each group before adding its seats to the shared account, and each duplicated key before
 * counting the account. A second alias must not turn the last foreground seat into a spare. */
function seatsOf(subset: readonly LineNow[], stats: GroupStats, free: boolean): number {
  const groups = new Map<string, number>(), owners = new Map<string, string>()
  const byGroup = new Map<string, number>(), byKey = new Map<string, number>(), keys = new Map<string, number>()
  for (const l of subset) {
    const count = free ? freeInLine(l, stats) : l.limit
    groups.set(l.group, (groups.get(l.group) ?? 0) + count)
    if (l.capacityGroup) {
      const id = l.capacityGroup, key = l.keyPool?.id
      owners.set(l.group, id)
      const at = key ? keys.get(key) ?? 0 : 0
      const add = key ? Math.min(count, Math.max(0, available(stats, key, free) - at)) : count
      if (key) keys.set(key, at + add)
      byKey.set(id, (byKey.get(id) ?? 0) + add)
    }
  }
  let total = 0
  for (const [g, sum] of groups) {
    const owner = owners.get(g), n = Math.min(sum, available(stats, g, free))
    if (owner) byGroup.set(owner, (byGroup.get(owner) ?? 0) + n)
    else total += n
  }
  for (const [g, sum] of byGroup) total += Math.min(sum, byKey.get(g)!, available(stats, g, free))
  return total
}

export const freeSeats = (lines: readonly LineNow[], stats: GroupStats): number => seatsOf(lines, stats, true)
export const totalSeats = (lines: readonly LineNow[], stats: GroupStats): number => seatsOf(lines, stats, false)

// ------------------------------------------------------------------ 平时怎么分

export const DEFAULT_WEIGHT = 50
export const stepWeight = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(100, v)) / 10) * 10 : undefined
const NEAR_TOP = 0.9

export type ShareAccount = {
  group: string; remainPct?: number; dailyRate?: number; steps: number; weight: number; order: number
  busy?: number; limit?: number; turn?: number; shortLow?: boolean; shortPct?: number
}

function loadCmp(a: ShareAccount, b: ShareAccount): number {
  const ab = a.busy ?? 0, bb = b.busy ?? 0
  if (ab === 0 && bb > 0) return -1
  if (bb === 0 && ab > 0) return 1
  if (ab > 0 && bb > 0) {
    const al = Math.max(1, a.limit ?? 1), bl = Math.max(1, b.limit ?? 1)
    const ratio = ab * bl - bb * al
    if (ratio !== 0) return ratio
    return ab - bb
  }
  return 0
}

export function share(mode: ShareMode, accounts: readonly ShareAccount[]): ShareAccount[] {
  const anyRatio = mode === 'ratio' && accounts.some(a => a.weight > 0)
  const healthy = accounts.filter(a => !a.shortLow)
  const pool = healthy.some(a => a.dailyRate !== undefined) ? healthy : accounts
  const top = Math.max(0, ...pool.map(a => a.dailyRate ?? 0))
  const far = (a: ShareAccount): number => top > 0 && (a.dailyRate ?? -1) >= top * NEAR_TOP ? 0 : 1
  const topShort = Math.max(0, ...pool.filter(a => a.dailyRate === undefined).map(a => a.shortPct ?? 0))
  const farShort = (a: ShareAccount): number => topShort > 0 && (a.shortPct ?? -1) >= topShort * NEAR_TOP ? 0 : 1
  const tie = (a: ShareAccount, b: ShareAccount): number =>
    loadCmp(a, b) || (a.turn ?? 0) - (b.turn ?? 0) || a.steps - b.steps
  return [...accounts].sort((a, b) => {
    if (mode === 'order') return a.order - b.order
    if (mode === 'ratio') {
      if (!anyRatio) return a.steps - b.steps || a.order - b.order
      const az = a.weight > 0 ? 0 : 1, bz = b.weight > 0 ? 0 : 1
      if (az !== bz) return az - bz
      if (az === 0) {
        const diff = a.steps * b.weight - b.steps * a.weight
        if (diff !== 0) return diff
      }
      return a.steps - b.steps || a.order - b.order
    }
    const low = +(a.shortLow === true) - +(b.shortLow === true)
    if (low) return low
    const band = far(a) - far(b)
    if (band) return band
    if (!far(a)) {
      const t = tie(a, b)
      if (t) return t
    }
    const ar = a.dailyRate === undefined ? -1 : Math.round(a.dailyRate * 10_000)
    const br = b.dailyRate === undefined ? -1 : Math.round(b.dailyRate * 10_000)
    if (ar !== br) return br - ar
    if (a.dailyRate === undefined && b.dailyRate === undefined) {
      const sBand = farShort(a) - farShort(b)
      if (sBand) return sBand
      if (!farShort(a) || (a.shortPct === undefined && b.shortPct === undefined)) {
        const t = tie(a, b)
        if (t) return t
      }
      if ((a.shortPct ?? -1) !== (b.shortPct ?? -1)) return (b.shortPct ?? -1) - (a.shortPct ?? -1)
    }
    return tie(a, b) || a.order - b.order
  })
}

export function accountsOf(lines: readonly LineNow[], rule: Rule, now: number, idle = false, _rank = 0, stats = groupStats(lines)): ShareAccount[] {
  const groups = new Map<string, LineNow[]>()
  for (const l of lines) if (!l.paid) groups.set(l.group, [...groups.get(l.group) ?? [], l])
  return [...groups].map(([group, own]) => {
    const meter = own.flatMap(l => l.meter ?? []).sort((a, b) => b.checkedAt - a.checkedAt)[0], at = rule.order.indexOf(group)
    const allowance = effectiveAllowanceOf(meter, now, own[0]!.resetDay)
    const spreadLoad = !idle
    const id = capacityGroup(own[0]!)
    const busy = spreadLoad ? (stats.busy.get(id) ?? own.reduce((n, l) => n + l.busy, 0)) : 0
    const rawLim = own.reduce((n, l) => n + l.limit, 0), gCap = stats.cap.get(id)
    const limit = Math.max(1, gCap === undefined ? rawLim : Math.min(rawLim, gCap))
    // Only balance by allowance treats aliases as one turn. Ordered and weighted policies remain per profile.
    const peers = rule.mode === 'balance' ? own[0]!.capacityPeers : undefined
    const turn = rule.balanceTurn ? Math.max(...(peers ?? [group]).map(id => rule.balanceTurn![id] ?? 0)) : undefined
    const steps = (peers ?? [group]).reduce((n, id) => n + (rule.counts[id] ?? 0), 0)
    return {
      group, ...allowance,
      steps, weight: rule.weights[group] ?? DEFAULT_WEIGHT,
      busy, limit, ...turn !== undefined ? { turn } : {},
      order: at < 0 ? 1_000 + own[0]!.groupAt : at,
    }
  })
}
