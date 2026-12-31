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
import type { LivePick, LiveRouteReason } from './contracts.ts'
import {
  DEFAULT_WEIGHT, accountsOf, capacityGroup, freeInLine, freeSeats, groupStats, share, totalSeats,
  type Account, type Ask, type Decision, type GroupStats, type LineNow, type None, type Place, type Preview, type Ranked,
  type Rule, type ShareAccount, type Who,
} from './choose-share.ts'
import { peakKeyFor } from './double-hours.ts'
import { hasSharedAccountCache } from './profiles/builtin.ts'

export {
  DEFAULT_WEIGHT, share, stepWeight,
  type Account, type Ask, type Decision, type Limits, type LineNow, type None, type Place, type Preview, type Ranked,
  type Rule, type ShareAccount, type Want, type Who,
} from './choose-share.ts'

/** 隔离商同路由存在空闲兄弟账号时的有界粘性短等上限（保本地 KV 且拒 120s 死等）。 */
const ISOLATED_SIBLING_WAIT_MS = 15_000
const BRIEF_RATE_MS = 1_000
/** 2× 峰时破粘性切 1× 时的护热阈值：超过 150k 上下文不再冷迁移。 */
const PEAK_BREAK_MAX_CONTEXT = 150_000
/** 周期长 aux（如大上下文摘要）保持主会话热端点粘性的上下文阈值（与 step.ts 入口 8k 统一）。 */
const LONG_AUX_CONTEXT = 8_000

const dearOf = (l: LineNow, now: number, model?: string): boolean =>
  peakKeyFor(l.route, l.quota, now, model) !== undefined

/** Taking or returning a seat marks every window unread until the next request reads them again. A queued request is
 * decided in that moment, so accounts are compared by the last reading. The payment check keeps the strict one. */
const windowOf = (l: LineNow): number => l.window || l.lastWindow || 0
const fitsAnswer = (l: LineNow, room: NonNullable<Who['roomyContext']>): boolean =>
  windowOf(l) >= room.text + (l.sees ? room.pictures : 0)
/** Honor a current reading when even the largest known window falls short of the estimate.
 * able() already narrowed the live choices if a usable subscription meets the input limit. */
const hasRoom = (l: LineNow, ask: Who): boolean =>
  (l.window > 0 || windowOf(l) >= (ask.minContext ?? 0)) && (!ask.roomyContext || fitsAnswer(l, ask.roomyContext))

/** A better fit can start a handoff only when the destination is also safe to use now. */
function canReceive({ line, seat }: Place, ask: Who): boolean {
  return seat === 'free' && !line.paid && line.strikes < 2
    && line.route !== ask.declinedRoute && !ask.avoid.has(line.id) && !ask.avoid.has(line.route)
    && (!ask.image || line.sees)
}

const isShared = (l: LineNow): boolean => l.sharedAccountCache ?? hasSharedAccountCache(l.route)

// ------------------------------------------------------------------ 从头问一遍

/** `idle`：假装都空着（面板的“空出后优先走它”）。`roomy`：先看给回答留得下空间的。 */
export function choose(ask: Ask, lines: readonly LineNow[], rule: Rule, now: number, idle = false, roomy = true): Decision {
  const auto = ask.pick === 'auto', { limit } = ask
  const stats = groupStats(lines)
  const every = placesOf(ask, lines, rule, now, idle)
  // Prefer room for the answer only when another eligible subscription can take this request right now.
  const canMove = roomy && (ask.roomyContext || ask.minContext) && every.some(p => canReceive(p, ask) && hasRoom(p.line, ask))
  const all = canMove ? every.filter(p => !windowOf(p.line) || hasRoom(p.line, ask)) : every

  // 自己的账号：上次答上这个对话的订阅。这一步刚在它那家失败过、它看不了这条的图：当作没有，不等。
  const own = ask.aux ? undefined : homeOf(ask.account, lines)
  const home = own && !ask.avoid.has(own.id) && !ask.avoid.has(own.route) && (!ask.image || own.sees) ? all.find(p => p.line === own) : undefined
  const well = home !== undefined && home.out === undefined
  const places = home?.seat === 'free' ? all : keepGood(ask, all, lines, now, stats)
  const free = places.filter(p => p.seat === 'free')
  // Don't move proactively to a route that rejected this much history, or to a line failing repeatedly.
  // Neither condition removes a fallback when the home wait expires or a manual pick requires it.
  const alternatives = well ? free.filter(p => !p.line.paid && p.line !== home.line
    && p.line.strikes < 2 && p.line.route !== ask.declinedRoute) : []
  const sameRouteFree = well ? alternatives.filter(p => p.line.route === home.line.route) : []
  const homeShared = well && isShared(home.line)
  // 共享缓存池（如 Go）原号满载且同路由有空闲健康兄弟：0ms 立刻分流零队头阻塞（INV-02c）。
  const sharedPool = homeShared && home.seat !== 'free' && sameRouteFree.length > 0
  // 3 行 2× 峰时破粘性切 1×：仅切非付费 1× 订阅（!dst.paid）；按纯输入估算判断 <=150k，未知时仅限首轮。
  const cacheTokens = ask.inputTokens ?? ask.minContext
  const peakBreakSafe = cacheTokens !== undefined
    ? cacheTokens <= PEAK_BREAK_MAX_CONTEXT
    : ask.sent !== undefined && ask.sent <= 1
  const quicker = well ? quickerThan(home.line, ask, alternatives, lines, rule, now, idle, stats) : []
  const peakBreak = auto && well && rule.mode === 'balance' && dearOf(home.line, now, ask.model)
    && peakBreakSafe
    ? alternatives.filter(p => !dearOf(p.line, now, ask.model) && !ask.avoid.has(p.line.id) && !ask.avoid.has(p.line.route)
      && (!ask.image || p.line.sees) && (ask.rank < 2 || freeInLine(p.line, stats) >= 2)) : []
  // 隔离商同路由有空闲兄弟时粘性短等收紧为 15s（先溢同路由兄弟，避免跨商自毁缓存；全满或超 attendedMs 才跨商，INV-02d/e）。
  const baseSince = places.some(p => p.line.paid) ? ask.asked : ask.since
  const fullWaitBy = Math.min(limit.seat, baseSince + rule.attendedMs)
  const siblingBy = sameRouteFree.length > 0 && !homeShared ? Math.min(fullWaitBy, baseSince + ISOLATED_SIBLING_WAIT_MS) : fullWaitBy
  const siblingSpill = well && !homeShared && home.seat !== 'free' && sameRouteFree.length > 0 && now >= siblingBy && now < fullWaitBy
  const homeBy = siblingBy
  const waits = well && !sharedPool && !siblingSpill && !peakBreak.length && now < homeBy

  let [from, moved]: readonly [readonly Place[], LiveRouteReason | undefined] = quicker.length ? [quicker, 'quicker']
    : peakBreak.length ? [peakBreak, 'peak']
    : sharedPool ? [sameRouteFree, undefined]
    : siblingSpill ? [sameRouteFree, 'wait-expired']
    : well && home.seat === 'free' ? [[home], undefined]
    : waits ? [[], undefined]
    : [free, well ? 'wait-expired' : undefined]
  // Leaving out the small accounts must not add a wait. If one of them would take this now, an account with room does.
  if (canMove && all.length < every.length) {
    const plain = choose(ask, lines, rule, now, idle, false)
    if (!from.length) {
      if (plain.kind !== 'take' || !alternatives.length) return plain
      from = alternatives
      moved = 'wait-expired'
    }
    // For a voluntary handoff from a known small window, require a real improvement.
    // Keep the original decision if foreground reservations took the last suitable seat.
    const fits = (line: LineNow) => windowOf(line) >= (ask.minContext ?? 0) && hasRoom(line, ask)
    if (plain.kind === 'take' && !plain.line.paid && windowOf(plain.line) && !fits(plain.line)) {
      const target = (p: Place) => canReceive(p, ask) && fits(p.line)
      const preferred = from.filter(target)
      // A same-provider fallback with no reading must not hide a known fit elsewhere.
      from = preferred.length ? preferred : free.filter(target)
      if (!from.length) return plain
      if (!preferred.length) moved = undefined
    }
  }
  if (from.length) {
    if (auto && ask.rest && now < ask.rest.until && from.every(p => p.line.paid)) return choose({ ...ask, rest: undefined }, lines, rule, now, idle, roomy)
    // 同一把密钥在另一行刚被限流，而这一行这一步还没轮到：到点再发给它，不当场重撞，也不为这点时间改扣余额。
    // 只有等过同密钥其他账号的请求，在到点时位子被先占了才继续等到排队上限。
    const by = Math.min(limit.seat, ask.asked + rule.attendedMs)
    if (auto && now < by && from.every(p => p.line.paid)) {
      const mine = places.filter(p => !p.line.paid && !ask.avoid.has(p.line.id))
      const rests = mine.filter(p => p.line.keyRest && p.out === 'rate' && p.back > now && p.back <= by && freeInLine(p.line, stats) > 0)
      if (rests.length) return { kind: 'wait', on: 'rest', keyWait: 'shared', wakeAt: Math.min(...rests.map(p => p.back)), places, home }
      if (ask.keyWait && mine.some(p => !p.out)) return { kind: 'wait', on: 'seat', keyWait: 'shared', wakeAt: by, places, home }
      // A foreground message can wait up to one second for the provider's first explicit retry.
      // The failed account is in avoid, so check it too. Never extend this into a wait for capacity.
      if (ask.primary && ask.rank === 0 && !ask.aux) {
        const deadline = Math.min(by, ask.rateBy ?? ask.since + BRIEF_RATE_MS)
        const [only, other] = places.filter(p => !p.line.paid && p.out === 'rate')
        if (only && !other && !only.line.keyRest && only.line.retrySource === 'provider' && only.line.strikes === 1
          && only.back > now && only.back <= deadline && freeInLine(only.line, stats) > 0) {
          return { kind: 'wait', on: 'rest', keyWait: 'brief', wakeAt: only.back, places, home }
        }
      }
    }
    const ranked = rank(ask, from.map(p => p.line), lines, rule, now, idle, stats), { line } = ranked[0]!
    // An explicit overflow on the last message beats our estimate, never a manual choice or a retry.
    const old = ask.overflow
    if (old && auto && ask.primary && !ask.aux && ask.rank === 0 && !ask.writer && !ask.avoid.size && !ask.exclude.size
      && line === homeOf(old, lines) && line.route === ask.declinedRoute && windowOf(line) === old.window) {
      // Keep the answer budget when the last measured input was larger than our estimate.
      const reply = ask.minContext && ask.inputTokens ? Math.max(1, ask.minContext - ask.inputTokens) : 8_192
      const need = Math.max(ask.minContext ?? 0, (old.reported ?? 0) + reply)
      const larger = free.filter(p => canReceive(p, ask) && hasRoom(p.line, ask)
        && windowOf(p.line) >= need && windowOf(p.line) > old.window)
      if (larger.length) {
        const better = rank(ask, larger.map(p => p.line), lines, rule, now, idle, stats)
        return { kind: 'take', line: better[0]!.line, why: 'context', ranked: better, places, home }
      }
    }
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
  const may = ask.rank < 2 || ask.last ? 'any' : lastSeat(freeSeats(subs, stats), Math.min(cap, totalSeats(subs, stats)), room)
  const checking = mine.some(l => (l.spent && (l.reading || l.spent.look <= now)) || l.recheck === 'reading')
  const activeGroups = rule.activeUserHomes?.size
    ? new Set(lines.filter(l => rule.activeUserHomes!.has(l.id)).flatMap(l => [l.group, capacityGroup(l), l.keyPool?.id]))
    : undefined
  const raw = mine.map((line): Place => {
    const rest = ask.rest?.endpoints.has(line.id) ? Math.max(line.restUntil, ask.rest.until) : line.restUntil
    const out = line.spent ? 'quota' : rest > now && !(line.silent && line.recheck === 'reading') ? line.restKind ?? 'fault' : undefined
    const lastActive = (id?: string) => {
      if (!id || !activeGroups?.has(id)) return false
      const cap = stats.cap.get(id)
      return cap !== undefined && cap >= 2 && (stats.busy.get(id) ?? 0) >= cap - 1
    }
    // INV-08d: 隔离商活跃前台 home 对 bg/t3（rank>=2）在单 Key 与多 Key 组级均软预留 1 槽，绝不锁共享缓存池。
    const homeHere = rule.activeUserHomes?.has(line.id) === true
    const softReserved = ask.rank >= 2 && !line.paid && !isShared(line) && (
      (homeHere && line.limit >= 2 && line.busy >= line.limit - 1)
      || lastActive(line.group) || lastActive(line.capacityGroup) || lastActive(line.keyPool?.id)
    )
    const seat = out ? 'none'
      : line.recheck === 'reading' ? 'checking'
      : !idle && (room <= 0 || freeInLine(line, stats) === 0) ? 'none'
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

/** Check once, giving back the reserved balance seat. Only a healthy, occupied subscription counts as full. */
export function subscriptionRoom(ask: Who, lines: readonly LineNow[], rule: Rule, now: number): 'free' | 'full' | 'unavailable' {
  const places = placesOf({ ...ask, rest: undefined }, lines, rule, now, false, 1)
  if (places.some(p => p.seat === 'free' && !p.line.paid)) return 'free'
  return places.some(p => !p.line.paid && !p.out && p.seat === 'none') ? 'full' : 'unavailable'
}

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
  // INV-08c-2: 阻塞型 aux（compaction/auto-review）、携带读前文（reads）或大上下文长 aux（>=8k）保留主会话热端点粘性。
  const stickyAux = ask.rank < 3 || ask.reads || (ask.inputTokens ?? ask.minContext ?? 0) >= LONG_AUX_CONTEXT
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
  // This same account still offers the newly selected model. The old model's affinity no longer applies.
  if (!own && ask.account.selectedModel !== ask.model && places.some(({ line: l, out }) => l.id === ask.account!.id && l.at?.provider === ask.account!.provider
    && !out && !l.paid && (!ask.image || l.sees))) return picked ? 'manual' : undefined
  if (!own || !works(own, now) || (ask.image && !own.sees && line.sees)) return 'unavailable'
  if (!places.some(p => p.line === own)) {
    const room = ask.roomyContext
    return room && windowOf(own) > 0 && !fitsAnswer(own, room) && fitsAnswer(line, room) && windowOf(line) > windowOf(own)
      && !refused(ask, own) ? 'context' : 'unavailable'
  }
  return picked ? 'manual' : undefined
}

// ------------------------------------------------------------------ 面板写的“下一个新对话走某某”

const NONE: ReadonlySet<string> = new Set()
/** 他此刻发一条新消息。 */
const said = (now: number, pays: boolean, model?: string): Ask => ({
  ...model === undefined ? {} : { model },
  rank: 0, quick: true, aux: false, primary: pays && model === undefined, compare: false, pay: pays && model === undefined ? 'auto' : 'never', image: false, reads: false, exclude: NONE, avoid: NONE,
  pick: 'auto', since: now, asked: now, limit: { seat: now, quota: 0, undated: false },
})
/** Preview a voluntary switch using the same rules as the router and the last answered request's size. */
export function leaves(account: Account | undefined, lines: readonly LineNow[], rule: Rule, now: number, pays: boolean,
  model?: string, inputTokens?: number, declinedRoute?: string): (LineNow & { why: 'peak' | 'quicker' }) | undefined {
  const d = account && choose({ ...said(now, pays, model), account, inputTokens, declinedRoute }, lines, rule, now)
  return d?.kind === 'take' && (d.why === 'quicker' || d.why === 'peak') ? { ...d.line, why: d.why } : undefined
}
/** Preview which subscription account this session will use next when the user picked a route manually. */
export function pickedNext(pick: LivePick, account: Account | undefined, lines: readonly LineNow[], rule: Rule, now: number,
  pays: boolean, model?: string, inputTokens?: number, declinedRoute?: string): LineNow | undefined {
  if (pick === 'auto') return undefined
  const d = choose({ ...said(now, pays, model), pick, account, inputTokens, declinedRoute }, lines, rule, now)
  return d.kind === 'take' && !d.line.paid ? d.line : undefined
}
export function preview(lines: readonly LineNow[], rule: Rule, now: number, pays: boolean, model?: string): Preview | undefined {
  const ask = said(now, pays, model)
  // A fresh message can wait for an explicit rate limit. Don't promise a paid destination while it waits.
  const current = choose({ ...ask, limit: { ...ask.limit, seat: now + rule.attendedMs } }, lines, rule, now)
  if (current.kind === 'wait' && current.keyWait) return undefined
  const idle = choose(ask, lines, rule, now, true)
  const open = idle.kind === 'take' ? idle.ranked : [], here = current.kind === 'take' ? current.ranked : []
  const rows = here.length ? here : open, won = rows[0]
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
