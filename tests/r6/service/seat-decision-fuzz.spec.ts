/** 0.4.33 重写“等位决策”之前的随机不变量题：真实插件入口、本地假上游、模拟时钟。
 *
 * 每个种子抽一组线路（一到四条订阅，官方开或关，固定并发 1–2），再走几十步随机操作：用户新消息、目标自动续、子任务和 T3 派话、
 * 工具后的下一步、断流重做、标题、答完、限流、额度用完、故障、断流、停止、手选、改回自动、开关官方、总上限、压缩、额度读数变化或
 * 卡住、刷新、放掉子任务再派、T3 的两种观察、换绑、停用、请求头处出错，以及跳到 5/8、120、240 秒、冷却结束和额度重置的前后各一拍。
 *
 * 下面的模型只用假上游自己知道的事实判断，不听插件自己怎么说。拿不准的（插件自己定的随机退避还没过完）一律不判。
 * 沿用的 7 条：I1 付费只在开关开着时，且不给辅助请求和没在发送的 T3；I2 一条线不超并发；I3 不超总上限；I4 暂停的线不接活（0.4.38 起
 *   只放行一种：开着的订阅都暂停了，他也没手选能用的官方，用户刚发的一句在这一步的头一次去试一条订阅；回的不是 Key 坏了，就不再算暂停）；
 *   I5 上游说歇多久就歇多久；I6 停止后没有再发；I7 结尾占用和排队归零，卸载后不再发。
 * 新加的 9 条，编号同报告第 4 节：
 *   N1 原账号好着、只是满着，这一步的头两分钟不付费                N2 过了两分钟，或原账号说好了要歇，官方有空位就不再等
 *   N3 可能扣过钱的一步，重试和重做都不再付，也没有别的事能放宽它      N4 不超过一开始就定下的时限；新消息只要还有订阅等得到，就不提前放弃
 *   N5 关掉官方以后付费不再增加                                          N6 有空位、有人能用，同一刻就派出去，不等下一个定时器
 *   N7 回执、占用和原账号只记在发起的会话上，一个会话最多一笔主请求在途  N8 原账号有空位就回原账号
 *   N9 每一笔发出之前都放行过；放行了没发出的，只能是请求头处出错
 * 0.4.37 改和加的：
 *   N3 官方用状态码明说没接单（429、503、Key 坏了、没余额）的不算付过；歇完、修好以后有空位就该再去（N2、N6）
 *   N12 订阅因为欠费拒了一笔：没人刷新、读数也没说过没钱，六小时里谁也不再敲它，这一步一直不敲；刷新以后有空位马上用（N6）
 * 改坏实验里发现漏判后补的两条：
 *   N10 额度重置或限流歇完、正在重读那条订阅的额度时，不付费      N11 任务、T3 和辅助请求不拿最后一个空着的订阅席位
 *
 * 重放一个种子：SEAT_FUZZ_SEED=123。多跑：SEAT_FUZZ_SEEDS=3000（可加 SEAT_FUZZ_FROM=1001）。每个种子的步数：SEAT_FUZZ_STEPS=45。
 * 失败时打印种子和删到不能再删的操作序列；把那几行贴给 replay() 就能单独重放。 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { HOUR, LINES, MIN, SEC, endpointOf, watchInputs, world, type Job, type LineId, type Pick, type Post, type World } from './seat-decision-rig.ts'

const ONE = process.env.SEAT_FUZZ_SEED === undefined ? undefined : Number(process.env.SEAT_FUZZ_SEED)
const FROM = ONE ?? Number(process.env.SEAT_FUZZ_FROM ?? 1), SEEDS = ONE === undefined ? Number(process.env.SEAT_FUZZ_SEEDS ?? 200) : 1
const STEPS = Number(process.env.SEAT_FUZZ_STEPS ?? 45)
/** 一拍：定时器最多晚这么久。 */
const BEAT = 20

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SHAPES: readonly Partial<Record<LineId, number>>[] = [
  { go: 1, ol: 1, pay: 2 }, { go: 1, ol: 1, ol2: 1, pay: 1 }, { go: 2, ol: 1, pay: 1 }, { go: 1, go2: 1, pay: 2 }, { go: 1, pay: 1 },
  { ol: 1, ol2: 1, pay: 2 }, { go: 1, ol: 1 }, { go: 2, ol: 2, ol2: 1, pay: 2 }, { go: 1, go2: 1, ol: 1, pay: 3 }, { go: 2, pay: 2 },
]
const OWNERS = ['O1', 'O2', 'O3', 'O4', 'O5'], KIDS = ['C1', 'C2'], T3 = 't3-a', ALL = [...OWNERS, ...KIDS, T3]
/** 要把最后一席让给用户自己的对话：任务和 T3。用户自己的对话的每一步都不用让。 */
const makesWay = (who: string) => !OWNERS.includes(who)
const parentOf = (who: string) => who === 'C1' ? 'O1' : who === 'C2' ? 'O2' : undefined
const routeOf = (row: LineId) => row === 'pay' ? 'official' : row.startsWith('go') ? 'go' : 'ollama'

// ------------------------------------------------------------------ 操作
type Op = { do: string; who?: string; n?: number; x?: number; wait: number }
const WEIGHTS: readonly [string, number][] = [
  ['crowd', 14], ['settle', 6], ['stretch', 8], ['say', 14], ['auto', 9], ['next', 9], ['redo', 7], ['title', 2], ['compaction', 1],
  ['ok', 13], ['tool', 7], ['rate', 9], ['rate?', 3], ['quota', 3], ['fault', 5], ['fault?', 3], ['drop', 3], ['dark', 3], ['cut', 5], ['key', 1], ['broke', 1],
  ['stop', 5], ['pick', 5], ['unpick', 5], ['official', 3], ['cap', 2], ['compact', 4], ['spend', 4], ['restore', 1], ['left', 2],
  ['hold reads', 2], ['answer reads', 4], ['refresh', 1], ['release', 3], ['t3 on', 3], ['t3 off', 2], ['rebind', 1], ['disable', 2], ['enable', 2],
  ['fail headers', 2], ['edge', 22],
]
const TOTAL = WEIGHTS.reduce((n, [, w]) => n + w, 0)
function draw(seed: number): Op[] {
  const rnd = mulberry32(seed)
  const one = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)]!
  return Array.from({ length: STEPS }, () => {
    let at = rnd() * TOTAL
    const kind = WEIGHTS.find(([, w]) => (at -= w) < 0)![0]
    return { do: kind, who: one(ALL), n: Math.floor(rnd() * 1_000), x: rnd(), wait: one([0, 0, 0, 0, 1, 50, 700, 3_000, 5_000, 20_000, 45_000]) }
  })
}
const words = (ops: readonly Op[]) => ops.map(o => JSON.stringify(o)).join(',\n')

// ------------------------------------------------------------------ 模型
type Row = {
  limit: number; enabled: boolean; paused: boolean
  /** 上游明说歇到几时。 */
  rest: number
  /** 限流过，之后还没再接过活：歇完要先重读一次额度，读的那一瞬间别的线可能先接走。 */
  recheck: boolean
  /** 插件自己定的退避，长短是随机的：过了这个时刻才算准好了。 */
  unsure: number
  binding: number
  /** 几时说的欠费。`sure`：之后没人刷新，读数也没说过没钱，插件没有理由当它修好了。 */
  broke?: { at: number; sure: boolean }
}
type Step = {
  who: string; job: Job; t0: number; fresh: boolean; attended: boolean
  /** 官方可能扣过钱的笔数；`freed`：官方没接单的笔数。 */
  paid: number; freed: number
  /** 用户的新消息可能付过官方，又重做：最多两分钟，不等额度。 */
  repaid: boolean
  failed: Set<LineId>; refused: Set<LineId>; tries: number; prefers: boolean; stopped?: number; judged?: true; broken?: LineId
  /** 现在这一次等位从几时开始；`home` 表示在等健康的原账号。 */
  since: number; home: boolean; compare: boolean; sending: boolean
  /** 这一步在这些线上失败过两次以上：到 `restUntil` 之前先不找它们。0.5 秒起，每次翻倍，最多 60 秒。 */
  again: Set<LineId>; restMs: number; restUntil: number
}
type Fault = { code: string; why: string }
const STATS: Record<string, number> = {}
const count = (name: string, n = 1) => { STATS[name] = (STATS[name] ?? 0) + n }

const templates = new Map<number, string>()
async function template(i: number): Promise<string> {
  let home = templates.get(i)
  if (home === undefined) {
    const w = await world({ lines: SHAPES[i]! })
    await w.close(true)
    templates.set(i, home = w.home)
  }
  return home
}
afterAll(() => { for (const home of templates.values()) rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 }) })

/** 跑一遍，返回第一个被违反的不变量。`trace` 收下每一步之后的样子。 */
async function run(seed: number, ops: readonly Op[], trace?: string[]): Promise<Fault | undefined> {
  const shape = SHAPES[seed % SHAPES.length]!, base = await template(seed % SHAPES.length)
  const home = mkdtempSync(join(tmpdir(), 'sf-seat-fuzz-'))
  cpSync(base, home, { recursive: true })
  const rnd = mulberry32(seed ^ 0x5bd1e995)
  // 产品自己的退避带随机数：也按种子来，重放才能一模一样。
  const random = vi.spyOn(Math, 'random').mockImplementation(mulberry32(seed ^ 0x2545f491))
  const w = await world({ lines: {}, home, readMs: seed % 3 ? 400 : 0, left: Object.fromEntries(LINES.map(l => [l, 5 + Math.floor(rnd() * 90)])) })
  const rows = new Map<LineId, Row>(LINES.flatMap(l => shape[l] === undefined ? []
    : [[l, { limit: shape[l]!, enabled: true, paused: false, rest: 0, recheck: false, unsure: 0, binding: 0 }]]))
  const subs = () => [...rows].filter(([l]) => l !== 'pay')
  /** go 那一行换绑后，假上游看到的是 go2。 */
  const rowOf = (line: LineId): LineId => rows.has(line) ? line : 'go'
  const lineOf = (row: LineId): LineId => row === 'go' && rows.get('go')!.binding % 2 ? 'go2' : row
  let officialOn = rows.has('pay'), cap: number | undefined, seenPosts = 0, headerFailures = 0, openBefore = 0, failNext = false
  const picks = new Map<string, Pick>(), homes = new Map<string, { row: LineId }>(), steps = new Map<string, Step>()
  /** 0.5.0 INV-08d：近 5 分钟活跃前台主会话使用过的订阅端点（隔离商软预留 1 槽给前台）。 */
  const activeOwnerHome = new Map<LineId, number>()
  const marks: { unmark?: () => void; unwatch?: () => void } = {}
  const compare = new Set<string>(), created = new Map<string, number>(), bindingOf = new Map<Post, number>(), handled = new Set<Post>()
  /** 用户再发一句，去试暂停的线的那几笔。 */
  const trying = new Set<Post>()
  /** 上一拍就确定能用的线。额度重置或限流歇完后的第一笔会当场触发读数，自己先去别家：选路那一刻还不知道已经恢复，不算错。 */
  let calm = new Set<LineId>()
  /** 上一拍已经知道的“几时恢复”。 */
  let backs = new Map<LineId, number>()
  let fault: Fault | undefined
  const fail = (code: string, why: string) => { fault ??= { code, why: `${(w.now() / SEC).toFixed(2)} 秒：${why}` } }
  const pickOf = (who: string): Pick => picks.get(parentOf(who) ?? who) ?? 'auto'
  for (const id of OWNERS) w.session(id)
  for (const id of KIDS) w.child(id, parentOf(id)!)
  void w.rpc({ kind: 'refresh' })
  await w.pass(SEC)
  w.zero()

  // ---- 事实
  const busy = (row: LineId) => w.posts.filter(p => p.open && rowOf(p.line) === row).length
  /** 这条线在 `t` 时刻一定能接新活（位子另算）。拿不准就是 false。 */
  const healthy = (row: LineId, t: number): boolean => {
    const r = rows.get(row)!
    return r.enabled && !r.paused && !r.broke && r.rest + BEAT <= t && r.unsure <= t && (row !== 'pay' || officialOn)
      && w.told[lineOf(row)]?.spent === undefined && !w.readings[lineOf(row)].spent && !w.readings[lineOf(row)].hold
  }
  const reading = (row: LineId) => w.reads.some(x => x.line === lineOf(row) && x.endMs === undefined)
  const free = (row: LineId) => rows.get(row)!.limit - busy(row)
  const room = () => cap === undefined ? Infinity : cap - w.posts.filter(p => p.open).length
  const failedRoute = (s: Step, row: LineId) => [...s.failed].some(f => routeOf(f) === routeOf(row))
  /** 会话会回这条原账号：没改选，或手选的就是那一家。 */
  const keeps = (who: string, own: LineId) => pickOf(who) === 'auto' || pickOf(who) === routeOf(own)
  /** 这条订阅现在就能用，或者说得准会在这一步的六小时内回来。 */
  const comes = (row: LineId, s: Step): boolean => {
    const r = rows.get(row)!, spent = w.told[lineOf(row)]?.spent, by = s.t0 + 6 * HOUR - BEAT
    return r.enabled && !r.paused && !r.broke && r.rest < by && !w.readings[lineOf(row)].hold
      && (spent === undefined ? !w.readings[lineOf(row)].spent : spent.back !== undefined && spent.back - Date.now() + w.now() < by)
  }
  const waitingNow = (s: Step) => s.job.running && w.waiting(s.who) !== undefined

  /** 一笔失败了：线路和这一步各自记下。0.5.0 INV-08a：辅助请求失败与线路健康隔离，不令线路冷却、暂停或记欠费。 */
  const hurt = (post: Post, kind: 'rate' | 'fault' | 'quota' | 'unknown' | 'key' | 'broke', after?: number) => {
    const row = rowOf(post.line), r = rows.get(row)!, now = w.now()
    if (post.purpose === undefined && bindingOf.get(post) === r.binding) {
      if (trying.has(post)) r.paused = false
      if (kind === 'key') r.paused = true
      else if (kind === 'broke') { if (row === 'pay') officialOn = false; else r.broke = { at: now, sure: true } }
      else if (after !== undefined) r.rest = Math.max(r.rest, now + after)
      else r.unsure = Math.max(r.unsure, now + 75 * SEC)
      if (kind === 'rate') r.recheck = true
    }
    const s = steps.get(post.who)
    if (s && post.purpose === undefined) {
      if (row === 'pay') s.again.clear()
      if (s.failed.has(row)) {
        s.again.add(row)
        s.restUntil = now + s.restMs
        s.restMs = Math.min(60 * SEC, s.restMs * 2)
      }
      s.failed.add(row)
      if (kind === 'broke' && row !== 'pay') s.refused.add(row)
      // 官方最早要到这一步的期限以后才好：这一步不再等它。
      if (row === 'pay' && kind !== 'broke' && kind !== 'key' && now + Math.max(72 * SEC, after ?? 0) > s.t0 + 6 * HOUR) s.refused.add(row)
      s.tries++
      if (s.home) count('排过队的又失败')
      Object.assign(s, { since: now, home: false, prefers: false })
    }
  }

  /** 每一拍都看一遍外面能看到的东西。 */
  const look = (what: string) => {
    const now = w.now()
    for (const [row, r] of rows) if (r.broke && (w.readings[lineOf(row)].spent || w.told[lineOf(row)]?.spent)) r.broke.sure = false
    for (const p of w.posts.slice(seenPosts)) { const r = rows.get(rowOf(p.line))!; bindingOf.set(p, r.binding); r.recheck = false }
    // 插件自己掐断的（比如读不到额度又一直没回话）：等于那条线出了不明故障。
    for (const p of w.posts) if (!p.open && p.dropped && !handled.has(p)) {
      handled.add(p)
      if (steps.get(p.who)?.stopped === undefined && p.purpose === undefined) hurt(p, 'unknown')
    }
    // ---- 新发出的
    for (const p of w.posts.slice(seenPosts)) {
      const row = rowOf(p.line), r = rows.get(row)!, s = p.purpose === undefined ? steps.get(p.who) : undefined
      count(p.paid ? '官方' : '订阅')
      if (p.paid) {
        if (!officialOn) fail('I1/N5', `${p.who} 在官方关着时付费`)
        if (p.purpose !== undefined) fail('I1', `${p.who} 的辅助请求（${p.purpose}）付费`)
        // 0.5.0 INV-04.3：废除 observeWait 付费旁路，T3 永不付费。
        if (p.who === T3) fail('I1', 'T3 违规付费（INV-04.3）')
      }
      if (!p.paid && p.purpose === undefined && OWNERS.includes(p.who)) {
        activeOwnerHome.set(row, Math.max(activeOwnerHome.get(row) ?? -Infinity, p.ms))
      }
      if (busy(row) > r.limit) fail('I2', `${p.line} 同时 ${busy(row)} 笔，并发是 ${r.limit}`)
      if (r.paused) {
        const other = subs().some(([, q]) => q.enabled && !q.paused) || (pickOf(p.who) === 'official' && officialOn && !rows.get('pay')!.paused)
        if (!p.paid && !other && OWNERS.includes(p.who) && s?.fresh && s.tries === 0) { trying.add(p); count('再试暂停的线') }
        else fail('I4', `${p.who} 发到暂停的 ${p.line}`)
      }
      if (r.rest > p.ms) fail('I5', `${p.who} 发到还要歇 ${r.rest - p.ms} 毫秒的 ${p.line}`)
      if (r.broke?.sure && (p.ms < r.broke.at + 6 * HOUR - BEAT || s?.refused.has(row))) fail('N12', `${p.line} 欠费，没人修，${p.who} 又敲它`)
      if (!s) { if (p.purpose === undefined) fail('N7', `${p.who} 没有请求却发出一笔`); continue }
      if (s.stopped !== undefined) fail('I6', `${p.who} 停止后又发到 ${p.line}`)
      if (w.posts.filter(q => q.open && q.who === p.who && q.purpose === undefined).length > 1) fail('N7', `${p.who} 同时有两笔主请求`)
      if (p.paid) {
        const own = homes.get(p.who)?.row
        if (own && pickOf(p.who) === 'auto' && !failedRoute(s, own) && calm.has(own) && healthy(own, p.ms) && p.ms < s.t0 + 2 * MIN - BEAT)
          fail('N1', `${p.who} 的原账号 ${own} 好着、只是满着，第 ${p.ms - s.t0} 毫秒就付费`)
        if (s.home) count('等过原账号以后付费')
        const doubt = pickOf(p.who) !== 'auto' ? undefined : subs().find(([l, q]) => {
          const since = Math.max(backs.get(l) ?? 0, q.recheck ? q.rest : 0)
          return since > 0 && since <= p.ms && q.enabled && !q.paused && !q.broke && q.unsure <= p.ms && !s.refused.has(l)
            && w.reads.some(x => x.line === lineOf(l) && x.ms <= p.ms && !(x.after !== undefined && x.after <= p.n))
            && !w.reads.some(x => x.line === lineOf(l) && x.endMs !== undefined && x.endMs >= since && x.after! <= p.n)
        })
        if (doubt) fail('N10', `${p.who} 付费时，${doubt[0]} 的额度正在重读`)
        if (s.paid) fail('N3', `${p.who} 同一步第二次付费`)
        if (s.freed) count('没接单以后又去官方')
        s.paid++
      }
      const own = homes.get(p.who)?.row
      const atEpoch = Date.now() - now + p.ms
      // 0.5.0 2× 峰时破粘性切 1× 非付费订阅（choose.ts peakBreak）。
      const peakSwitched = own !== undefined && pickOf(p.who) === 'auto' && !p.paid
        && doubleNow(routeOf(own), atEpoch) && !doubleNow(routeOf(row), atEpoch)
      if (own && own !== row && !peakSwitched && keeps(p.who, own) && !s.compare && !failedRoute(s, own) && calm.has(own) && healthy(own, p.ms)
        && free(own) >= (makesWay(p.who) ? 2 : 1) && room() > 1) fail('N8', `${p.who} 的原账号 ${own} 有空位，却发到 ${p.line}`)
      if (own) count('有原账号时发出')
      const sure = subs().filter(([l]) => calm.has(l) && healthy(l, p.ms)).reduce((n, [, q]) => n + q.limit, 0)
      if (!p.paid && makesWay(p.who) && p.n === w.posts.length - 1 && sure >= 2 && !(cap !== undefined && cap < 2)
        && subs().every(([l, q]) => !q.enabled || q.paused || free(l) <= 0)) fail('N11', `${p.who} 该让位，却拿了最后一个空位 ${p.line}`)
      compare.delete(p.who)
      s.compare = false
    }
    const openNow = w.posts.filter(p => p.open).length
    if (cap !== undefined && w.posts.length > seenPosts && openNow > Math.max(cap, openBefore)) fail('I3', `总上限 ${cap}，却有 ${openNow} 笔在途`)
    openBefore = openNow
    seenPosts = w.posts.length
    if (w.admitted.length !== w.posts.length + headerFailures) fail('N9', `放行 ${w.admitted.length} 次，发出 ${w.posts.length} 笔，请求头出错 ${headerFailures} 次`)

    // ---- 还在等的
    const openPosts = w.posts.filter(p => p.open)
    const openTotal = openPosts.length
    const busyCount = new Map<LineId, number>()
    const openByWho = new Map<string, Post>()
    for (const p of openPosts) {
      const r = rowOf(p.line)
      busyCount.set(r, (busyCount.get(r) ?? 0) + 1)
      if (p.purpose === undefined && !openByWho.has(p.who)) openByWho.set(p.who, p)
    }
    const freeNow = (row: LineId) => rows.get(row)!.limit - (busyCount.get(row) ?? 0)
    const roomNow = cap === undefined ? Infinity : cap - openTotal
    const healthyRow = new Map<LineId, boolean>([...rows.keys()].map(row => [row, healthy(row, now)]))
    const readingRow = new Map<LineId, boolean>([...rows.keys()].map(row => [row, reading(row)]))
    const spare = subs().filter(([row]) => healthyRow.get(row)).reduce((n, [row]) => n + Math.max(0, freeNow(row)), 0)
    const waitingSet = new Set<string>()
    for (const s of steps.values()) {
      const { who } = s, pick = pickOf(who), own = homes.get(who)?.row
      const proj = w.project(who)
      const active = proj.active, mine = openByWho.get(who)
      if (active?.endpointId !== (mine && endpointOf(rowOf(mine.line)))) fail('N7', `${who} 的在途显示 ${active?.endpointId}，实际是 ${mine?.line}`)
      const isWaiting = s.job.running && proj.waiting !== undefined
      if (isWaiting) waitingSet.add(who)
      if (!isWaiting) {
        const justEnded = !s.job.running && !s.judged
        if (justEnded) s.judged = true
        if (justEnded && s.stopped === undefined && s.attended && (s.job.code === 'SMART_FLASH_LIVE_NO_ROUTE' || (s.repaid && s.job.code === 'STREAM_CLOSED'))) {
          if (s.repaid) count('付过又重做，停下来问他')
          const early = s.job.endMs! < s.t0 + (s.repaid ? 2 * MIN - BEAT : 6 * HOUR)
          // 到点那一刻，刚出过错、正在歇的线不算有空位。
          const could = subs().find(([row]) => (!s.repaid && early ? comes(row, s) : calm.has(row) && healthy(row, s.job.endMs!) && !s.again.has(row)) && !s.refused.has(row)
            && (pick === 'auto' || pick === routeOf(row)) && (early || (freeNow(row) > 0 && roomNow > 0)))
          if (could) fail('N4', `${who} 等了 ${s.job.endMs! - s.t0} 毫秒就放弃，其实 ${could[0]} ${early ? '等得到' : '有空位'}：${s.job.text}`)
        }
        continue
      }
      count('等位拍数')
      if (own && healthyRow.get(own) && !failedRoute(s, own) && pick === 'auto' && !s.home) { count('为原账号排队'); s.home = true }
      if (s.repaid && now - s.t0 > 2 * MIN + 50) fail('N4', `${who} 重做付过官方的一步，等了 ${now - s.t0} 毫秒，超过两分钟`)
      if (now - s.since > 6 * HOUR + 50) fail('N4', `${who} 等了超过六小时`)
      // 有空位、确定能用、又没有理由等：早该派出去了。
      const homeWait = own !== undefined && keeps(who, own) && !failedRoute(s, own) && now < s.since + 2 * MIN + BEAT
      for (const [row] of rows) {
        if (!healthyRow.get(row) || freeNow(row) <= 0 || roomNow <= (makesWay(who) ? 1 : 0) || s.refused.has(row)) continue
        if (pick !== 'auto' && pick !== routeOf(row)) continue
        if (row === 'pay') {
          // 原账号拿不准的（插件自己定的退避）按“还在等它”算；上游说好了要歇、还没到时候的，肯定不是在等它。
          const waits = own !== undefined && pick === 'auto' && !failedRoute(s, own) && now < s.t0 + 2 * MIN + BEAT && rows.get(own)!.rest <= now + BEAT
          // 0.5.0 INV-04.2a：有健康或可能已恢复的订阅尚有空位（被末席/前台软预留扣留）时，后台/子任务闭合于订阅集内，绝不绕过留位直落官方付费。
          const subMayKeep = makesWay(who) && subs().some(([l, q]) =>
            q.enabled && !q.paused && !q.broke && q.rest <= now + BEAT && freeNow(l) > 0
            && w.told[lineOf(l)]?.spent === undefined)
          if (s.paid > 0 || waits || who === T3 || subMayKeep || subs().some(([l]) => readingRow.get(l))) continue
          if (s.again.has(row) && now <= s.restUntil + BEAT) continue
          fail(own === undefined ? 'N6' : 'N2', `官方有空位，${who} 有权用却还在等，已等 ${now - s.t0} 毫秒`)
        } else if (row === own || !homeWait) {
          if (makesWay(who) && spare < 2) continue
          // 0.5.0 INV-08d：隔离商（Ollama）limit>=2 的活跃前台 home 对后台/T3 软预留 1 槽。
          if (makesWay(who) && routeOf(row) === 'ollama' && rows.get(row)!.limit >= 2 && freeNow(row) <= 1
            && now - (activeOwnerHome.get(row) ?? -Infinity) <= 5 * MIN + BEAT) continue
          // 正在重读这条线的额度：等读数。
          if (readingRow.get(row)) continue
          if (s.again.has(row) && now <= s.restUntil + BEAT) { count('反复失败后先放开'); continue }
          fail('N6', `${row} 有空位，${who} 能用却还在等`)
        }
      }
    }
    backs = new Map([...rows.keys()].flatMap(row => { const back = w.told[lineOf(row)]?.spent?.back; return back ? [[row, back - Date.now() + now] as const] : [] }))
    calm = new Set([...rows.keys()].filter(row => healthyRow.get(row) && !rows.get(row)!.recheck))
    trace?.push(`${(now / SEC).toFixed(2).padStart(8)}  ${what.padEnd(26)} 在途 ${openPosts.map(p => `${p.who}→${p.line}`).join(' ') || '无'}`
      + `  等位 ${[...waitingSet].join(' ') || '无'}`)
  }

  // ---- 操作
  const begin = async (who: string, how: 'say' | 'auto' | 'next' | 'redo') => {
    const was = steps.get(who)
    const t0 = w.now(), prefers = how === 'next' || (how === 'redo' && was!.prefers)
    const owner = OWNERS.includes(who), again = how === 'redo' ? was! : undefined
    const s: Step = {
      who, job: undefined as never, t0, fresh: how === 'say', attended: how === 'say' || (again?.attended ?? false), paid: again?.paid ?? 0, freed: again?.freed ?? 0,
      repaid: !!again?.attended && again.paid > 0, failed: new Set(again?.broken ? [again.broken] : []), refused: new Set(), tries: again ? 1 : 0, prefers,
      since: t0, home: false, compare: owner && !again && compare.has(who), sending: who === T3 && !!marks.unmark && !!marks.unwatch,
      again: new Set(), restMs: 0.5 * SEC, restUntil: 0,
    }
    steps.set(who, s)
    count({ say: '新消息', auto: '没人盯着的一轮', next: '工具后的下一步', redo: '断流重做' }[how])
    const go = how === 'say' ? w.say(who) : how === 'auto' ? w.auto(who, owner ? 'goal' : 'agent-message') : how === 'next' ? w.next(who) : w.redo(who)
    s.job = w.jobs.at(-1)!
    await go
  }
  const answer = async (post: Post, o: Op, exact?: number) => {
    handled.add(post)
    const s = post.purpose === undefined ? steps.get(post.who) : undefined, row = rowOf(post.line)
    // 上游说的等待时间，一半落在“刚好跨过两分钟”附近。
    const after = exact ?? Math.round(o.x! < 0.5 ? 40 + o.x! * 160 : 2 + o.x! * 60)
    const current = bindingOf.get(post) === rows.get(row)!.binding
    // 官方没接这一单，不算付过。`fault` 在官方是 500，`cut` 是答到一半，`drop` 没有状态码作证，都可能扣了钱。
    if (post.paid && s && ['rate', 'rate?', 'quota', 'fault?', 'key', 'broke'].includes(o.do)) { s.paid = 0; s.freed++; count('官方没接单') }
    if (o.do === 'ok' || o.do === 'tool') {
      if (s && !post.paid && current) homes.set(post.who, { row })
      if (!post.paid && post.purpose === undefined && current && OWNERS.includes(post.who)) activeOwnerHome.set(row, w.now())
      if (current && trying.has(post)) rows.get(row)!.paused = false
      // 欠费以前就发出去的那一笔答完了，不说明线路修好了；辅助请求按 INV-08a 不改线路健康。
      if (current && post.purpose === undefined && post.ms > (rows.get(row)!.broke?.at ?? Infinity)) delete rows.get(row)!.broke
      await (o.do === 'ok' ? post.ok() : post.tool())
    } else if (o.do === 'rate') { hurt(post, 'rate', after * SEC); await post.refuse(429, { after }) }
    else if (o.do === 'rate?') { hurt(post, 'rate'); await post.refuse(429) }
    else if (o.do === 'quota') { hurt(post, 'quota', after * 60 * SEC); await post.refuse(429, { after: after * 60, quota: true }) }
    else if (o.do === 'fault') { hurt(post, 'fault', after * SEC); await post.refuse(post.paid ? 500 : 503, { after }) }
    else if (o.do === 'fault?') { hurt(post, 'fault'); await post.refuse(503) }
    else if (o.do === 'drop') { hurt(post, 'unknown'); await post.drop() }
    else if (o.do === 'cut') { if (s) s.broken = row; hurt(post, 'unknown'); await post.cut() }
    else if (o.do === 'key') { hurt(post, 'key'); await post.refuse(401) }
    else { hurt(post, 'broke'); await post.refuse(402) }
  }
  const idle = (who: string) => !steps.get(who)?.job.running
  /** 手选那一家发一笔，再改回自动。返回有没有真的发出去。 */
  const take = async (who: string, row: LineId): Promise<boolean> => {
    const value = routeOf(row) as Pick
    picks.set(who, value)
    await w.pick(who, value)
    await begin(who, 'say')
    look(`${who} 手选 ${value} 发新消息`)
    picks.delete(who)
    await w.pick(who, 'auto')
    look(`${who} 改回自动`)
    return w.posts.some(p => p.open && p.who === who && p.purpose === undefined)
  }
  const act = async (o: Op): Promise<string | undefined> => {
    const who = o.who!, s = steps.get(who), owner = OWNERS.includes(who), pickIt = <X>(xs: readonly X[]): X | undefined => xs[o.n! % xs.length]
    switch (o.do) {
      case 'say': { const id = pickIt(OWNERS.filter(idle)); if (!id) return; await begin(id, 'say'); return `${id} 发新消息` }
      case 'auto': { const id = pickIt(ALL.filter(idle)); if (!id) return; await begin(id, 'auto'); return `${id} 自动开一轮` }
      // 随机走很难凑出“原账号满了还有人要用它”，所以直接摆：先有原账号，再让别的会话手选那一家把它占满，然后发新消息。
      case 'settle': {
        const id = pickIt(OWNERS.filter(x => idle(x) && !picks.has(x) && !homes.has(x))), [row] = pickIt(subs())!
        if (!id || free(row) <= 0 || !await take(id, row)) return
        const post = w.last(id)
        if (post.open) await answer(post, { ...o, do: 'ok' })
        return `${id} 在 ${rowOf(post.line)} 答完一次`
      }
      // 有人在等原账号时，让它歇到刚好跨过两分钟：换别家还是接着等，全看这几秒。
      case 'stretch': {
        const find = () => pickIt([...steps.values()].filter(x => waitingNow(x) && x.fresh && x.tries === 0 && x.home && w.now() < x.t0 + 110 * SEC))
        let q = find()
        if (!q) { look(await act({ ...o, do: 'crowd' }) ?? '没人可等'); q = find() }
        if (!q) return '没人在等原账号'
        const age = Math.max(w.now() - q.t0, Math.floor(o.x! * 119) * SEC)
        await w.pass(q.t0 + age - w.now())
        look(`${q.who} 等到第 ${age / SEC} 秒`)
        const post = w.posts.find(p => p.open && rowOf(p.line) === homes.get(q.who)?.row)
        if (!post || !waitingNow(q)) return `${q.who} 等到第 ${age / SEC} 秒`
        const least = 2 * MIN - age, most = Math.min(2 * MIN, 4 * MIN - age) + 3 * SEC, after = Math.round((least - 12 * SEC + (o.n! % 100) / 100 * (most - least + 12 * SEC)) / SEC)
        await answer(post, { ...o, do: o.n! % 2 ? 'rate' : 'fault' }, Math.max(1, after))
        look(`${post.who}→${post.line} 答${o.n! % 2 ? '限流' : '故障'}，歇 ${Math.max(1, after)} 秒`)
        // 一半种子接着走完：等到恢复、拿到位子，然后再失败一次或断流重做。
        if (o.x! < 0.5) return `${q.who} 继续等`
        await w.pass(Math.max(1, after) * SEC + 500)
        look('过了恢复的时刻')
        const got = w.posts.find(p => p.open && p.who === q.who && p.purpose === undefined)
        if (!got || steps.get(q.who) !== q) return `${q.who} 没拿到位子`
        if (o.n! % 3) { await answer(got, { ...o, do: 'fault' }, 200); return `${q.who} 拿到 ${got.line} 又答故障` }
        await answer(got, { ...o, do: 'cut' })
        look(`${q.who} 拿到 ${got.line} 又断流`)
        await w.pass(5 * SEC)
        look('过 5 秒')
        if (q.job.running || q.job.code !== 'SMART_FLASH_LIVE_BROKEN') return `${q.who} 没断开`
        await begin(q.who, 'redo')
        return `${q.who} 重做排过队的一步`
      }
      case 'crowd': {
        const target = pickIt([...homes].filter(([id]) => OWNERS.includes(id) && idle(id) && !picks.has(id)))
        if (!target) return
        const [id, { row }] = target
        for (const other of OWNERS) if (other !== id && free(row) > 0 && idle(other) && !picks.has(other)) { if (!await take(other, row)) break; look(`${other} 占 ${row}`) }
        await begin(id, 'say'); count('原账号占满后发新消息', +(free(row) <= 0)); return `${id} 发新消息`
      }
      case 'next': { const q = pickIt([...steps.values()].filter(x => !x.job.running && x.job.end === 'tool-calls')); if (!q) return; await begin(q.who, 'next'); return `${q.who} 工具后的下一步` }
      case 'redo': { const q = pickIt([...steps.values()].filter(x => !x.job.running && x.job.code === 'SMART_FLASH_LIVE_BROKEN')); if (!q) return; await begin(q.who, 'redo'); return `${q.who} 重做断开的一步` }
      case 'title': case 'compaction': await w.aux(who, o.do === 'title' ? 'session-title' : 'compaction'); count('辅助请求'); return `${who} 的辅助请求 ${o.do}`
      case 'ok': case 'tool': case 'rate': case 'rate?': case 'quota': case 'fault': case 'fault?': case 'drop': case 'cut': case 'key': case 'broke': {
        const open = w.posts.filter(p => p.open)
        // 出错时多挑有人正在等的那条线。
        const waitingHomes = new Set([...steps.values()].filter(waitingNow).map(q => homes.get(q.who)?.row).filter(Boolean))
        const wanted = open.filter(p => waitingHomes.has(rowOf(p.line)))
        const post = pickIt(o.do !== 'ok' && o.do !== 'tool' && o.x! < 0.8 && wanted.length ? wanted : open)
        if (!post) return
        await answer(post, o)
        return `${post.who}→${post.line} 答 ${o.do}`
      }
      // 断网几分钟：在途的和新发出的，一笔都连不上。
      case 'dark': {
        const minutes = 2 + o.n! % 6, end = w.now() + minutes * MIN
        while (w.now() < end) {
          for (const p of w.posts.filter(p => p.open)) await answer(p, { ...o, do: 'drop' })
          look('断着网')
          await w.pass(5 * SEC)
          look('断着网，过 5 秒')
        }
        return `断网 ${minutes} 分钟`
      }
      case 'stop': { const q = pickIt([...steps.values()].filter(x => x.job.running)); if (!q) return; q.stopped = w.now(); count('停止'); await q.job.stop(); if (q.job.running) fail('I6', `${q.who} 停不下来`); return `${q.who} 停止` }
      case 'pick': {
        const value = pickIt<Pick>(['go', 'ollama', ...officialOn ? ['official', 'official'] as const : []])!
        if (!owner) return
        picks.set(who, value)
        count('手选'); await w.pick(who, value); return `${who} 手选 ${value}`
      }
      case 'unpick': { const q = pickIt([...picks.keys()]); if (!q) return; picks.delete(q); await w.pick(q, 'auto'); return `${q} 改回自动` }
      case 'official': {
        if (!rows.has('pay')) return
        officialOn = !officialOn
        if (officialOn) Object.assign(rows.get('pay')!, { paused: false, unsure: Math.max(rows.get('pay')!.unsure, rows.get('pay')!.rest), rest: 0 })
        else for (const [id, v] of picks) if (v === 'official') picks.delete(id)
        await w.switchOfficial(officialOn); count('开关官方'); return `官方${officialOn ? '打开' : '关上'}`
      }
      case 'cap': cap = o.x! < 0.4 ? undefined : 1 + o.n! % 4; await w.rpc({ kind: 'setTotalLimit', limit: cap ?? null }); return `总上限 ${cap ?? '无'}`
      case 'compact': if (!owner || s?.job.running) return; await w.compact(who, o.x! < 0.5 ? 'auto' : 'manual'); compare.add(who); if (s) steps.delete(who); count('压缩'); return `${who} 压缩`
      case 'spend': { const [row] = pickIt(subs())!, back = [1, 2, 4, 30, 200, 400][o.n! % 6]! * MIN; w.readings[lineOf(row)].spent = routeOf(row) === 'go' ? { back: Date.now() + back } : {}
        if (o.x! < 0.7) await refresh()
        count('额度用完'); return `${row} 额度用完${o.x! < 0.7 ? '，并读到' : ''}` }
      case 'restore': { const [row] = pickIt(subs())!; delete w.readings[lineOf(row)].spent; await refresh(); return `${row} 额度恢复并读到` }
      case 'left': { const [row] = pickIt(subs())!; w.readings[lineOf(row)].left = 2 + o.n! % 97; await refresh(); return `${row} 剩 ${2 + o.n! % 97}%` }
      case 'hold reads': { const [row] = pickIt(subs())!; w.readings[lineOf(row)].hold = true; return `${row} 的额度读数卡住` }
      case 'answer reads': await w.answerReads(); return '额度读数返回'
      case 'refresh': await refresh(); return '刷新'
      case 'release': {
        const id = pickIt(KIDS.filter(k => !steps.get(k)?.job.running))
        if (!id) return
        await w.release(id)
        // 多数时候是同一个子任务；有时换一个同名的，它不能领走原账号。
        if (o.x! < 0.3) { created.set(id, (created.get(id) ?? 1) + 1); homes.delete(id) }
        w.child(id, parentOf(id)!, created.get(id) ?? 1); steps.delete(id); count('放掉再派'); return `${id} 放掉再打开`
      }
      case 't3 on': if (marks.unmark || steps.get(T3)?.job.running) return; Object.assign(marks, w.t3(T3)); return '桥接器开始替 T3 发送'
      case 't3 off': { const key = o.x! < 0.5 ? 'unmark' : 'unwatch'; const go = marks[key]; if (!go) return; go(); marks[key] = undefined; if (key === 'unwatch') { marks.unmark?.(); marks.unmark = undefined } else { marks.unwatch?.(); marks.unwatch = undefined } await w.pass(); return '桥接器放手' }
      case 'rebind': {
        const r = rows.get('go')
        if (!r || rows.has('go2')) return
        r.binding++
        Object.assign(r, { rest: 0, unsure: 0, paused: false, recheck: false, broke: undefined })
        for (const [id, h] of homes) if (h.row === 'go') homes.delete(id)
        delete w.told[lineOf('go')]
        backs.delete('go')
        const to = r.binding % 2 ? 'opencode-go-2' : 'opencode-go'
        await w.edit(m => { m.get('go')!.providerRef = to }); count('换绑'); return `go 换绑到 ${to}`
      }
      case 'disable': case 'enable': { const on = o.do === 'enable', q = pickIt(subs().filter(([, r]) => r.enabled !== on)); if (!q) return; q[1].enabled = on; await w.edit(m => { m.get(q[0])!.enabled = on }); return `${q[0]} ${on ? '启用' : '停用'}` }
      case 'fail headers': failNext = true; return '下一笔在请求头处出错'
      case 'edge': {
        const now = w.now(), edges = [...steps.values()].filter(waitingNow).flatMap(q => [[5, '5 秒'], [8, '8 秒'], [120, '120 秒'], [6 * 3_600, '6 小时']].map(([sec, name]) => [q.t0 + Number(sec) * SEC, String(name)] as const))
        for (const [row, r] of rows) if (r.rest) edges.push([r.rest, '冷却结束'], ...row === 'pay' ? [] : [[r.rest + 10 * SEC, '冷却后十秒'] as const])
        for (const [row] of subs()) { const back = w.told[lineOf(row)]?.spent?.back; if (back) edges.push([back - Date.now() + now, '额度重置']) }
        const to = pickIt(edges.filter(([t]) => t - BEAT > now))
        if (!to) return
        await w.pass(to[0] - BEAT - now); look(`跳到 ${to[1]} 前一拍`)
        await w.pass(2 * BEAT); count(`边界 ${to[1]}`)
        return `到 ${to[1]} 后一拍`
      }
    }
    return undefined
  }
  /** ↻ 刷新：歇着的、暂停的立刻重新给机会；读数可能正卡着，不等它。 */
  const refresh = async () => {
    for (const [row, r] of rows) {
      Object.assign(r, { rest: 0, unsure: 0, paused: false, broke: undefined })
      if (row !== 'pay') for (const s of steps.values()) if (s.refused.delete(row) && waitingNow(s)) count('欠费的线刷新以后，等着的可以回去')
    }
    w.rpc({ kind: 'refresh' }).catch(() => {})
    await w.pass()
  }
  w.wire.failHeaders = who => {
    if (!failNext) return false
    failNext = false
    headerFailures++
    count('请求头出错')
    compare.delete(who)
    return true
  }

  try {
    look('开始')
    for (const o of ops) {
      if (fault) return fault
      const did = await act(o)
      if (did === undefined) continue
      look(did)
      if (o.wait) { await w.pass(o.wait); look(`过 ${o.wait} 毫秒`) }
    }
    if (fault) return fault
    // ---- 收场：每个会话的回执和原账号都对得上，然后停止或卸载。
    await w.answerReads()
    look('额度读数返回')
    for (const who of OWNERS) {
      const known = calm, view = await w.panel(who)
      look('读面板')
      const mine = w.posts.filter(p => p.who === who).map(p => endpointOf(rowOf(p.line))), shown = view.receipts.filter(r => r.state !== 'unsent').map(r => r.endpointId)
      if (JSON.stringify(shown) !== JSON.stringify(mine.slice(-shown.length || mine.length))) fail('N7', `${who} 的回执 ${shown.join()}，实际发出 ${mine.join()}`)
      const own = homes.get(who)?.row
      if (pickOf(who) === 'auto' && (own === undefined ? view.preferredEndpoint !== undefined : known.has(own) && view.preferredEndpoint !== endpointOf(own)))
        fail('N7', `${who} 的原账号显示 ${view.preferredEndpoint}，实际是 ${own}`)
    }
    if (fault) return fault
    if (seed % 2) {
      const extra = await w.afterStop()
      if (extra.length) fail('I7', extra.join('；'))
    } else {
      const before = w.admitted.length
      await w.unload()
      for (const p of w.posts) if (p.open) await p.ok()
      await w.pass(7 * HOUR)
      if (w.admitted.length !== before) fail('I7', '卸载后又放行')
      const stuck = w.jobs.filter(j => j.running)
      if (stuck.length) fail('I7', `卸载后还没结束：${stuck.map(j => j.who).join()}`)
    }
    return fault
  } finally {
    await w.close()
    random.mockRestore()
  }
}

/** 删到不能再删：去掉任何一步都不再犯同一条。 */
async function shrink(seed: number, ops: readonly Op[], code: string): Promise<Op[]> {
  let left = [...ops]
  for (let size = Math.ceil(left.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let at = left.length - size; at >= 0; at -= size) {
      const next = [...left.slice(0, at), ...left.slice(at + size)]
      if ((await run(seed, next))?.code === code) left = next
    }
    if (size === 1) break
  }
  for (const [i, o] of left.entries()) if (o.wait) {
    const next = left.with(i, { ...o, wait: 0 })
    if ((await run(seed, next))?.code === code) left = next
  }
  return left
}
/** 单独重放一段操作，返回犯了哪一条和每一步之后的样子。 */
export async function replay(seed: number, ops: readonly Op[]): Promise<string> {
  const trace: string[] = [], fault = await run(seed, ops, trace)
  return `种子 ${seed}，线路 ${JSON.stringify(SHAPES[seed % SHAPES.length])}\n${fault ? `犯 ${fault.code} ${fault.why}` : '没有犯'}\n${trace.join('\n')}\n操作：\n${words(ops)}`
}

describe(`随机不变量（${SEEDS} 个种子，每个 ${STEPS} 步）`, () => {
  it('I1–I7、N1–N11 在每个种子上都成立，而且各种输入都真的走到了', async () => {
    const inputs = watchInputs(), started = performance.now()
    let report = ''
    try {
      for (let seed = FROM; seed < FROM + SEEDS && !report; seed++) {
        const ops = draw(seed)
        try {
          const fault = await run(seed, ops)
          if (fault) report = await replay(seed, await shrink(seed, ops, fault.code))
        } catch (e) { report = `种子 ${seed} 抛错：${(e as Error).stack}` }
      }
    } finally { inputs.stop() }
    const n = inputs.seen.取位次数!, share = Object.entries(inputs.seen).slice(1).map(([k, v]) => `${k} ${(100 * v / n).toFixed(1)}%`)
    console.log(`种子 ${SEEDS}，用时 ${((performance.now() - started) / 1000).toFixed(1)} 秒，取位 ${n} 次\n取位输入占比：${share.join('，')}\n走到的次数：${Object.entries(STATS).map(([k, v]) => `${k} ${v}`).join('，')}`)
    expect(report, report).toBe('')
    if (ONE === undefined && SEEDS >= 200) {
      for (const name of ['官方', '订阅', '断流重做', '工具后的下一步', '压缩', '为原账号排队', '排过队的又失败', '等过原账号以后付费', '放掉再派', '换绑', '请求头出错', '停止', '官方没接单', '没接单以后又去官方', '付过又重做，停下来问他', '欠费的线刷新以后，等着的可以回去',
        '边界 5 秒', '边界 8 秒', '边界 120 秒', '边界 6 小时', '边界 冷却结束', '边界 额度重置']) expect(STATS[name] ?? 0, `没走到：${name}`).toBeGreaterThan(0)
      // 0.5.0 INV-12C 删除 checkpoint-choice（压缩后第一笔）且 INV-04.3 废除 observeWait 付费旁路（T3发送中）。
      const ABOLISHED_INPUTS = new Set(['压缩后第一笔', 'T3发送中'])
      for (const [name, v] of Object.entries(inputs.seen)) if (!ABOLISHED_INPUTS.has(name)) expect(v, `没喂到：${name}`).toBeGreaterThan(0)
    }
  }, 600_000)
})
