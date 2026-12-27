/** 一条消息给哪个账号，还要等多久，还是当场说不行：只在这个文件里定。
 *
 * 吃四样：这条消息是谁的（Ask）、每条线此刻的事实（LineNow）、他的设置（Rule）、现在几点。吐一个结论和理由代号（Decision）。
 * 纯函数：不看钟、不读设置、不碰网络，零厂商硬编码。
 *
 * choose() 从上往下问，前一问有了结论就不问下一问：
 *   一、哪些账号能接？（able）        开着、接好了、没停住；手选优先；长上下文只按健康可用订阅筛选，绝不因死线挤入付费
 *   二、此刻有没有空位？（placesOf）  账号级硬上限 + 全局总上限；末席与隔离商活跃前台 home 软预留均闭合于订阅集内
 *   三、它自己的账号呢？（homeOf）    有空位就用；明显慢的，他发新消息时换去快的；2×峰时<=150k可切1×免费订阅；共享池满载0s分流同路由兄弟；隔离商短等<=15s
 *   四、几个都空着，谁先？（rank）    订阅在前，按量/官方最后；长 aux 粘主会话热端点；有人在等的新对话先用快的
 *   五、一个都没有，等多久？          等到期限；没有一个会在期限内回来就当场说 */
import { effectiveAllowanceOf } from './allowance.ts'
import type { LiveMeter, LiveRouteReason, LiveView, QuotaKind, ShareMode } from './contracts.ts'
import { doubleNow } from './double-hours.ts'
import type { Pause, Rest } from './failures.ts'
import { hasSharedAccountCache } from './profiles/builtin.ts'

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
  /** 同路由多账号间上游是否 100% 共享 KV 缓存（共享池 0s 自由分流，隔离商短等 <=15s + 前台软预留）。 */
  readonly sharedAccountCache?: boolean
  /** 只有人能修的毛病：Key 失效、没权限、模型名不对。 */
  readonly paused?: Pause
  readonly restUntil: number; readonly restKind?: Rest; readonly guess?: boolean; readonly strikes: number
  readonly silent?: boolean
  readonly spent?: { readonly back?: number; readonly look: number }
  readonly reading: boolean; readonly recheck?: 'due' | 'reading'
  readonly lifted?: number
  readonly score?: number; readonly ttft?: number; readonly speedAt?: number
  readonly meter?: LiveMeter; readonly resetDay?: number; readonly quota?: QuotaKind
  readonly sees: boolean; readonly window: number
}

export interface Account { readonly id: string; readonly provider: string; readonly model: string }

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
  image: boolean; minContext?: number
  reads: boolean
  writer?: string
  exclude: ReadonlySet<string>; avoid: ReadonlySet<string>
  refusedSubscriptions?: readonly { readonly endpointId: string; readonly route: string; readonly provider?: string; readonly lifts?: number }[]
  rest?: { readonly endpoints: ReadonlySet<string>; readonly until: number }
}

export interface Who extends Readonly<Want> {
  readonly pick: string
  readonly account?: Account
  readonly sent?: number; readonly receipts?: LiveView['receipts']
}

export interface Limits {
  readonly seat: number
  readonly quota: number
  readonly undated: boolean
}

export interface Ask extends Who {
  readonly since: number; readonly asked: number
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

export type Decision = {
  readonly places: readonly Place[]; readonly home?: Place
} & ({
  readonly kind: 'take'; readonly line: LineNow; readonly why?: LiveRouteReason; readonly ranked: readonly Ranked[]
} | {
  readonly kind: 'wait' | 'end'
  readonly on: 'seat' | 'rest' | 'quota'
  readonly first?: { readonly place: Place; readonly until: number }
  readonly wakeAt: number
})

export type None = { readonly why: 'unset' | 'signin' | 'off' | 'unfit' } | { readonly why: 'paused'; readonly lines: readonly LineNow[] }

/** 隔离商同路由存在空闲兄弟账号时的有界粘性短等上限（保本地 KV 且拒 120s 死等）。 */
const ISOLATED_SIBLING_WAIT_MS = 15_000
/** 2× 峰时破粘性切 1× 时的护热阈值：超过 150k 上下文不再冷迁移。 */
const PEAK_BREAK_MAX_CONTEXT = 150_000
/** 周期长 aux（如大上下文摘要）保持主会话热端点粘性的上下文阈值。 */
const LONG_AUX_CONTEXT = 32_000

const dearOf = (l: LineNow, now: number, model?: string): boolean =>
  doubleNow(l.route, now, model) || (l.quota !== undefined && doubleNow(l.quota, now, model))

const isShared = (l: LineNow): boolean => l.sharedAccountCache ?? hasSharedAccountCache(l.route)

// ------------------------------------------------------------------ 账号组级容量统计

type GroupStats = { readonly busy: Map<string, number>; readonly cap: Map<string, number> }

function groupStats(lines: readonly LineNow[]): GroupStats {
  const busy = new Map<string, number>(), cap = new Map<string, number>()
  for (const l of lines) {
    busy.set(l.group, (busy.get(l.group) ?? 0) + l.busy)
    if (l.groupLimit !== undefined) {
      const prev = cap.get(l.group)
      cap.set(l.group, prev === undefined ? l.groupLimit : Math.min(prev, l.groupLimit))
    }
  }
  return { busy, cap }
}

const freeInLine = (l: LineNow, stats: GroupStats): number => {
  const epFree = Math.max(0, l.limit - l.busy)
  const gCap = stats.cap.get(l.group)
  return gCap === undefined ? epFree : Math.min(epFree, Math.max(0, gCap - (stats.busy.get(l.group) ?? 0)))
}

function freeSeats(subset: readonly LineNow[], stats: GroupStats): number {
  const epFree = new Map<string, number>()
  for (const l of subset) epFree.set(l.group, (epFree.get(l.group) ?? 0) + Math.max(0, l.limit - l.busy))
  let total = 0
  for (const [g, n] of epFree) {
    const gCap = stats.cap.get(g)
    total += gCap === undefined ? n : Math.min(n, Math.max(0, gCap - (stats.busy.get(g) ?? 0)))
  }
  return total
}

function totalSeats(subset: readonly LineNow[], stats: GroupStats): number {
  const epTot = new Map<string, number>()
  for (const l of subset) epTot.set(l.group, (epTot.get(l.group) ?? 0) + l.limit)
  let total = 0
  for (const [g, n] of epTot) {
    const gCap = stats.cap.get(g)
    total += gCap === undefined ? n : Math.min(n, gCap)
  }
  return total
}

// ------------------------------------------------------------------ 从头问一遍

/** `idle`：假装都空着（面板的“空出后优先走它”）。 */
export function choose(ask: Ask, lines: readonly LineNow[], rule: Rule, now: number, idle = false): Decision {
  const auto = ask.pick === 'auto', { limit } = ask
  const stats = groupStats(lines)
  const all = placesOf(ask, lines, rule, now, idle)

  // 自己的账号：上次答上这个对话的订阅。这一步刚在它那家失败过、它看不了这条的图：当作没有，不等。
  const own = ask.aux ? undefined : homeOf(ask.account, lines)
  const home = own && !ask.avoid.has(own.id) && !ask.avoid.has(own.route) && (!ask.image || own.sees) ? all.find(p => p.line === own) : undefined
  const well = home !== undefined && home.out === undefined
  const places = home?.seat === 'free' ? all : keepGood(ask, all, lines, now, stats)
  const free = places.filter(p => p.seat === 'free')
  const sameRouteFree = well ? free.filter(p => p.line !== home.line && !p.line.paid && p.line.route === home.line.route) : []
  const homeShared = well && isShared(home.line)
  // 共享缓存池（如 Go）原号满载且同路由有空闲健康兄弟：0ms 立刻分流零队头阻塞（INV-02c）。
  const sharedPool = homeShared && home.seat !== 'free' && sameRouteFree.length > 0
  // 3 行 2× 峰时破粘性切 1×：仅切非付费 1× 订阅（!dst.paid）；若已知上下文须 <=150k，未知时仅限首轮（绝不盲迁 >150k 热会话）。
  const peakBreakSafe = ask.minContext !== undefined
    ? ask.minContext <= PEAK_BREAK_MAX_CONTEXT
    : ask.sent !== undefined && ask.sent <= 1
  const quicker = well ? quickerThan(home.line, ask, free, lines, rule, now, idle, stats) : []
  const peakBreak = auto && well && rule.mode === 'balance' && dearOf(home.line, now, ask.model)
    && peakBreakSafe
    ? free.filter(p => !p.line.paid && !dearOf(p.line, now, ask.model) && !ask.avoid.has(p.line.id) && !ask.avoid.has(p.line.route)
      && (!ask.image || p.line.sees) && (ask.rank < 2 || freeInLine(p.line, stats) >= 2)) : []
  // 隔离商同路由有空闲兄弟时粘性短等收紧为 15s（先溢同路由兄弟，避免跨商自毁缓存；全满或超 attendedMs 才跨商，INV-02d/e）。
  const baseSince = places.some(p => p.line.paid) ? ask.asked : ask.since
  const fullWaitBy = Math.min(limit.seat, baseSince + rule.attendedMs)
  const siblingBy = sameRouteFree.length > 0 && !homeShared ? Math.min(fullWaitBy, baseSince + ISOLATED_SIBLING_WAIT_MS) : fullWaitBy
  const siblingSpill = well && !homeShared && home.seat !== 'free' && sameRouteFree.length > 0 && now >= siblingBy && now < fullWaitBy
  const homeBy = siblingBy
  const waits = well && !sharedPool && !siblingSpill && !peakBreak.length && now < homeBy

  const [from, moved]: readonly [readonly Place[], LiveRouteReason | undefined] = quicker.length ? [quicker, 'quicker']
    : peakBreak.length ? [peakBreak, undefined]
    : sharedPool ? [sameRouteFree, undefined]
    : siblingSpill ? [sameRouteFree, 'wait-expired']
    : well && home.seat === 'free' ? [[home], undefined]
    : waits ? [[], undefined]
    : [free, well ? 'wait-expired' : undefined]
  if (from.length) {
    if (auto && ask.rest && now < ask.rest.until && from.every(p => p.line.paid)) return choose({ ...ask, rest: undefined }, lines, rule, now, idle)
    const ranked = rank(ask, from.map(p => p.line), lines, rule, now, idle, stats), { line } = ranked[0]!
    return { kind: 'take', line, why: whyOf(ask, line, moved, places, lines, now), ranked, places, home }
  }

  const spent = places.length > 0 && places.every(p => p.out === 'quota')
  const endAt = spent && places.some(p => p.back <= limit.quota) ? limit.quota : limit.seat
  const next = (p: Place) => p.out === 'quota' && limit.quota > 0 && (p.look <= now || (p.back === Infinity && limit.undated)) ? p.look
    : p.out === 'billing' && !limit.undated ? Infinity : p.back
  return {
    kind: now >= endAt || places.every(p => next(p) > endAt) ? 'end' : 'wait',
    on: spent ? 'quota' : places.length && places.every(p => p.out) ? 'rest' : 'seat',
    ...waits ? { first: { place: home, until: homeBy } } : {},
    wakeAt: Math.min(endAt, home && homeBy > now ? homeBy : Infinity),
    places, home,
  }
}

// ------------------------------------------------------------------ 一、哪些账号能接，不管满不满

const usable = (l: LineNow): boolean => l.on && l.at !== undefined
/** 接得了新活，有没有空位另说。 */
export const works = (l: Pick<LineNow, 'paused' | 'restUntil' | 'spent'>, now: number): boolean =>
  l.paused === undefined && l.restUntil <= now && l.spent === undefined

export function able(ask: Who, lines: readonly LineNow[], now?: number): LineNow[] {
  const all = lines.filter(l => usable(l) && l.paused === undefined && !refused(ask, l) && !(ask.pay === 'never' && l.paid))
  const picked = all.filter(l => l.route === ask.pick)
  const base = ask.pick === 'auto' ? all : picked.length ? picked : all.filter(l => !l.paid)
  // INV-04.2b: 仅按当前健康可用（非 spent/paused/rest）的订阅判断是否筛掉小窗订阅，绝不因已耗尽订阅挤入付费。
  const { minContext: long } = ask, fits = long === undefined ? [] : base.filter(l => l.window >= long)
  const healthySub = (l: LineNow) => !l.paid && (now === undefined ? l.spent === undefined && l.paused === undefined : works(l, now))
  return fits.some(healthySub) ? fits : base
}

export function tryStopped(ask: Ask, lines: readonly LineNow[], rule: Rule, now: number): Decision & { kind: 'take' } | undefined {
  if (ask.rank > 0 || !ask.primary || ask.avoid.size || able(ask, lines, now).some(l => !l.paid || l.route === ask.pick)) return undefined
  const d = choose({ ...ask, pay: 'never' }, lines.map(l => ({ ...l, paused: undefined })), rule, now)
  return d.kind === 'take' ? d : undefined
}

export function refused(ask: Who, l: LineNow): boolean {
  if (ask.exclude.has(l.route)) return true
  const byId = ask.exclude.has(l.id)
  if (!ask.refusedSubscriptions?.length || l.paid) return byId
  let rebound = false
  for (const old of ask.refusedSubscriptions) {
    if (old.route !== l.route || !old.provider || !ask.exclude.has(old.endpointId)) continue
    if (old.provider === l.at?.provider && (old.lifts ?? Infinity) >= (l.lifted ?? 0)) return true
    if (old.endpointId === l.id) rebound = true
  }
  return byId && !rebound
}

export function noneOf(ask: Who, lines: readonly LineNow[]): None {
  const may = lines.filter(l => l.on && !(l.paid && (ask.pay === 'never' || ask.avoid.has(l.id)))), on = may.filter(usable)
  const paused = (on.length ? on : may).filter(l => l.paused !== undefined && !ask.exclude.has(l.route))
  if (paused.length) return { why: 'paused', lines: paused }
  if (on.length) return { why: 'unfit' }
  if (may.some(l => l.paid && (ask.pick === 'auto' || ask.pick === l.route))) return { why: 'signin' }
  return { why: lines.some(l => l.on && !l.at) ? 'unset' : 'off' }
}

// ------------------------------------------------------------------ 二、此刻有没有空位给它

const subscriptionsAtWork = (lines: readonly LineNow[], now: number): LineNow[] => lines.filter(l => usable(l) && !l.paid && works(l, now))

/** `gives`：它手上正要还回来的位子。 */
export function placesOf(ask: Who, lines: readonly LineNow[], rule: Rule, now: number, idle = false, gives = 0): Place[] {
  const stats = groupStats(lines)
  const mine = able(ask, lines, now), subs = subscriptionsAtWork(lines, now)
  const cap = rule.cap ?? Infinity, room = cap - lines.reduce((n, l) => n + l.busy, 0) + gives
  const may = ask.rank < 2 ? 'any' : lastSeat(freeSeats(subs, stats), Math.min(cap, totalSeats(subs, stats)), room)
  const checking = mine.some(l => (l.spent && (l.reading || l.spent.look <= now)) || l.recheck === 'reading')
  const raw = mine.map((line): Place => {
    const rest = ask.rest?.endpoints.has(line.id) ? Math.max(line.restUntil, ask.rest.until) : line.restUntil
    const out = line.spent ? 'quota' : rest > now && !(line.silent && line.recheck === 'reading') ? line.restKind ?? 'fault' : undefined
    const gBusy = stats.busy.get(line.group) ?? line.busy, gCap = stats.cap.get(line.group) ?? Infinity
    // INV-08d: 隔离商且 limit>=2 的活跃前台 home 对 bg/t3（rank>=2）软预留 1 槽，绝不锁共享缓存池。
    const softReserved = ask.rank >= 2 && !line.paid && !isShared(line)
      && rule.activeUserHomes?.has(line.id) === true && line.limit >= 2
      && (line.busy >= line.limit - 1 || (gCap < Infinity && gCap >= 2 && gBusy >= gCap - 1))
    const seat = out ? 'none'
      : line.recheck === 'reading' ? 'checking'
      : !idle && (room <= 0 || line.busy >= line.limit || gBusy >= gCap) ? 'none'
      : may === 'none' || (may === 'paid' && !line.paid) || (!idle && softReserved) ? 'kept'
      : line.paid && checking ? 'checking' : 'free'
    const undated = !line.spent && out === 'quota' && line.guess === true && line.strikes > 6
    return { line, seat, ...out ? { out } : {}, back: undated ? Infinity : backOf(line, now, rest) ?? Infinity,
      look: undated ? rest : line.reading ? 0 : line.spent?.look ?? rest }
  })
  // INV-04.2a 闭合不变量：存在被留位（kept）的健康订阅且无空闲订阅时，绝不放行付费线绕过订阅留位。
  if (!idle && ask.pick === 'auto' && raw.some(p => !p.line.paid && p.seat === 'kept') && !raw.some(p => !p.line.paid && p.seat === 'free')) {
    return raw.map(p => p.line.paid && p.seat === 'free' ? { ...p, seat: 'kept' } : p)
  }
  return raw
}

export const subscriptionFree = (ask: Who, lines: readonly LineNow[], rule: Rule, now: number): boolean =>
  placesOf({ ...ask, rest: undefined }, lines, rule, now, false, 1).some(p => p.seat === 'free' && !p.line.paid)

/** INV-04.2a：有健康空闲订阅（free >= 1）时，末席留位必须闭合在订阅集内（'any' 或 'none'），绝不返回 'paid' 把后台挤入付费。 */
export const lastSeat = (free: number, total: number, room: number): 'any' | 'paid' | 'none' =>
  free === 0 ? (room >= 2 || total <= 1 ? 'paid' : 'none')
    : Math.min(free, room) >= 2 || total <= 1 ? 'any' : 'none'

/** 好账号只剩一个空位、别的空位都在刚出过错或还没答成过的账号上：后台去后面那些，好的留给他。
 * 900 天模拟：没有它，他的对话多等 3%，后台多换 6% 的账号（每换一次要重建缓存）。 */
function keepGood(ask: Who, places: Place[], lines: readonly LineNow[], now: number, stats = groupStats(lines)): Place[] {
  if (ask.rank < 2) return places
  const weak = (l: LineNow) => l.strikes > 0 || ((l.score ?? l.ttft) === undefined && l.busy > 0), open = (p: Place) => p.seat === 'free' && !p.line.paid
  if (freeSeats(subscriptionsAtWork(lines, now).filter(l => !weak(l)), stats) !== 1 || !places.some(p => open(p) && weak(p.line))) return places
  return places.map(p => open(p) && !weak(p.line) ? { ...p, seat: 'kept' } : p)
}

export function backOf(l: Pick<LineNow, 'spent' | 'restKind' | 'guess' | 'meter' | 'restUntil'>, now: number, rest = l.restUntil): number | undefined {
  if (l.spent) return l.spent.back === undefined ? undefined : Math.max(l.spent.back, rest)
  return l.restKind === 'quota' && l.guess && l.meter?.readFailed && rest > now ? undefined : rest
}

// ------------------------------------------------------------------ 三、它自己的账号

export const homeOf = (was: Account | undefined, lines: readonly LineNow[]): LineNow | undefined =>
  was && lines.find(l => l.id === was.id && !l.paid && l.on && l.at?.provider === was.provider && l.at.model === was.model)

// ------------------------------------------------------------------ 四、几个都空着，谁先

export type Ranked = { readonly line: LineNow; readonly quick: boolean; readonly share: number; readonly keys: readonly number[] }

/** 慢一半以上才算真的慢；每日余量不到最宽裕那个的一半，就不再多用它；几天内量到的快慢都算数。 */
const PACE_SLOW = 1.5, PACE_ROOM = 0.5
export const PACE_KEEP_MS = 7 * 86_400_000

type Quick = { readonly groups: ReadonlySet<string>; readonly pace: ReadonlyMap<string, number>; readonly slow: (l: LineNow) => boolean }
/** 有人等着的，先用快的那几个账号，只在「按本月余额平分」时。刚出过错的、此刻扣双倍的、短窗口快见底的、本月明显不宽裕的不算；任务还要给他自己的对话留一个位子。
 * 快的多用一些，每日余量就往下掉，掉到一半便和大家照旧平分；后台的活一直平分，慢的那家不会没活干。
 * 一家的快慢取它几个账号居中的那个：一个账号刚好碰上几段长前文，不说明这家慢。没量过的也算快，去过才量得到。没有哪家真的慢，就不分快慢。 */
function quickOf(ask: Who, from: readonly LineNow[], lines: readonly LineNow[], accounts: readonly ShareAccount[], rule: Rule, now: number, stats: GroupStats): Quick | undefined {
  if (!ask.quick || rule.mode !== 'balance') return undefined
  const pace = new Map<string, number>()
  for (const route of new Set(from.map(l => l.route))) {
    const all = lines.flatMap(l => l.route === route && !l.paid && usable(l) && l.score !== undefined && now - (l.speedAt ?? now) <= PACE_KEEP_MS ? [l.score] : []).sort((a, b) => a - b)
    if (all.length) pace.set(route, (all[(all.length - 1) >> 1]! + all[all.length >> 1]!) / 2)
  }
  const top = Math.max(0, ...accounts.map(a => a.shortLow ? 0 : a.dailyRate ?? 0))
  const roomy = new Set(accounts.flatMap(a => !a.shortLow && top > 0 && a.dailyRate !== undefined && a.dailyRate >= top * PACE_ROOM ? [a.group] : []))
  const may = from.filter(l => !l.paid && l.strikes === 0 && roomy.has(l.group) && !dearOf(l, now, ask.model) && (!ask.image || l.sees) && (ask.rank < 2 || freeInLine(l, stats) >= 2))
  const best = Math.min(...may.map(l => pace.get(l.route) ?? Infinity)), slow = (l: LineNow) => !l.paid && (pace.get(l.route) ?? 0) > best * PACE_SLOW
  return from.some(slow) ? { groups: new Set(may.flatMap(l => slow(l) ? [] : [l.group])), pace, slow } : undefined
}

/** 他发来一条新消息，这个对话却停在明显慢的那家，而快的正空着：换过去。前文要重读一遍，第一句多等几秒，后面每一步都快。
 * 只在新消息那一刻换：做到一半的步骤不换，一条消息最多换一次。 */
function quickerThan(home: LineNow, ask: Who, free: readonly Place[], lines: readonly LineNow[], rule: Rule, now: number, idle: boolean, stats: GroupStats): Place[] {
  if (ask.pick !== 'auto' || ask.rank > 0) return []
  const may = free.filter(p => p.line !== home && !ask.avoid.has(p.line.id) && !ask.avoid.has(p.line.route)), pool = [home, ...may.map(p => p.line)]
  const quick = quickOf(ask, pool, lines, accountsOf(pool, rule, now, idle, ask.rank, stats), rule, now, stats)
  // 没量过的不算：为它丢掉现成的缓存，可能白换。
  return quick?.slow(home) ? may.filter(p => quick.groups.has(p.line.group) && quick.pace.has(p.line.route)) : []
}

function rank(ask: Who, from: readonly LineNow[], lines: readonly LineNow[], rule: Rule, now: number, idle = false, stats = groupStats(lines)): Ranked[] {
  // INV-08c-2: 阻塞型 aux（compaction/auto-review）、携带读前文（reads）或大上下文长 aux（>=32k）保留主会话热端点粘性。
  const stickyAux = ask.rank < 3 || ask.reads || (ask.minContext ?? 0) >= LONG_AUX_CONTEXT
  const own = !ask.aux || stickyAux ? homeOf(ask.account, lines) : undefined
  const avoid = [...ask.avoid]
  const accounts = accountsOf(from, rule, now, idle, ask.rank, stats), quick = ask.account ? undefined : quickOf(ask, from, lines, accounts, rule, now, stats)?.groups
  // 还没有账号的，快的在前。快的之间、其余的之间，都照旧按余量轮着来。
  const turns = !quick ? share(rule.mode, accounts) : [true, false].flatMap(q => share(rule.mode, accounts.filter(a => quick.has(a.group) === q)))
  const turn = new Map(turns.map((a, i) => [a.group, i]))
  const dear = (l: LineNow) => dearOf(l, now, ask.model)
  const fresh = ask.rank >= 2 && !ask.account && rule.mode === 'balance' && from.some(dear) && from.some(l => !l.paid && !dear(l))
  return from.map((line): Ranked => {
    const failed = avoid.indexOf(line.id) + 1, nth = turn.get(line.group) ?? Infinity
    return { line, quick: quick?.has(line.group) === true, share: nth, keys: [
      +line.paid,
      +(failed > 0),
      +(ask.image && !line.sees),
      failed,
      +(line !== own),
      +ask.avoid.has(line.route),
      +(fresh && (dear(line) || freeInLine(line, stats) < 2)),
      nth,
    ] }
  }).sort((a, b) => {
    const at = a.keys.findIndex((k, i) => k !== b.keys[i])
    return at < 0 ? 0 : a.keys[at]! - b.keys[at]!
  })
}

function whyOf(ask: Who, line: LineNow, moved: LiveRouteReason | undefined, places: readonly Place[], lines: readonly LineNow[], now: number): LiveRouteReason | undefined {
  const to = line.at?.provider
  if (ask.aux || line.paid) return undefined
  const picked = line.route === ask.pick, byPick = (from: string | undefined) => picked && from !== ask.pick
  const last = ask.receipts?.findLast(r => !r.auxiliary)
  if (last && (last.state === 'refused' || last.state === 'unknown') && last.provider !== to && !byPick(last.route)
    && (ask.avoid.has(last.endpointId) || ask.exclude.has(last.endpointId))) return 'retry'
  if (!ask.account) return picked ? 'manual' : ask.pick === 'auto' && !ask.sent && ask.writer === undefined ? 'first' : undefined
  if (ask.account.provider === to) return picked ? 'manual' : 'retained'
  if (byPick(lines.find(l => l.id === ask.account!.id)?.route)) return 'manual'
  if (moved) return moved
  const own = homeOf(ask.account, lines)
  if (!own || !works(own, now) || !places.some(p => p.line === own) || (ask.image && !own.sees && line.sees)) return 'unavailable'
  return picked ? 'manual' : undefined
}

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
      const load = loadCmp(a, b)
      if (load) return load
      const at = a.turn ?? 0, bt = b.turn ?? 0
      if (at !== bt) return at - bt
      if (a.steps !== b.steps) return a.steps - b.steps
    }
    const ar = a.dailyRate === undefined ? -1 : Math.round(a.dailyRate * 10_000)
    const br = b.dailyRate === undefined ? -1 : Math.round(b.dailyRate * 10_000)
    if (ar !== br) return br - ar
    if (a.dailyRate === undefined && b.dailyRate === undefined) {
      if ((a.shortPct ?? -1) !== (b.shortPct ?? -1)) return (b.shortPct ?? -1) - (a.shortPct ?? -1)
      const load = loadCmp(a, b)
      if (load) return load
      const at = a.turn ?? 0, bt = b.turn ?? 0
      if (at !== bt) return at - bt
      if (a.steps !== b.steps) return a.steps - b.steps
      return a.order - b.order
    }
    const load = loadCmp(a, b)
    if (load) return load
    return a.order - b.order
  })
}

function accountsOf(lines: readonly LineNow[], rule: Rule, now: number, idle = false, _rank = 0, stats = groupStats(lines)): ShareAccount[] {
  const groups = new Map<string, LineNow[]>()
  for (const l of lines) if (!l.paid) groups.set(l.group, [...groups.get(l.group) ?? [], l])
  return [...groups].map(([group, own]) => {
    const meter = own.flatMap(l => l.meter ?? []).sort((a, b) => b.checkedAt - a.checkedAt)[0], at = rule.order.indexOf(group)
    const allowance = effectiveAllowanceOf(meter, now, own[0]!.resetDay)
    const spreadLoad = !idle
    const busy = spreadLoad ? (stats.busy.get(group) ?? own.reduce((n, l) => n + l.busy, 0)) : 0
    const rawLim = own.reduce((n, l) => n + l.limit, 0), gCap = stats.cap.get(group)
    const limit = Math.max(1, gCap === undefined ? rawLim : Math.min(rawLim, gCap))
    const turn = rule.balanceTurn ? (rule.balanceTurn[group] ?? 0) : undefined
    return {
      group, ...allowance,
      steps: rule.counts[group] ?? 0, weight: rule.weights[group] ?? DEFAULT_WEIGHT,
      busy, limit, ...turn !== undefined ? { turn } : {},
      order: at < 0 ? 1_000 + own[0]!.groupAt : at,
    }
  })
}

// ------------------------------------------------------------------ 面板写的“下一个新对话走某某”

export interface Preview {
  readonly line: LineNow
  /** 中文在 panel-view.ts 的 NEXT_WORDS。 */
  readonly why: 'paid' | 'busy' | 'first' | 'before-full' | 'before-out' | 'all-zero' | 'zero' | 'due-full' | 'due'
    | 'quick' | 'quick-full' | 'most-full' | 'other-full' | 'open' | 'turn' | 'sooner' | 'most'
  readonly pct?: number; readonly nth?: number
}
const NONE: ReadonlySet<string> = new Set()
/** 他此刻发一条新消息。 */
const said = (now: number, pays: boolean, model?: string): Ask => ({
  ...model === undefined ? {} : { model },
  rank: 0, quick: true, aux: false, primary: pays && model === undefined, compare: false, pay: pays && model === undefined ? 'auto' : 'never', image: false, reads: false, exclude: NONE, avoid: NONE,
  pick: 'auto', since: now, asked: now, limit: { seat: now, quota: 0, undated: false },
})
/** 这个对话此刻来一条新消息，会不会离开原账号去更快的；不会就没有。 */
export function leaves(account: Account | undefined, lines: readonly LineNow[], rule: Rule, now: number, pays: boolean, model?: string): LineNow | undefined {
  const d = account && choose({ ...said(now, pays, model), account }, lines, rule, now)
  return d?.kind === 'take' && d.why === 'quicker' ? d.line : undefined
}
export function preview(lines: readonly LineNow[], rule: Rule, now: number, pays: boolean, model?: string): Preview | undefined {
  const ask = said(now, pays, model)
  const ranked = (idle: boolean) => { const c = choose(ask, lines, rule, now, idle); return c.kind === 'take' ? c.ranked : [] }
  const open = ranked(true), here = ranked(false), rows = here.length ? here : open, won = rows[0]
  if (!won) return undefined
  const { line } = won, say = (why: Preview['why'], more: { pct?: number; nth?: number } = {}): Preview => ({ line, why, ...more })
  if (line.paid) return say('paid')
  if (!here.length) return say('busy')
  const full = open[0]!.line.group !== line.group && !rows.some(r => r.line.group === open[0]!.line.group)
  const subs = lines.filter(l => !l.paid && l.on)
  if (rule.mode === 'order') {
    const order = share('order', accountsOf(subs, rule, now)).map(a => a.group), nth = order.indexOf(line.group) + 1
    if (nth <= 1) return say('first')
    const before = new Set(order.slice(0, nth - 1)), has = (rs: readonly Ranked[], g: string) => rs.some(r => r.line.group === g)
    return say(open.some(o => before.has(o.line.group) && !has(rows, o.line.group)) ? 'before-full' : 'before-out', { nth })
  }
  const weight = (l: LineNow) => rule.weights[l.group] ?? DEFAULT_WEIGHT
  if (rule.mode === 'ratio') return say(subs.every(l => weight(l) === 0) ? 'all-zero' : weight(line) === 0 ? 'zero' : full ? 'due-full' : 'due')
  const accounts = accountsOf(rows.map(r => r.line), rule, now, false, 0, groupStats(lines)), mine = accounts.find(a => a.group === line.group), pct = mine?.remainPct
  // 不分快慢的话该轮到别的账号。
  if (won.quick && share(rule.mode, accounts)[0]!.group !== line.group) return say('quick', { pct })
  if (full) return say(open[0]!.quick && !open.find(r => r.line.group === line.group)?.quick ? 'quick-full' : pct === undefined ? 'other-full' : 'most-full', { pct })
  if (pct === undefined) return say('open')
  const turn = mine!.dailyRate! < Math.max(0, ...accounts.map(a => a.dailyRate ?? 0))
  return say(turn ? 'turn' : accounts.some(a => a.group !== line.group && (a.remainPct ?? 0) > pct + 0.5) ? 'sooner' : 'most', { pct })
}
