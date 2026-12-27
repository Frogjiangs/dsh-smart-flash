/** 用户真实的一天：真实插件入口、本地假上游、模拟时钟，所有事同时发生。
 *
 * 两三个主对话轮流发消息（贴图、插话、停止、停后重发、手选线路、压缩、起标题），六到八个 T3 任务各跑二三十步、各带几个子任务；
 * 两组 Ollama、两三个 Go，官方余额一半种子用 API Key、一半用登录账号。一天里：每分钟限流、一个 Go 的五小时额度用完再恢复、一条线挂
 * 20 分钟、断网 5 分钟、一个账号令牌过期后修好、用户改并发、换分法、关掉再打开一条线、开关官方。对话闲着满四分钟，插件自己去续缓存（保温）。一半种子把这些事挤在 25 分钟里，
 * 三分之一的种子空位特别少、每一步特别长。每一局从周一到周二的随机钟点开始，所以会碰到服务商扣双倍的时段。四成的种子有一个账号连着拒绝两到四小时（额度接口却说一切正常），其中一半那一家只有这一个账号。
 * 四分之一的种子有一家不收长对话：攒到十几步就回一句什么都没说的 400，往后句句被拒，压缩以后才又收。
 *
 * 每一步多长、哪一次会失败、哪一刻出什么事，只由种子决定，和插件怎么选无关，所以两个版本碰到的是同一天。
 * 判断只用假上游自己知道的事实。插件自己定的退避和重读额度外面看不见：一条线最近出过事，要过了 `UNSURE` 才算“肯定能用”。 */
import { vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { MIN, NOW, OLD, SEC, groupOf, world, type Job, type LineId, type Pick, type Post } from './seat-decision-rig.ts'

const hash = (...xs: (string | number)[]) => {
  let h = 2166136261
  for (const c of xs.join('|')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995)
  return (h ^ (h >>> 15)) >>> 0
}
const rnd = (...xs: (string | number)[]) => hash(...xs) / 4294967296
/** `SF_DAY_REBOOT=1`：半天时 DSH 退出一次（一半的种子是突然断掉），20 秒后再打开，没做完的对话接着干。放了 tests/old 就前半天跑那一版，打开时换成这棵树自己的：装机就是这样。 */
const REBOOT = process.env.SF_DAY_REBOOT === '1'
const between = (a: number, b: number, r: number) => Math.round(a + (b - a) * r)
/** 插件自己定的退避最多 60 秒、上下浮动两成，额度最多一分钟后重读一次。 */
const UNSURE = 75 * SEC
/** 有空位时最多让一个任务等多久：等自己的原账号最多两分钟（定好的规则），没有原账号的最多等 8 秒的“上一步那条线”。各留几秒。 */
const HUNGRY = { home: 125 * SEC, none: 12 * SEC }
/** 这次请求里有线没动静，插件 1、2、4……分钟后会再问它，那一刻重新排队，等自己账号的两分钟也重新数（step.ts 的 silentUntil）。 */
const requeued = (quiet: number) => quiet ? MIN * 2 ** (quiet - 1) : 0
/** `SF_DAY_SLOW=go:2`：这一家同样长的回答要两倍时间，其余照旧；插件量得到快慢，按理会把有人等着的往快的那家送。写 `go2:4` 就只慢那一个账号。 */
const SLOW = new Map((process.env.SF_DAY_SLOW ?? '').split(',').filter(Boolean).map(x => { const [who, by] = x.split(':'); return [who!, Number(by)] as const }))
/** 官方当场回这几种，就是没接单、没扣钱：这一步后来还可以再去一次。断网、断在半路、流里夹着错误字样，都证明不了没扣，照旧算付过。 */
const NOT_TAKEN: ReadonlySet<number> = new Set([401, 402, 403, 404, 429, 503])

/** 服务商按两倍扣额度的钟点（世界时，周一到周五）：模拟自己的一份，不问产品。 */
const DOUBLE: Record<string, [number, number][]> = { go: [[1, 4], [6, 10]], ol: [[12, 18]] }
const doubled = (l: LineId) => { const d = new Date(), h = d.getUTCHours(); return d.getUTCDay() % 6 > 0 && (DOUBLE[l.replace(/\d$/, '')] ?? []).some(([a, b]) => h >= a && h < b) }

type Kind = '主对话' | 'T3' | '子任务'
type Actor = { who: string; kind: Kind; parent?: string; turn: number; step: number; steps: number; pick: Pick; image?: boolean; job?: Job }
type Info = {
  a: Actor; key: string; fresh: boolean; image: boolean; aux?: string; last: boolean; from: number
  /** 这一步第几次发出（失败、重发都接着数），等待的时间都花在哪，各条线失败了几次（断流重做也接着数），哪一刻在哪条线上没动静。 */
  step: { tries: number; why: Record<string, number>; failed: Map<LineId, number>; mute?: Map<LineId, number> }
  /** 这一次请求里各条线失败了几次。 */
  failed: Map<LineId, number>; /** 这一次请求里，哪一家说过“请求有误”。 */ no?: string; quiet: number; since: number; stopped?: number; /** DSH 退出打断的。 */ quit?: true; posts: (Post & { said: string; outcome?: string })[]; dear?: 'yes' | 'vain'; idle?: number; back?: number; hungry?: true
}
type Acct = { line: LineId; limit: number; enabled: boolean; rpm: number; hits: number[]; bad: boolean; unsureUntil: number; freeSince?: number }
/** `key` 是哪一条消息：同一个种子里两个版本可以逐条对。 */
export type Wait = { kind: string; ms: number; key: string }
/** 等得最久的几条，主对话和任务各十条：`could` 是扣掉断网、没路可走、等人再发以后，本来可以不等的；`why` 是时间花在哪（毫秒）。 */
export type Long = Wait & { could: number; sends: number; why: Record<string, number>; gaveUp?: true }
/** 主对话一份账，任务（T3 和子任务）一份账：两版同一编号相减，比的就是这些。 */
export type Tally = {
  steps: number; could: number; lost: number; paid: number; requests: number; posts: number
  /** 答成的每一笔从发出到答完，合计毫秒和笔数。只有给某一家设了慢几倍时，两版才会不同。 */
  model: number; answers: number
  /** 答成的里头，那一刻正扣双倍的几笔；其中又有几笔，别家不扣双倍的正空着两个以上位子。 */
  dear: number; dearInVain: number
  /** 同一个对话前后两步一共几对，换了账号的按原因数；压缩后答上的第一笔另计。 */
  pairs: number; moved: Record<string, number>; compacted: number; movedAfterCompact: number
}
export type Day = {
  seed: number; tight: boolean; faults: Record<string, { n: number; first: string }>
  requests: number; posts: number; steps: number; paid: number; paidWhy: Record<string, number>
  failed: Record<string, number>; texts: Record<string, number>; lost: number
  waits: Wait[]; longest: Long[]; tasks: number[];
  by: Record<'主对话' | '任务', Tally>
  /** 插件在一次请求里自己最多发了几次。 */
  most: number
  endMs: number; happened: Record<string, number>; checks: Record<string, number>; timers: { idle: number; unloaded: number }
}

export async function busyDay(seed: number, o: { trace?: (line: string) => void; judgeStatus?: boolean } = {}): Promise<Day> {
  const R = (...xs: (string | number)[]) => rnd(seed, ...xs)
  const random = (() => { let n = 0; return vi.spyOn(Math, 'random').mockImplementation(() => R('产品自己的随机数', n++)) })()
  /** 只用会自己过去的两种拒绝：401、403 插件会停用那条线，等用户改好再点刷新，那是下面的“令牌过期”。 */
  const strike = R('strike') < 0.4 ? { line: (['ol', 'ol2', 'go', 'go2'] as const)[hash(seed, 'strike', 'line') % 4]!, from: between(5 * MIN, 40 * MIN, R('strike', 'at')), ms: between(120 * MIN, 240 * MIN, R('strike', 'ms')),
    how: ([[429, 'too many requests'], [500, 'internal error']] as const)[hash(seed, 'strike', 'how') % 2]!, alone: R('strike', 'alone') < 0.5 } : undefined
  /** 有一家不收长对话：Command Code 就是这样（CommandCodeAI/command-code#976），别的对话在它那里一切正常。 */
  const picky = R('picky') < 0.25 ? { family: R('picky', 'family') < 0.5 ? 'ol' : 'go', steps: between(8, 20, R('picky', 'steps')) } : undefined
  const subs = (['ol', 'ol2', 'go', 'go2', ...R('go3') < 0.5 ? ['go3'] as const : []] as LineId[]).filter(l => !strike?.alone || l === strike.line || l.slice(0, 2) !== strike.line.slice(0, 2))
  const lines: Partial<Record<LineId, number>> = { pay: 1 + hash(seed, 'pay') % 3 }
  /** 三分之一的种子特别挤：每个账号少一个空位，每一步长一倍半。 */
  const tight = R('tight') < 1 / 3
  for (const l of subs) lines[l] = l.startsWith('ol') ? 2 + (tight ? 0 : hash(seed, l) % 2) : 1 + (tight ? 0 : hash(seed, l) % 2)
  const login = seed % 2 === 1
  const setup: Parameters<typeof world>[0] = { lines, login, images: true, watchdogs: true, left: Object.fromEntries(subs.map(l => [l, 10 + hash(seed, l, 'left') % 85])) }
  if (REBOOT && OLD) setup.plugin = OLD
  const w = await world(setup)
  // 从随机的钟点开始；钟拨过去以后重读一次额度。
  vi.setSystemTime(Date.now() + between(0, 24 * 60 * MIN, R('几点开始')))
  await w.rpc({ kind: 'refresh' })
  // 配线路时台子不走时间，读额度得当场答；从这里起才像真的那样要一会儿。
  setup.readMs = 150
  const run = w.drive()
  w.zero()
  /** DSH 关着的那一会儿：谁都发不出话，设置改不了，面板也没有，都等它打开。 */
  let closed: Promise<void> | undefined
  const up = async () => { while (closed) await closed }
  for (const k of ['pick', 'compact', 'release', 'edit', 'rpc', 'switchOfficial', 'panel'] as const) {
    const real = w[k] as (...a: unknown[]) => Promise<unknown>
    Object.assign(w, { [k]: async (...a: unknown[]) => { await up(); return real(...a) } })
  }
  const marks = new Map<string, ReturnType<typeof w.t3>>()
  const now = w.now
  const blank = (): Tally => ({ model: 0, answers: 0, dear: 0, dearInVain: 0, steps: 0, could: 0, lost: 0, paid: 0, requests: 0, posts: 0, pairs: 0, moved: {}, compacted: 0, movedAfterCompact: 0 })
  const day: Day = { seed, tight, faults: {}, requests: 0, posts: 0, steps: 0, paid: 0, paidWhy: {}, failed: {}, texts: {}, lost: 0, waits: [], longest: [], tasks: [], most: 0,
    by: { 主对话: blank(), 任务: blank() }, endMs: 0, happened: {}, checks: {}, timers: { idle: 0, unloaded: 0 } }
  const add = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n }
  const tally = (a: Actor) => day.by[a.kind === '主对话' ? '主对话' : '任务']
  const clock = (ms: number) => `${Math.floor(ms / MIN)}:${((ms % MIN) / SEC).toFixed(1).padStart(4, '0')}`
  const say = (line: string) => o.trace?.(`${clock(now()).padStart(8)}  ${line}`)
  const fault = (code: string, why: string) => {
    const f = day.faults[code] ??= { n: 0, first: `${clock(now())} ${why}` }
    f.n++
    say(`!! ${code} ${why}`)
  }
  const checked = (name: string) => add(day.checks, name)

  // ------------------------------------------------------------------ 上游的真实情况
  const accts = Object.fromEntries((['pay', ...subs] as LineId[]).map(l => [l, { line: l, limit: lines[l]!, enabled: true, rpm: 5 + hash(seed, l, 'rpm') % 6, hits: [], bad: false, unsureUntil: 0 }])) as unknown as Record<LineId, Acct>
  const all = Object.values(accts), subAccts = all.filter(a => a.line !== 'pay')
  let down = false, hung: LineId | undefined, official = true, burst: LineId | undefined
  const openOn = (l: LineId) => w.posts.reduce((n, p) => n + +(p.open && p.line === l), 0)
  let live: Post[] = []
  const busy = (l: LineId) => live.reduce((n, p) => n + +(p.open && p.line === l), 0)
  const refusing = (l: LineId) => strike?.line === l && now() >= strike.from && now() < strike.from + strike.ms
  const usable = (a: Acct) => a.enabled && !a.bad && !refusing(a.line) && !down && hung !== a.line && burst !== a.line && !w.readings[a.line].spent && now() >= a.unsureUntil
  const free = (a: Acct) => usable(a) ? Math.max(0, a.limit - busy(a.line)) : 0
  /** 他的对话五分钟内用过的账号，上限两个以上就给他留一个位子（choose.ts 的 softReserved）：任务等在旁边是定好的，不算挨饿。 */
  const his = new Map<LineId, number>()
  const seatsFor = (kind: Kind, a: Acct) => kind !== '主对话' && a.limit >= 2 && now() - (his.get(a.line) ?? -Infinity) <= 5 * MIN + 3 * SEC ? Math.min(free(a), Math.max(0, a.limit - 1 - busy(a.line))) : free(a)
  /** 每次有变化都看一遍：哪条线从几时起一直肯定有空位。 */
  const touch = () => {
    live = live.filter(p => p.open)
    for (const a of all) if (free(a) > 0) a.freeSince ??= now(); else a.freeSince = undefined
  }
  const unsure = (l: LineId, ms = UNSURE) => { const a = accts[l]; a.unsureUntil = Math.max(a.unsureUntil, now() + ms) }
  const all_unsure = () => { for (const a of all) unsure(a.line) }

  const infos = new Map<Job, Info>(), starting = new Map<string, Info>(), open = new Set<Job>()
  const homes = new Map<string, LineId>()
  /** 每个对话从开头或上次压缩起答成了几步。 */
  const grown = new Map<string, number>()
  const tooLong = (i: Info, l: LineId) => picky !== undefined && l.startsWith(picky.family) && i.aux !== 'session-title' && (grown.get(i.a.who) ?? 0) >= picky.steps
  /** 这一次请求里，那一家说过“请求有误”：它的几个账号都不用再问，对这次请求就不算有空位。 */
  const out = (i: Info, l: LineId) => i.no !== undefined && l.startsWith(i.no)
  const seesImage = (l: LineId) => l.startsWith('go')
  const allows = (pick: Pick, l: LineId) => pick === 'auto' || (pick === 'official' ? l === 'pay' : pick === 'go' ? l.startsWith('go') : l.startsWith('ol'))
  const pickOf = (a: Actor): Pick => a.pick
  /** 这一次请求此刻能用哪些订阅线：手选了哪家就只用哪家；那家说了“请求有误”，就轮到别家。 */
  const may = (i: Info, l: LineId) => !out(i, l) && (i.no !== undefined || allows(pickOf(i.a), l))
  const infoOf = (job: Job): Info => {
    let i = infos.get(job)
    if (!i) { i = starting.get(`${job.who}|${job.purpose ?? ''}`)!; infos.set(job, i); if (job.running) open.add(job) }
    return i
  }

  /** 一条线此刻的真实情况。 */
  const stateOf = (a: Acct): string => !a.enabled ? '关着' : a.bad ? '令牌坏了' : w.readings[a.line].spent ? '额度用完' : hung === a.line ? '挂着' : refusing(a.line) ? '一直拒绝' : burst === a.line ? '一直报错'
    : now() < a.unsureUntil ? '刚出过错' : busy(a.line) >= a.limit ? '满着' : '有空位'
  /** 这条消息此刻为什么还没发出去。 */
  const stuck = (i: Info): string => {
    if (down) return '断网'
    // 官方开着时，自动的主对话和 T3 也能走它；子任务从来只用订阅。
    const pick = pickOf(i.a), mine = all.filter(a => a.line !== 'pay' ? may(i, a.line) : official && i.no === undefined && (pick === 'official' || (pick === 'auto' && i.a.kind !== '子任务')))
    const open = mine.filter(a => stateOf(a) === '有空位'), subs = open.filter(a => a.line !== 'pay'), kept = i.a.kind !== '主对话' && subs.reduce((n, a) => n + seatsFor(i.a.kind, a), 0) < 2
    if (subs.length && !kept) return subs.some(a => i.failed.has(a.line)) ? '有空位，但它刚在那条线上失败过' : subs.some(a => homes.get(i.a.who) === a.line) ? '原账号有空位' : '别的账号有空位，在等原账号'
    if (open.length) return open.length > subs.length ? '官方有空位，没走' : '只剩一个空位，留给用户'
    const states = [...new Set(mine.map(stateOf))].filter(s => s !== '关着').sort(), rest = states.filter(s => s !== '满着').join('、')
    return states.includes('满着') ? rest ? `能用的都满，其余${rest}` : '都满着' : `一条都用不了：${rest || '都关着'}`
  }
  const last = new Map<string, { post: Post & { outcome?: string }; step: Info['step'] }>(), compacted = new Map<string, LineId>()
  /** 和这个对话上一步的最后一笔比：换没换账号，为什么。同一步里失败重试不算；压缩后的等答上了再算（见 end）。 */
  const compareToLast = (p: Post, i: Info) => {
    const { a } = i, before = last.get(a.who), t = tally(a)
    last.set(a.who, { post: p, step: i.step })
    if (!before || before.step === i.step || compacted.has(a.who)) return
    t.pairs++
    const { post } = before, old = accts[post.line], state = stateOf(old)
    if (post.line === p.line) return
    const why = post.paid ? '从官方回到订阅' : !allows(pickOf(a), post.line) ? '用户手选了别家' : i.image && !seesImage(post.line) ? '贴了图，原账号看不了' : post.outcome !== 'ok' && post.outcome !== 'gone' ? '上一步没成'
      : state !== '有空位' && state !== '满着' ? '原账号用不了' : old.freeSince === undefined || now() - old.freeSince < SEC ? '原账号满着'
      : p.paid && a.kind !== '主对话' && subAccts.reduce((n, x) => n + free(x), 0) < 2 ? '只剩留给用户的空位' : '原账号有空位也换了'
    add(t.moved, why)
    say(`-- ${a.who} 换账号 ${post.line} → ${p.line}：${why}`)
  }

  /** 插件自己说的每个账号：在途、上限、状态。 */
  const seenBy = () => closed ? 'DSH 关着' : w.project('panel').accounts!.map(x => `${x.group} ${x.inFlight}/${x.limit} ${x.status ? `${x.status.kind}${x.status.until ? `到 ${clock(x.status.until - Date.now() + now())}` : ''}` : x.usable ? '能用' : '不能用'}`).join('、')
  /** 每发出一笔就看：上限、付费的理由、先后、停了还发、答过又发。 */
  const posted = (p: Post, i: Info) => {
    const t = now(), a = accts[p.line], who = `${i.a.who} ${i.key}`
    day.posts++
    checked('发出一笔')
    if (!p.warm) { day.most = Math.max(day.most, i.posts.length + 1); tally(i.a).posts++ }
    if (!i.aux) compareToLast(p, i)
    i.dear = !doubled(p.line) ? undefined : subAccts.filter(x => !doubled(x.line) && allows(pickOf(i.a), x.line)).reduce((n, x) => n + free(x), 0) >= 2 ? 'vain' : 'yes'
    if (busy(p.line) > a.limit) fault('超过上限', `${p.line} 在途 ${busy(p.line)}，上限 ${a.limit}（${who}）`)
    if (!a.enabled) fault('发到关掉的线', `${who} → ${p.line}`)
    if (i.stopped !== undefined) fault('停了还发', `${who} 在 ${clock(i.stopped)} 停止，又发到 ${p.line}`)
    if (i.posts.some(x => x.outcome === 'ok')) fault('答过又发', `${who} 已经答完，又发到 ${p.line}`)
    if (i.posts.some(x => x.open)) fault('同一步两笔在途', `${who} → ${p.line}`)
    if (out(i, p.line)) fault('说过请求有误，又去问那一家', `${who} → ${p.line}`)
    // 刚失败、还没重新排上队的那一小会儿不算在问：排上了，保温自己就让开。
    const asking = (j: Job) => { const x = infoOf(j); return x.posts.some(y => y.open) || t - x.since > SEC }
    if (p.warm ? [...open].some(j => j.who === p.who && j.purpose === undefined && j.running && asking(j)) : !i.aux && live.some(x => x.warm && x.open && x.who === p.who)) fault('对话正在问，还在给它保温', `${who} → ${p.line}`)
    if (p.paid) {
      day.paid++
      tally(i.a).paid++
      const no = (why: string) => { fault('不该付费', `${who} ${why}；${all.map(x => `${x.line} ${busy(x.line)}/${x.limit}${usable(x) ? '' : '×'}`).join(' ')}；面板 ${seenBy()}`) }
      if (!official) no('官方关着')
      else if (i.aux) no(`辅助请求 ${i.aux}`)
      else if (pickOf(i.a) === 'official') add(day.paidWhy, '用户手选了官方')
      else if (i.no) no('一家订阅说请求有误，就转去付费')
      else {
        const spare = subAccts.filter(x => allows(pickOf(i.a), x.line) && x.freeSince !== undefined && t - x.freeSince >= SEC)
        // 一条线刚好没了，等它的几条会在同一刻一起散开：别的请求这一刻已经领走、还没发到上游的位子不算空。插件报的在途数另有 compare 核对。
        const unclaimed = (x: Acct) => Math.min(free(x), x.limit - (w.project('panel').accounts!.find(y => y.group === groupOf(x.line))?.inFlight ?? 0))
        const twice = spare.filter(x => (i.step.failed.get(x.line) ?? 0) < 2 && unclaimed(x) > 0), seats = twice.reduce((n, x) => n + unclaimed(x), 0)
        const working = subAccts.filter(usable)
        // 假上游拿不准的那几条，听插件自己的：它要是也认为还有空位，这一笔就说不过去。
        const own = w.project('panel').accounts!.filter(x => {
          const l = subs.find(y => groupOf(y) === x.group)
          return l !== undefined && x.usable && x.inFlight < x.limit && allows(pickOf(i.a), l) && (i.step.failed.get(l) ?? 0) < 2
            // 刚在它那里没动静的这一步，60 秒内不再去撞它（step.ts 的 silentRestMs）：对这一步，它不算有空位。
            && now() - (i.step.mute?.get(l) ?? -Infinity) >= 60 * SEC
        })
        const seen = own.reduce((n, x) => n + x.limit - x.inFlight, 0)
        const held = live.filter(x => x.warm && x.open && allows(pickOf(i.a), x.line) && usable(accts[x.line]) && t - x.ms > SEC && !i.step.failed.has(x.line))
        if (held.length && (i.a.kind === '主对话' || seats + held.length >= 2)) no(`保温还占着 ${held.map(x => x.line).join()}`)
        if (seen >= (i.a.kind === '主对话' ? 1 : 2)) no(`插件自己的面板还写着 ${own.map(x => `${x.group} ${x.inFlight}/${x.limit}`).join()}`)
        if (!spare.length) add(day.paidWhy, `${working.length ? working.length < subAccts.filter(x => x.enabled).length ? '能用的订阅都满，其余在歇或出事' : '订阅全满' : '没有一条订阅肯定能用'}（${i.a.kind}）`)
        else if (!twice.length) add(day.paidWhy, `空着的那条刚被领走，或这一步已在那里失败两次（${i.a.kind}）`)
        else if (i.a.kind !== '主对话' && seats < 2) add(day.paidWhy, `最后一个空位留给用户（${i.a.kind}）`)
        else no(`还有订阅空位 ${twice.map(x => x.line).join()}`)
      }
      const step = i.step as { paid?: number }
      if (step.paid) fault('同一步付两次', who)
      step.paid = (step.paid ?? 0) + 1
    }
    // 用户自己的消息先轮到：后来的任务拿走了它也能用的位子。
    if (i.a.kind !== '主对话' && !p.paid && !i.aux) for (const j of open) {
      const u = infoOf(j)
      if (u.a.kind !== '主对话' || u.aux || !j.running || u.stopped !== undefined || u.from >= i.from || u.posts.some(x => x.open || x.outcome === 'ok') || t - u.since < 3 * SEC) continue
      checked('任务发出时有更早的用户消息在等')
      const own = homes.get(u.a.who)
      if (!may(u, p.line) || u.failed.has(p.line) || (own !== undefined && own !== p.line && accts[own].enabled && t - u.since < 2 * MIN + SEC + requeued(u.quiet))) continue
      fault('任务插了用户的队', `${u.a.who} 从 ${clock(u.from)} 等着，${who} 在 ${clock(i.from)} 才来，却先拿到 ${p.line}`)
    }
  }

  // ------------------------------------------------------------------ 假上游
  const zeroUsage = { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } as StreamChunk
  const bad = (failure: object) => ({ type: 'finish', reason: { kind: 'error', failure } }) as StreamChunk
  /** 缓存保温：对话闲着时插件自己去要一个字，没有哪次请求在等它。假上游照常对它，判断只多两条：对话正在问就不许有，有人等这个位子就得马上让开。 */
  let warmed = 0
  const warming = (who: string): Info => ({ a: actor(who, '子任务'), key: `保温${warmed++}`, fresh: false, image: false, aux: 'cache-warm', last: true, from: now(), since: now(), step: { tries: 0, why: {}, failed: new Map() }, failed: new Map(), quiet: 0, posts: [] })
  w.wire.serve = async function* (post: Post, req: GenerateOptions): AsyncGenerator<StreamChunk> {
    const i = post.warm ? warming(post.who) : infoOf(post.job!), a = accts[post.line], n = i.step.tries++, mine = Object.assign(post, { said: '', outcome: undefined as string | undefined })
    live.push(post)
    posted(post, i)
    const mark = () => { if (i.a.kind === '主对话' && !i.aux && !post.paid) his.set(post.line, now()) }
    mark()
    i.posts.push(mine)
    touch()
    say(`${i.a.who} ${i.key} → ${post.line}${post.paid ? ' 付费' : ''}（等了 ${((now() - i.since) / SEC).toFixed(1)} 秒）`)
    const end = (how: string) => {
      mine.outcome = how
      post.open = false
      if (how === 'ok') mark()
      if (how.startsWith('没动静')) { i.quiet++; (i.step.mute ??= new Map()).set(post.line, now()) }
      const home = compacted.get(i.a.who)
      if (how === 'ok' && i.no) add(day.happened, '一家说请求有误，另一家答上了')
      if (how === 'ok' && !i.aux) {
        const t = tally(i.a)
        grown.set(i.a.who, (grown.get(i.a.who) ?? 0) + 1)
        t.model += now() - post.ms
        t.answers++
        if (i.dear) { t.dear++; t.dearInVain += +(i.dear === 'vain') }
      }
      if (how === 'ok' && !i.aux && home !== undefined) { compacted.delete(i.a.who); tally(i.a).compacted++; tally(i.a).movedAfterCompact += +(home !== post.line) }
      if (how !== 'ok') add(i.step.why, how.startsWith('没动静') ? '发出去没动静' : '发出去没成', now() - post.ms)
      if (how !== 'ok' && how !== 'gone') { for (const f of [i.failed, i.step.failed]) f.set(post.line, (f.get(post.line) ?? 0) + 1); i.since = now(); i.idle = undefined }
      say(`${i.a.who} ${i.key} 在 ${post.line}：${how}`)
      if (post.warm) add(day.happened, `保温：${how.replace(/ [\d.]+ 秒$/, '')}`)
      touch()
    }
    const sleep = (ms: number) => new Promise<boolean>(resolve => {
      if (req.signal?.aborted) return resolve(false)
      const off = () => { clearTimeout(t); resolve(false) }, t = setTimeout(() => { req.signal?.removeEventListener('abort', off); resolve(true) }, ms)
      req.signal?.addEventListener('abort', off, { once: true })
    })
    const gone = () => {
      if (i.stopped === undefined && !post.warm) unsure(post.line)
      end(post.warm ? '让开了' : i.stopped === undefined ? '没动静，插件自己掐断' : 'gone')
      return { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stopped' } } } as StreamChunk
    }
    const refuse = (status: number, message: string, after?: number) => {
      const step = i.step as { paid?: number }
      if (post.paid && step.paid && NOT_TAKEN.has(status)) step.paid--
      unsure(post.line, Math.max(UNSURE, (after ?? 0) + 15 * SEC))
      end(`${status} ${message}${after ? ` ${after / SEC} 秒` : ''}`)
      return bad({ code: 'HTTP_ERROR', status, message, ...after ? { providerRetryAfterMs: after } : {} })
    }
    const lost = () => { unsure(post.line); end('连不上'); return bad({ code: 'TRANSPORT', message: 'Connection error.: connect ECONNREFUSED' }) }
    if (!await sleep(down ? 200 : 350)) return yield gone()
    if (down) { yield zeroUsage; return yield lost() }
    if (hung === post.line) { await sleep(24 * 60 * MIN); return yield gone() }
    if (a.bad) return yield refuse(401, 'invalid api key')
    const spent = w.readings[post.line].spent
    if (spent) return yield refuse(429, 'usage limit reached', spent.back === undefined ? undefined : Math.max(SEC, spent.back - Date.now()))
    if (refusing(post.line)) { add(day.happened, '连着拒绝的账号拒了几笔'); return yield refuse(strike!.how[0], strike!.how[1]) }
    a.hits = a.hits.filter(t => t > now() - MIN)
    if (a.line !== 'pay' && a.hits.length >= a.rpm) { add(day.happened, '每分钟限流'); return yield refuse(429, 'rate limit', R(i.key, i.a.who, n, 'after') < 0.7 ? a.hits[0]! + MIN - now() + SEC : undefined) }
    a.hits.push(now())
    if (tooLong(i, post.line)) {
      i.no = picky!.family
      add(day.happened, `不收长对话的那家拒了几笔${post.warm ? '保温' : ''}`)
      end('400 请求有误')
      return yield bad({ code: 'INVALID_REQUEST', status: 400, message: '400: {"message":"invalid request error trace_id: 0f","type":"invalid_request_error"}' })
    }
    const dice = n > 3 ? 1 : R(i.a.who, i.key, n, 'luck')
    if (burst === post.line || dice < 0.012) return yield refuse(503, 'upstream busy')
    const slow = SLOW.get(post.line) ?? SLOW.get(post.line.replace(/\d$/, '')) ?? 1
    const first = between(300, 3_500, R(i.a.who, i.key, 'first')) * slow, length = post.warm ? 0 : Math.round(4 * SEC * 35 ** R(i.a.who, i.key, 'length')) * (i.aux ? 0.3 : tight ? 2.5 : 1) * slow, cutAt = dice < 0.022 ? first + length * 0.4 : Infinity
    if (!await sleep(first)) return yield gone()
    const word = (text: string) => { mine.said += text; return { type: 'text-delta', index: 0, text } as StreamChunk }
    yield { type: 'block-start', index: 0, blockType: 'text' } as StreamChunk
    yield word(`答${post.n}`)
    for (let past = 0; past < length;) {
      if (down || past >= cutAt) { if (!down) unsure(post.line); end('断流'); return yield bad({ code: 'ECONNRESET', message: 'ECONNRESET' }) }
      if (hung === post.line) { await sleep(24 * 60 * MIN); return yield gone() }
      const bit = Math.min(12 * SEC, length - past)
      if (!await sleep(bit)) return yield gone()
      past += bit
      yield word('。')
    }
    if (!i.aux && post.line !== 'pay') homes.set(i.a.who, post.line)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: mine.said } } as StreamChunk
    yield { type: 'usage', usage: { inputTokens: 20_000, outputTokens: Math.round(length / slow / 20) } } as StreamChunk
    end('ok')
    yield { type: 'finish', reason: { kind: i.last ? 'stop' : 'tool-calls' } } as StreamChunk
  }

  // ------------------------------------------------------------------ 人和任务
  const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
  const PNG = { type: 'image', attachment: { attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', bytes: 68, width: 800, height: 600, name: 'a.png' } }
  type How = 'say' | 'auto' | 'next' | 'redo' | 'resume'
  /** 真实的对话一开头就是上万字的说明和文件；三千字以下的插件不保温。开头和压缩之后的第一句给足。 */
  const LONG = [{ type: 'text', text: '照着这份说明做。'.repeat(500) }], isLong = (m: unknown) => (m as { content?: unknown }).content instanceof Array && ((m as { content: { text?: string }[] }).content[0]?.text?.length ?? 0) > 3_000
  const ask = async (a: Actor, how: How, step: Info['step'], aux?: string): Promise<Info & { job: Job }> => {
    await up()
    const i: Info = { a, key: aux ?? `${a.turn}.${a.step}`, fresh: how === 'say', image: how === 'say' && a.image === true, ...aux ? { aux } : {}, last: aux !== undefined || a.step === a.steps - 1, from: now(), since: now(), step, failed: new Map(), quiet: 0, posts: [] }
    starting.set(`${a.who}|${aux ?? ''}`, i)
    if (!aux) say(`${a.who} ${i.key} 开口（${how}${a.pick === 'auto' ? '' : `，手选 ${a.pick}`}）`)
    day.requests++
    tally(a).requests++
    let job: Job
    if (aux) job = await w.aux(a.who, aux)
    else if (how === 'say' || how === 'auto') {
      const m = w.message(how === 'say' ? 'user' : 'agent-message'), { history } = w.talk(a.who)
      job = await w.ask(a.who, [...history, { ...m, content: [...history.some(isLong) ? m.content : LONG, ...how === 'say' && a.image ? [PNG] : []] }])
    } else job = how === 'next' ? await w.next(a.who) : how === 'resume' ? await w.resume(a.who) : await w.redo(a.who)
    infoOf(job)
    if (!aux) a.job = job
    await job.done
    open.delete(job)
    i.idle = undefined
    // ---- 这一次请求怎么结束的
    const good = i.posts.filter(p => p.outcome === 'ok'), final = i.posts.at(-1), name = `${a.who} ${i.key}`
    checked('一次请求结束')
    if (good.length > 1) fault('答了两次', name)
    const well = job.end === 'stop' || job.end === 'tool-calls'
    if (well && good.length !== 1) fault('没有上游答复却算答完', name)
    if (!well && good.length && i.stopped === undefined) fault('答完了却报错', `${name}：${job.code} ${job.text}`)
    if (well && job.said !== final?.said) fault('回答的字不对', `${name}：看到“${job.said}”，上游说“${final?.said}”`)
    if (job.end === undefined || job.end === 'thrown') fault('抛错', `${name}：${job.text}`)
    if (i.stopped !== undefined && now() - i.stopped > 1_500) fault('停不下来', `${name} 停了 ${now() - i.stopped} 毫秒才结束`)
    return Object.assign(i, { job })
  }
  /** 一步做到有结果。失败照 DSH 和人的习惯来：断流由 DSH 半秒后重做两次，其余 30 秒（任务 60 秒）后再说一遍。 */
  const doStep = async (a: Actor, how: 'say' | 'auto' | 'next'): Promise<'ok' | 'stopped' | 'lost'> => {
    let asked = now()
    const step: Info['step'] = { tries: 0, why: {}, failed: new Map() }
    const waited = (ms: number, gaveUp?: true): Wait => {
      const wait = { kind: `${a.kind}${a.step ? '下一步' : '第一步'}`, ms, key: `${a.who} ${a.turn}.${a.step}` }
      const hopeless = Object.entries(step.why).reduce((n, [k, t]) => n + (k === '断网' || k === '报错后等人再发' || k.startsWith('一条都用不了') ? t : 0), 0), could = Math.max(0, ms - hopeless), main = a.kind === '主对话'
      tally(a).steps++
      tally(a).could += could
      const mine = [...day.longest.filter(l => l.kind.startsWith('主对话') === main), { ...wait, could, sends: step.tries, why: step.why, ...gaveUp ? { gaveUp } : {} }].sort((x, y) => y.could - x.could).slice(0, 10)
      day.longest = [...day.longest.filter(l => l.kind.startsWith('主对话') !== main), ...mine]
      return wait
    }
    day.steps++
    let redo = 0, next: How = how
    for (let round = 0; round < 40;) {
      const { job, stopped, quit, posts } = await ask(a, next, step)
      if (job.end === 'stop' || job.end === 'tool-calls') {
        day.waits.push(waited(posts.at(-1)!.ms - asked))
        return 'ok'
      }
      // DSH 一打开就接着干。续上的那条是新消息，算新的一步（和他停掉再发一样，官方可以再付一笔）；等了多久从打开算起。
      if (quit) { await up(); next = 'resume'; redo = 0; asked = now(); Object.assign(step, { why: {}, paid: undefined }); continue }
      if (stopped !== undefined) return 'stopped'
      if (job.code === 'SMART_FLASH_LIVE_BROKEN' && redo < 2) { redo++; next = 'redo'; await sleep(500); continue }
      add(day.failed, a.kind)
      add(day.texts, `${a.kind}：${(job.text ?? '').replace(/\d+/g, 'N').slice(0, 90)}`)
      say(`${a.who} ${a.turn}.${a.step} 失败：${job.text}`)
      round++
      redo = 0
      Object.assign(step, { paid: undefined })
      const pause = a.kind === '主对话' ? 30 * SEC : MIN
      add(step.why, '报错后等人再发', pause)
      await sleep(pause)
      next = a.kind === '主对话' ? 'say' : 'auto'
    }
    day.lost++
    tally(a).lost++
    waited(now() - asked, true)
    return 'lost'
  }
  const turn = async (a: Actor, first: 'say' | 'auto', steps: number, between_: (step: number) => Promise<unknown> = async () => {}) => {
    a.steps = steps
    for (a.step = 0; a.step < steps; a.step++) {
      const end = await doStep(a, a.step === 0 ? first : a.kind === '主对话' && R(a.who, a.turn, a.step, '插话') < 0.08 ? (add(day.happened, '插话'), 'say') : 'next')
      if (end !== 'ok') return end
      if (a.step < steps - 1) { await between_(a.step); await sleep(between(200, 12 * SEC, R(a.who, a.turn, a.step, 'tool'))) }
    }
    return 'ok' as const
  }
  const actor = (who: string, kind: Kind, parent?: string): Actor => ({ who, kind, ...parent ? { parent } : {}, turn: 0, step: 0, steps: 1, pick: 'auto' })
  const OPEN_MS = 170 * MIN
  const main = async (a: Actor) => {
    await sleep(between(0, 5 * MIN, R(a.who, 'start')))
    for (a.turn = 0; now() < OPEN_MS; a.turn++) {
      const t = (what: string) => R(a.who, a.turn, what)
      a.image = t('image') < 0.12
      if (a.image) add(day.happened, '贴图')
      if (t('pick') < 0.08) {
        const value: Pick = t('which') < 0.15 && official ? 'official' : t('which') < 0.6 ? 'go' : 'ollama'
        try { await w.pick(a.who, value); a.pick = value; add(day.happened, '手选') } catch { /* 官方刚关 */ }
      }
      if (a.turn === 0) void ask(a, 'say', { tries: 0, why: {}, failed: new Map() }, 'session-title')
      let stopper: ReturnType<typeof setTimeout> | undefined
      if (t('stop') < 0.12) stopper = setTimeout(() => {
        const job = a.job
        if (!job?.running) return
        const i = infoOf(job)
        i.stopped = now()
        add(day.happened, i.posts.some(p => p.open) ? '停止（正在答）' : '停止（正在等）')
        void job.stop()
      }, between(500, 100 * SEC, t('stopAt')))
      const how = await turn(a, 'say', 1 + hash(seed, a.who, a.turn, 'steps') % 7)
      clearTimeout(stopper)
      if (a.pick !== 'auto') { await w.pick(a.who, 'auto'); a.pick = 'auto'; add(day.happened, '手选又取消') }
      if (how === 'stopped') { await sleep(between(SEC, 20 * SEC, t('again'))); add(day.happened, '停后重发'); continue }
      if (a.turn % 6 === 5) {
        const { job } = await ask(a, 'say', { tries: 0, why: {}, failed: new Map() }, 'compaction')
        if (job.end === 'stop') { await w.compact(a.who, 'auto'); grown.delete(a.who); const home = homes.get(a.who); if (home) compacted.set(a.who, home); add(day.happened, '压缩') }
      }
      await sleep(Math.round(10 * SEC * 36 ** t('think')))
    }
  }
  const kid = async (id: string, parent: Actor) => {
    const a = actor(id, '子任务', parent.who)
    w.child(id, parent.who, 1 + hash(id) % 1_000)
    await turn(a, 'auto', 4 + hash(seed, id, 'steps') % 10)
    await w.release(id)
    add(day.happened, '子任务做完')
  }
  const task = async (n: number) => {
    const a = actor(`t3-${n}`, 'T3'), steps = 20 + hash(seed, a.who, 'steps') % 21
    await sleep(between(0, 100 * MIN, R(a.who, 'start') ** 1.5))
    await up()
    const from = now(), spawn = new Map<number, number>()
    marks.set(a.who, w.t3(a.who))
    for (let k = 0; k < 2; k++) spawn.set(2 + hash(seed, a.who, 'spawn', k) % (steps - 4), 1 + hash(seed, a.who, 'kids', k) % 3)
    await turn(a, 'auto', steps, async step => {
      await Promise.all(Array.from({ length: spawn.get(step) ?? 0 }, (_, k) => kid(`kid-${n}-${step}-${k}`, a)))
    })
    await up()
    const mark = marks.get(a.who)!
    mark.unmark(); mark.unwatch()
    marks.delete(a.who)
    day.tasks.push(now() - from)
  }

  // ------------------------------------------------------------------ 一天里的事
  const centre = R('storm') < 0.5 ? between(30 * MIN, 110 * MIN, R('centre')) : undefined
  const when = (what: string) => centre === undefined ? between(10 * MIN, 150 * MIN, R(what, 'at')) : centre + between(0, 25 * MIN, R(what, 'at'))
  const events: Promise<void>[] = []
  if (strike) { add(day.happened, '一个账号连着拒绝'); say(`== ${strike.line} 从 ${clock(strike.from)} 起拒绝 ${Math.round(strike.ms / MIN)} 分钟（${strike.how.join(' ')}）${strike.alone ? '，那一家只有它' : ''}`) }
  if (picky) { add(day.happened, '一家不收长对话'); say(`== ${picky.family} 不收 ${picky.steps} 步以上的对话`) }
  const plan = (what: string, chance: number, act: () => Promise<unknown>) => {
    if (R(what, 'happens') < chance) events.push((async () => { await sleep(when(what)); if (closed) { await up(); await sleep(SEC) } say(`== ${what}；面板 ${seenBy()}`); add(day.happened, what); await act(); touch(); say(`== ${what}：过去了`) })())
  }
  const anyOf = (what: string, from: readonly LineId[]) => from[hash(seed, what, 'line') % from.length]!
  const gos = subs.filter(l => l.startsWith('go')), refresh = async () => { await w.rpc({ kind: 'refresh' }) }
  plan('五小时额度用完', 0.9, async () => {
    const l = anyOf('quota', gos); say(`用完的是 ${l}`)
    const back = between(25 * MIN, 90 * MIN, R('quota', 'back'))
    w.readings[l].spent = { back: Date.now() + back }
    touch()
    await sleep(back)
    delete w.readings[l].spent
    unsure(l)
  })
  plan('Ollama 额度用完、没人说几点恢复', 0.35, async () => {
    const l = anyOf('ollama quota', subs.filter(x => x.startsWith('ol')))
    say(`用完的是 ${l}`)
    w.readings[l].spent = {}
    touch()
    await sleep(between(15 * MIN, 50 * MIN, R('ollama quota', 'back')))
    delete w.readings[l].spent
    unsure(l)
  })
  plan('一条线挂 20 分钟', 0.9, async () => { hung = anyOf('hang', subs); say(`挂的是 ${hung}`); touch(); await sleep(20 * MIN); unsure(hung); hung = undefined })
  plan('断网 5 分钟', 0.9, async () => {
    down = true
    for (const l of [...subs, 'pay'] as LineId[]) w.readings[l].broken = true
    touch()
    await sleep(5 * MIN)
    down = false
    for (const l of [...subs, 'pay'] as LineId[]) w.readings[l].broken = false
    all_unsure()
    if (R('net', 'refresh') < 0.5) await refresh()
  })
  plan('令牌过期，过后修好', 0.7, async () => {
    const l = anyOf('token', login ? [...subs, 'pay'] : subs), a = accts[l]
    say(`过期的是 ${l}`)
    a.bad = true
    w.readings[l].status = 401
    if (l === 'pay') { w.signedIn.on = false; w.signedIn.tell() }
    touch()
    await sleep(between(8 * MIN, 40 * MIN, R('token', 'fixed')))
    a.bad = false
    delete w.readings[l].status
    if (l === 'pay') { w.signedIn.on = true; w.signedIn.tell() }
    await refresh()
    unsure(l, 5 * SEC)
  })
  plan('一条线连着报 503 三分钟', 0.5, async () => { burst = anyOf('burst', subs); say(`报 503 的是 ${burst}`); touch(); await sleep(3 * MIN); unsure(burst); burst = undefined })
  for (const k of [0, 1, 2]) plan(`改并发 ${k}`, 0.7, async () => {
    const l = anyOf(`limit ${k}`, subs), a = accts[l], n = 1 + hash(seed, 'limit', k) % 3
    say(`${l} 的并发改成 ${n}`)
    a.limit = Math.max(a.limit, n)
    await w.rpc({ kind: 'setLimitMode', groupId: groupOf(l), mode: 'fixed', limit: n })
    a.limit = n
    touch()
  })
  for (const k of [0, 1]) plan(`换分法 ${k}`, 0.6, async () => {
    const mode = (['order', 'ratio', 'balance'] as const)[hash(seed, 'share', k) % 3]!
    await w.rpc({ kind: 'setSharePolicy', policy: { mode, weights: Object.fromEntries(subs.map((l, n) => [groupOf(l), 10 * (1 + (n + k) % 5)])), order: subs.map(groupOf) } })
  })
  plan('关掉再打开一条线', 0.8, async () => {
    const l = anyOf('off', subs), a = accts[l]
    say(`关掉 ${l}`)
    await w.edit(m => { m.get(l)!.enabled = false })
    a.enabled = false
    touch()
    await sleep(between(3 * MIN, 20 * MIN, R('off', 'on')))
    a.enabled = true
    // 关着的时候额度可能恢复了：插件最多一分钟后才重读到。
    unsure(l)
    await w.edit(m => { m.get(l)!.enabled = true })
  })
  if (R('official') < 0.35) { official = false; await w.switchOfficial(false) }
  for (const k of [0, 1, 2]) plan(`开关官方 ${k}`, 0.45, async () => {
    if (official) { await w.switchOfficial(false); official = false; return }
    official = true
    // 登录账号正好掉线：开关会当场拒绝，那就还是关着。
    try { await w.switchOfficial(true) } catch (e) { if (!accts.pay.bad) throw e; official = false; add(day.happened, '登录掉线时开官方被拒') }
  })

  if (REBOOT) events.push((async () => {
    await sleep(between(30 * MIN, 110 * MIN, R('重启')))
    const crash = R('突然断掉') < 0.5
    say(`== DSH ${crash ? '突然断掉' : '退出'}；面板 ${seenBy()}`)
    let opened!: () => void
    closed = new Promise<void>(resolve => { opened = resolve })
    for (const job of open) { const i = infoOf(job); if (i.stopped === undefined) { i.stopped = now(); i.quit = true } }
    add(day.happened, crash ? 'DSH 突然断掉再打开' : 'DSH 退出再打开')
    await w.quit(crash)
    await sleep(20 * SEC)
    await w.boot(NOW)
    for (const who of marks.keys()) marks.set(who, w.t3(who))
    closed = undefined
    opened()
    touch()
    say('== DSH 又打开了')
  })())

  // ------------------------------------------------------------------ 每两秒看一眼：有没有人守着空位挨饿
  let over = false
  const look = async () => {
    while (!over) {
      await sleep(2 * SEC)
      if (closed) continue
      touch()
      const t = now(), spare = subAccts.filter(a => a.freeSince !== undefined && t - a.freeSince >= 2 * SEC), held = live.filter(p => p.warm && p.open && usable(accts[p.line]))
      for (const job of open) {
        const i = infoOf(job)
        if (i.aux || i.stopped !== undefined || !job.running || i.posts.some(p => p.open || p.outcome === 'ok')) { i.idle = i.back = undefined; continue }
        add(i.step.why, stuck(i), 2 * SEC)
        // 他的话在等，等的正是保温占着的那个位子：该当场让开。有原账号的只看原账号（先等它是定好的）。
        const own = homes.get(i.a.who), mine = i.a.kind !== '主对话' || t - i.since < 2 * SEC ? undefined : held.find(p => may(i, p.line) && !i.step.failed.has(p.line) && (own === undefined || own === p.line))
        if (mine) fault('保温占着他在等的位子', `${i.a.who} ${i.key} 等了 ${Math.round((t - i.since) / SEC)} 秒，${mine.who} 的保温还占着 ${mine.line}`)
        // 先看没失败过的线；再看失败过一两次的：好了也得回去，不然别家要歇几小时时就一直陪着等。三次都没成的不算，
        // 插件特意越隔越久才再试它（step.ts，1、2、4……分钟），免得几小时里一直打扰一条挂死的线。
        // 他刚发的话被一家说“请求有误”：只为别家的空位等最多两分钟，就该照原话告诉他。没人盯着的步骤照常排队。
        if (i.no && i.fresh && t - i.since > 2 * MIN + 5 * SEC) fault('说了请求有误，还让人一直等', `${i.a.who} ${i.key} 又等了 ${Math.round((t - i.since) / SEC)} 秒`)
        for (const [from, name] of [['idle', '守着空位挨饿'], ['back', '线好了还不回去']] as const) {
          const mine = spare.filter(a => may(i, a.line) && (from === 'back' ? (i.step.failed.get(a.line) ?? 0) < 3 : !i.failed.has(a.line))), seats = mine.reduce((n, a) => n + seatsFor(i.a.kind, a), 0)
          if (seats < (i.a.kind === '主对话' ? 1 : 2)) { i[from] = undefined; continue }
          const began = i[from] ??= t, own = homes.get(i.a.who), most = from === 'back' || (own !== undefined && accts[own].enabled && !out(i, own)) ? HUNGRY.home + requeued(i.quiet) : HUNGRY.none
          if (from === 'idle') checked('有空位时还在等的一眼')
          if (t - Math.max(began, i.since) > most && !i.hungry) {
            i.hungry = true
            fault(name, `${i.a.who} ${i.key} 等了 ${Math.round((t - i.since) / SEC)} 秒，${mine.map(a => `${a.line} 空 ${seatsFor(i.a.kind, a)}`).join('、')} 已经空了 ${Math.round((t - began) / SEC)} 秒；原账号 ${own ?? '无'}；界面说 ${JSON.stringify(w.waiting(i.a.who))}`)
          }
        }
      }
    }
  }
  /** 打开面板看一次：每个账号的在途数和状态，和上游的真实情况对。 */
  const compare = async (again = false): Promise<void> => {
    const view = await w.panel('panel'), wrong: string[] = []
    for (const a of all) {
      const row = view.accounts?.find(x => x.group === groupOf(a.line)), real = openOn(a.line)
      if (!row) { if (a.enabled && (a.line !== 'pay' || (official && !a.bad))) wrong.push(`${a.line} 不见了`); continue }
      if (row.inFlight !== real) wrong.push(`${a.line} 显示在途 ${row.inFlight}，实际 ${real}`)
      if (a.enabled && a.line !== 'pay' && row.limit !== a.limit) wrong.push(`${a.line} 显示上限 ${row.limit}，实际 ${a.limit}`)
      const kind = row.status?.kind
      if (!o.judgeStatus || kind === undefined || a.line === 'pay' || down) continue
      if (!a.enabled) { if (kind !== 'off') wrong.push(`${a.line} 关着，显示 ${kind}`) }
      else if (w.told[a.line]?.spent && w.readings[a.line].spent && !a.bad) { if (kind !== 'quota') wrong.push(`${a.line} 额度用完，显示 ${kind}`) }
      else if (usable(a) && now() - a.unsureUntil > 2 * SEC) {
        const right = real >= a.limit ? ['full'] : real > 0 ? ['running'] : ['ok', 'stale', 'unread']
        if (!right.includes(kind)) wrong.push(`${a.line} 好好的，在途 ${real}/${a.limit}，显示 ${kind}`)
      }
    }
    checked('对一次面板')
    if (!wrong.length) return
    // 正好赶在一笔的头尾：过一会儿再看，还不对才算。
    if (!again) { await sleep(1_300); return compare(true) }
    fault('面板和实际不符', wrong.join('；'))
  }
  const watch = async () => { while (!over) { await sleep(between(60 * SEC, 5 * MIN, R('panel', now()))); if (!over) await compare() } }

  // ------------------------------------------------------------------ 跑
  try {
    const mains = Array.from({ length: 2 + hash(seed, 'mains') % 2 }, (_, k) => actor(`me-${k}`, '主对话')), tasks = 6 + hash(seed, 'tasks') % 3
    let left = true, broke: unknown
    void look(); void watch()
    void Promise.all([...mains.map(main), ...Array.from({ length: tasks }, (_, n) => task(n)), ...events]).then(() => { left = false; day.endMs = now() }, e => { left = false; broke = e })
    while (left && now() < 24 * 60 * MIN) await run(now() + 5 * MIN)
    if (broke) throw broke
    if (left) for (const job of open) { const i = infoOf(job); fault('一直没结果', `${i.a.who} ${i.key} 从 ${clock(i.from)} 起；界面说 ${JSON.stringify(w.waiting(i.a.who))}`) }
    await run(now() + 3 * MIN)
    await Promise.all([compare(), run(now() + 5 * SEC)])
    over = true
    await run(now() + 6 * MIN)
    // 用户的对话还开着，收场那一刻可能正好在保温。
    const still = w.posts.filter(p => p.open)
    if (w.inFlight() !== still.length) fault('局终占用没归零', String(w.inFlight()))
    if (still.some(p => !p.warm)) fault('局终还有在途', '')
    for (const who of [...mains.map(m => m.who), ...Array.from({ length: tasks }, (_, n) => `t3-${n}`)]) if (w.waiting(who)) fault('局终还在排队', who)
    day.timers.idle = vi.getTimerCount()
    const sent = w.posts.length
    w.undrive()
    await w.unload()
    day.timers.unloaded = vi.getTimerCount()
    if (day.timers.unloaded) fault('卸载后还有定时器', String(day.timers.unloaded))
    if (w.posts.length !== sent) fault('卸载后又发', '')
    return day
  } catch (e) {
    ;(e as { day?: Day }).day = day
    throw e
  } finally {
    over = true
    w.undrive()
    await w.close()
    random.mockRestore()
  }
}
