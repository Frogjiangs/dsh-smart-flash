/** 0.6.9：有人在等的先用快的账号（choose.ts 的 quickOf）：新对话先挑快的；老对话停在明显慢的那家，他发新消息时换过去。
 * 世界时周一到周五，Go 1–10 点、Ollama 12–18 点按两倍扣额度。前半直接问 choose.ts，后半走真实插件入口：假上游里 Go 每一步比 Ollama 慢一倍。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { choose, leaves, preview, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { HOUR, MIN, SEC, world, type LineId, type World } from './seat-decision-rig.ts'

const DAY = 24 * HOUR
/** 12 月 22 日是周二。晚上 Go 翻倍，早上 Ollama 翻倍，下午都不翻倍。 */
const NIGHT = Date.UTC(2026, 11, 22, 2), MORNING = Date.UTC(2026, 11, 22, 13), CALM = Date.UTC(2026, 11, 22, 20)
const PACE: Record<string, number> = { go: 5_000, ollama: 2_500 }
/** 本月还剩 `left`％，`days` 天后重置；`short`：五小时那格还剩几成。 */
const month = (now: number, left: number, days = 30, short?: number): Partial<LineNow> => ({ meter: { eligible: true, checkedAt: now, windows: [
  { key: 'monthly', percent: 100 - left, status: 'ok', resetsAt: new Date(now + days * DAY).toISOString() },
  ...short === undefined ? [] : [{ key: 'rolling', percent: 100 - short, status: 'ok', resetsAt: new Date(now + 2 * HOUR).toISOString() }] ] } })
/** 一条空着的好线，一个账号三个位子；Go 一步 5 秒，Ollama 2.5 秒，一小时前量的。 */
const line = (id: string, left: number, now = CALM, more: Partial<LineNow> = {}): LineNow => ({ id, route: id.split('-')[0]!, group: id, groupAt: 0, paid: false, on: true,
  at: { provider: id, model: 'flash' }, busy: 0, limit: 3, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000,
  score: PACE[id.split('-')[0]!], speedAt: now - HOUR, ...month(now, left), ...more })
/** 他刚发的一句话。 */
const his = (now = CALM, more: Partial<Ask> = {}): Ask => ({ rank: 0, quick: true, aux: false, primary: true, compare: false, pay: 'auto', image: false, reads: false, exclude: new Set(), avoid: new Set(),
  pick: 'auto', since: now, asked: now, limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: false }, ...more })
/** T3 派来的任务；`quick: false` 就是后台子任务。 */
const t3 = (now = CALM, more: Partial<Ask> = {}): Ask => his(now, { rank: 2, primary: false, pay: 'never', ...more })
const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }
const goes = (ask: Ask, lines: LineNow[], rule = RULE): string => {
  const d = choose(ask, lines, rule, ask.since)
  return d.kind === 'take' ? d.line.id : d.first ? `等 ${d.first.place.line.id}` : d.kind
}

describe('有人在等的新对话，先用快的', () => {
  /** Go 本月更宽裕：只看余量就该去它。 */
  const both = (now = CALM) => [line('go-1', 90, now), line('ollama-1', 60, now)]
  it('他刚开的对话、T3 派来的任务去快的；后台子任务、没人看着的续步、起标题照旧按余量', () => {
    expect([goes(his(), both()), goes(t3(), both())]).toEqual(['ollama-1', 'ollama-1'])
    for (const quiet of [{ rank: 2, primary: false }, { rank: 1 }, { rank: 3, aux: true, primary: false }]) expect(goes(his(CALM, { ...quiet, quick: false }), both()), JSON.stringify(quiet)).toBe('go-1')
  })
  it('快的每天能用的不到最宽裕那个的一半，就照旧平分；正好一半还先用它', () => {
    expect(goes(his(), [line('go-1', 90), line('ollama-1', 45)])).toBe('ollama-1')
    expect(goes(his(), [line('go-1', 90), line('ollama-1', 44)])).toBe('go-1')
    // 比的是每天能用多少：Go 剩 40％、五天后重置（每天 8％），Ollama 剩 90％、三十天（每天 3％）。
    expect(goes(his(), [line('go-1', 0, CALM, month(CALM, 40, 5)), line('ollama-1', 90)])).toBe('go-1')
  })
  it('五小时那格快见底的，不算快的', () => {
    expect(goes(his(), [line('go-1', 90), line('ollama-1', 60, CALM, month(CALM, 60, 30, 8))])).toBe('go-1')
    expect(goes(his(), [line('go-1', 90), line('ollama-1', 60, CALM, month(CALM, 60, 30, 40))])).toBe('ollama-1')
  })
  it('此刻扣双倍的不算快的：没有别的快的就照旧，有就去别的', () => {
    expect(goes(his(MORNING), both(MORNING))).toBe('go-1')
    expect(goes(his(MORNING), [line('go-1', 60, MORNING), line('ollama-1', 90, MORNING)]), '照旧：他自己的对话不躲双倍').toBe('ollama-1')
    expect(goes(his(MORNING), [...both(MORNING), line('mine-1', 50, MORNING, { score: 2_600 })])).toBe('mine-1')
    expect(goes(his(NIGHT), both(NIGHT)), '慢的还扣双倍').toBe('ollama-1')
  })
  it('慢不到一半、都没量过、七天以前量的：照旧', () => {
    expect(goes(his(), [line('go-1', 90, CALM, { score: 3_700 }), line('ollama-1', 60)])).toBe('go-1')
    expect(goes(his(), [line('go-1', 90, CALM, { score: 3_800 }), line('ollama-1', 60)])).toBe('ollama-1')
    expect(goes(his(), [line('go-1', 90, CALM, { score: undefined }), line('ollama-1', 60, CALM, { score: undefined })])).toBe('go-1')
    expect(goes(his(), [line('go-1', 90, CALM, { score: undefined }), line('ollama-1', 60)]), '不知道 Go 多快').toBe('go-1')
    expect(goes(his(), [line('go-1', 90, CALM, { speedAt: CALM - 8 * DAY }), line('ollama-1', 60)])).toBe('go-1')
    expect(goes(his(), [line('go-1', 90, CALM, { speedAt: CALM - 6 * DAY }), line('ollama-1', 60)])).toBe('ollama-1')
  })
  it('没量过的也先去，去过才知道快不快；付费的再快也不去', () => {
    expect(goes(his(), [...both(), line('mine-1', 80)])).toBe('mine-1')
    expect(goes(his(), [line('official-1', 90, CALM, { paid: true, score: 500 }), ...both()])).toBe('ollama-1')
    expect(goes(his(), [line('official-1', 90, CALM, { paid: true, score: 500 }), line('go-1', 90), line('go-2', 80)])).toBe('go-1')
  })
  it('快的几个之间照旧按余量轮着来，都满了就去别的，不等', () => {
    const lines = (a: Partial<LineNow>, b: Partial<LineNow>) => [line('go-1', 90), line('ollama-1', 60, CALM, a), line('ollama-2', 59, CALM, b)]
    expect(goes(his(), lines({}, {}))).toBe('ollama-1')
    expect(goes(his(), lines({ busy: 1 }, {}))).toBe('ollama-2')
    expect(goes(his(), lines({ busy: 3 }, { busy: 3 }))).toBe('go-1')
  })
  it('快的那边只剩一个空位：T3 的任务不抢，留给他自己的对话', () => {
    const lines = [line('go-1', 90), line('ollama-1', 60, CALM, { busy: 2 })]
    expect([goes(t3(), lines), goes(his(), lines)]).toEqual(['go-1', 'ollama-1'])
  })
  it('一家的快慢看居中的那个账号：碰巧慢的一个不拖累整家，碰巧快的一个也不算数', () => {
    expect(goes(his(), [line('go-1', 90, CALM, { score: 2_400 }), line('go-2', 80, CALM, { score: 2_600 }), line('go-3', 70, CALM, { score: 7_000 }), line('ollama-1', 60)])).toBe('go-1')
    expect(goes(his(), [line('go-1', 90, CALM, { score: 5_000 }), line('go-2', 80, CALM, { score: 5_200 }), line('go-3', 70, CALM, { score: 2_000 }), line('ollama-1', 60)])).toBe('ollama-1')
  })
  it('手选了一家的、按比例、按顺序：一概不动', () => {
    expect(goes(his(CALM, { pick: 'go' }), both())).toBe('go-1')
    expect(goes(his(), both(), { ...RULE, mode: 'ratio', weights: { 'go-1': 80, 'ollama-1': 20 } })).toBe('go-1')
    expect(goes(his(), both(), { ...RULE, mode: 'order', order: ['go-1', 'ollama-1'] })).toBe('go-1')
  })
  it('带图的只在看得见图的里面比快慢', () => {
    const lines = [line('go-1', 90, CALM, { sees: true }), line('mine-1', 60, CALM, { sees: true, score: 3_000 }), line('ollama-1', 80)]
    expect([goes(his(CALM, { image: true }), lines), goes(his(), lines)]).toEqual(['mine-1', 'ollama-1'])
  })
  it('面板写的理由和真去的那个对得上', () => {
    // 新对话
    const says = (lines: LineNow[]) => { const p = preview(lines, RULE, CALM, true)!; expect(p.line.id).toBe(goes(his(), lines)); return `${p.line.id} ${p.why}` }
    expect(says(both())).toBe('ollama-1 quick')
    expect(says([line('go-1', 60), line('ollama-1', 90)]), '它本来就剩得最多').toBe('ollama-1 most')
    expect(says([line('go-1', 90), line('ollama-1', 60, CALM, { busy: 3 })])).toBe('go-1 quick-full')
    expect(says([line('go-1', 90, CALM, { score: 2_500 }), line('ollama-1', 60)])).toBe('go-1 most')
  })

  describe('老对话停在明显慢的那家', () => {
    const account = { id: 'go-1', provider: 'go-1', model: 'flash' }, back = (more: Partial<Ask> = {}) => his(CALM, { account, ...more })
    const why = (ask: Ask, lines: LineNow[]) => { const d = choose(ask, lines, RULE, ask.since); return d.kind === 'take' ? `${d.line.id} ${d.why}` : d.kind }
    it('他发来新消息就换去快的，原账号满着也不等；做到一半的步骤、T3 和后台的任务、压缩，都留在原账号', () => {
      expect(why(back(), both())).toBe('ollama-1 quicker')
      expect(why(back(), [line('go-1', 90, CALM, { busy: 3 }), line('ollama-1', 60)])).toBe('ollama-1 quicker')
      expect(why(back({ rank: 1, quick: false }), both())).toBe('go-1 retained')
      expect(goes(t3(CALM, { account }), both())).toBe('go-1')
      expect(goes(t3(CALM, { account, quick: false }), both())).toBe('go-1')
      expect(goes(back({ aux: true, quick: false }), both())).toBe('go-1')
    })
    it('快的满着、扣着双倍、不宽裕，或者慢不到一半：留在原账号，原账号满着就照旧等它', () => {
      const stays = (ollama: LineNow, go: Partial<LineNow> = {}) => [goes(back(), [line('go-1', 90, CALM, go), ollama]), goes(back(), [line('go-1', 90, CALM, { ...go, busy: 3 }), ollama])]
      expect(stays(line('ollama-1', 60, CALM, { busy: 3 }))).toEqual(['go-1', '等 go-1'])
      expect(stays(line('ollama-1', 44))).toEqual(['go-1', '等 go-1'])
      expect(stays(line('ollama-1', 60), { score: 3_700 })).toEqual(['go-1', '等 go-1'])
      expect(goes(his(MORNING, { account }), both(MORNING))).toBe('go-1')
    })
    it('没量过快慢的不去：新对话可以试，老对话不拿缓存去试', () => {
      expect(goes(back(), [line('go-1', 60), line('mine-1', 90), line('ollama-1', 60, CALM, { busy: 3 })])).toBe('go-1')
      expect(goes(back(), [line('go-1', 60), line('mine-1', 90), line('ollama-1', 60)])).toBe('ollama-1')
    })
    it('快的那家这一步刚失败过，或者最近一笔没成：留在原账号，不来回撞', () => {
      expect(goes(back({ avoid: new Set(['ollama-1', 'ollama']) }), both())).toBe('go-1')
      expect(goes(back(), [line('go-1', 90), line('ollama-1', 60, CALM, { strikes: 1 })])).toBe('go-1')
    })
    it('原账号自己就是快的：不动；原账号用完了：挪去哪家照旧按余量，Go 之间前文还能接着用', () => {
      const fast = { id: 'ollama-1', provider: 'ollama-1', model: 'flash' }
      expect(why(his(CALM, { account: fast }), both())).toBe('ollama-1 retained')
      expect(goes(his(CALM, { account: fast }), [line('go-1', 90), line('ollama-1', 3), line('ollama-2', 80)]), '快用完了也不提前搬').toBe('ollama-1')
      expect(goes(back(), [line('go-1', 0, CALM, { spent: { look: CALM + HOUR } }), line('go-2', 90), line('ollama-1', 60)])).toBe('go-2')
    })
    it('晚上停在 Go，扣着双倍又慢：前文再长也换去快的', () => {
      expect(why(his(NIGHT, { account, minContext: 400_000 }), both(NIGHT))).toBe('ollama-1 quicker')
    })
    it('面板的首选账号问的是同一件事', () => {
      expect(leaves(account, both(), RULE, CALM, true)?.id).toBe('ollama-1')
      expect(leaves(account, [line('go-1', 90), line('ollama-1', 44)], RULE, CALM, true)).toBeUndefined()
      expect(leaves(undefined, both(), RULE, CALM, true)).toBeUndefined()
    })
  })

  it('随便摆四万个局面，和不分快慢的同一个局面比：没换账号的，能不能走、付不付费、等到几点全一样；换了的只有按余额平分的，换去的空着、不扣双倍、余量够；老对话只在他发新消息、原来那家慢一半以上时才换', () => {
    let seed = 1
    const r = () => (seed = seed * 48_271 % 2_147_483_647) / 2_147_483_647, any = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
    const some = <T>(p: number, make: () => T): T | undefined => r() < p ? make() : undefined
    let moved = 0, left = 0, stayed = 0, waited = 0
    for (let n = 0; n < 40_000; n++) {
      const now = any([CALM, NIGHT, MORNING]), dear = now === NIGHT ? 'go' : now === MORNING ? 'ollama' : ''
      const facts = ['go-1', 'go-2', 'ollama-1', 'ollama-2', 'mine-1', 'official-1'].map((id): LineNow => {
        const limit = 1 + Math.floor(r() * 3), spent = some(0.1, () => ({ back: now + any([HOUR, 3 * DAY]), look: now + MIN })), rests = some(0.1, () => any([5_000, HOUR]))
        return line(id, 5 + r() * 90, now, { paid: id === 'official-1', on: r() < (id === 'official-1' ? 0.5 : 0.9), limit, busy: Math.floor(r() * (limit + 1)), restUntil: rests ? now + rests : 0, restKind: rests ? 'rate' : undefined,
          strikes: any([0, 0, 0, 1]), spent, score: any([undefined, 1_500, 2_500, 5_000, 9_000]), speedAt: now - any([MIN, HOUR, 6 * DAY, 9 * DAY]), sees: r() < 0.5 })
      })
      const rank = any([0, 0, 2]), at = any(['go-1', 'ollama-1'])
      const ask = his(now, { rank, primary: rank === 0, pay: any(['auto', 'never']), image: r() < 0.1, pick: any(['auto', 'auto', 'auto', 'go', 'ollama']),
        account: some(0.5, () => ({ id: at, provider: at, model: 'flash' })), avoid: new Set(some(0.15, () => [any(['go-1', 'ollama-2'])])) })
      const rule: Rule = { ...RULE, mode: any(['balance', 'balance', 'balance', 'ratio', 'order']), counts: { 'go-1': any([0, 3]) } }
      const [a, b] = [true, false].map(quick => choose({ ...ask, quick }, facts, rule, now))
      const daily = (l: LineNow) => 100 - l.meter!.windows![0]!.percent, fine = (l: LineNow, among: readonly LineNow[]) => [l.paid || l.strikes > 0, l.route === dear, daily(l) >= Math.max(...among.map(daily)) / 2, l.busy < l.limit]
      if (a!.kind === 'take' && a!.why === 'quicker') {
        left++
        const from = a!.home!.line, speed = (route: string) => { const s = facts.flatMap(l => l.route === route && l.on && l.score !== undefined && now - l.speedAt! < 7 * DAY ? [l.score] : []); return s.length ? s.sort((x, y) => x - y).at(-1)! : undefined }
        expect([rank, rule.mode, ask.pick, from.id, ...fine(a!.line, a!.ranked.map(x => x.line))], `第 ${n} 局`).toEqual([0, 'balance', 'auto', ask.account!.id, false, false, true, true])
        // 每家最多两个账号：原来那家最慢的那个，至少比换去的那家最快的慢一半。
        expect(speed(from.route)! >= 1.5 * Math.min(...facts.filter(l => l.route === a!.line.route && l.on && l.score !== undefined && now - l.speedAt! < 7 * DAY).map(l => l.score!)), `第 ${n} 局`).toBe(true)
        continue
      }
      const same = (d: typeof a) => ({ kind: d!.kind, paid: d!.kind === 'take' && d!.line.paid, why: d!.kind === 'take' ? d!.why : undefined, on: d!.kind === 'take' ? undefined : [d!.on, d!.wakeAt], places: d!.places.map(p => [p.line.id, p.seat]) })
      expect(same(a), `第 ${n} 局`).toEqual(same(b))
      if (a!.kind !== 'take' || b!.kind !== 'take') { waited++; continue }
      if (a!.line.id === b!.line.id) { stayed++; continue }
      moved++
      expect([ask.account, rule.mode, ...fine(a!.line, a!.ranked.filter(x => !x.line.paid).map(x => x.line)), rank < 2 || a!.line.limit - a!.line.busy >= 2], `第 ${n} 局`).toEqual([undefined, 'balance', false, false, true, true, true])
    }
    const counts = JSON.stringify({ moved, left, stayed, waited })
    expect(Math.min(moved, left, stayed, waited), counts).toBeGreaterThan(200)
  })
})

describe('走真实插件入口', () => {
  const open: World[] = []
  afterEach(async () => { for (const w of open.splice(0)) await w.close() })
  /** 首字几毫秒，写 500 个字再花几毫秒。Go 合计 5 秒，Ollama 2.5 秒。 */
  const TIMES = { go: [1_500, 3_500], ol: [500, 2_000] } as const
  /** 这几个对话正做到一半：每答一次都要再调用工具。 */
  const working = new Set<string>()
  const quickly = (w: World) => {
    w.wire.serve = post => (async function* () {
      const [first, rest] = TIMES[post.line.slice(0, 2) as 'go' | 'ol'], wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
      await wait(first)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'answer' }
      await wait(rest)
      post.open = false
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
      yield { type: 'usage', usage: { inputTokens: 1_000, outputTokens: 500 } }
      yield { type: 'finish', reason: { kind: working.has(post.who) ? 'tool-calls' : 'stop' } }
    } as () => AsyncGenerator<StreamChunk>)()
  }
  /** 说一句，等它答完，回答去了哪。 */
  const asks = async (w: World, id: string): Promise<LineId> => { await w.say(id); const p = w.last(id); await w.pass(10 * SEC); expect(p.open, id).toBe(false); return p.line }
  /** Go 每天能用 3％，Ollama 2％：只看余量，新对话去 Go。 */
  const start = async () => { const w = await world({ lines: { go: 3, ol: 3 }, left: { go: 30, ol: 60 } }); open.push(w); quickly(w); return w }
  /** 两家各答过一笔，快慢就都知道了。 */
  const measure = async (w: World) => {
    expect(await asks(w, 'first'), '还没量过，去余量多的').toBe('go')
    await w.pick('second', 'ollama'); expect(await asks(w, 'second')).toBe('ol')
  }

  it('量过以后：他的新对话、T3 派的任务去 Ollama，后台子任务照旧去 Go；老对话做到一半不换，他再发一句才换去 Ollama', async () => {
    const w = await start()
    working.add('first')
    await measure(w)
    expect(await asks(w, 'mine')).toBe('ol')
    const { unmark, unwatch } = w.t3('t3-work')
    expect(await asks(w, 't3-work')).toBe('ol')
    unmark(); unwatch()
    w.child('sub', 'mine')
    await w.auto('sub', 'agent-message')
    expect(w.last('sub').line).toBe('go')
    await w.pass(10 * SEC)
    const { nextAuto } = await w.rpc({ kind: 'read' })
    expect([nextAuto?.route, nextAuto?.reason]).toEqual(['ollama', '本月还剩 60%，答得更快'])
    // 「first」停在 Go。它做到一半的下一步留在 Go；他再发一句，就换去 Ollama，以后也留在那里。
    expect((await w.panel('first')).preferredEndpoint).toBe('ollama-1')
    await w.next('first')
    expect(w.last('first').line).toBe('go')
    await w.pass(10 * SEC)
    expect(await asks(w, 'first')).toBe('ol')
    const { receipts, preferredEndpoint } = await w.panel('first')
    expect([receipts.at(-1)?.routeReason, preferredEndpoint]).toEqual(['quicker', 'ollama-1'])
    await w.next('first')
    expect(w.last('first').line).toBe('ol')
    await w.pass(10 * SEC)
    expect(w.paid()).toBe(0)
    expect(await w.afterStop()).toEqual([])
  })
  it('重启后第一个新对话就去快的；快慢是哪一刻量的一起存着', async () => {
    const w = await start()
    await measure(w)
    await w.restart()
    const saved = JSON.parse(readFileSync(join(w.home, 'state/smart-flash-subscriptions/lines.json'), 'utf8')) as { lines: Record<string, { score?: number; scoreAt?: number }> }
    for (const [id, score] of [['go-1', 5_000], ['ollama-1', 2_500]] as const) {
      expect(saved.lines[id]?.score, id).toBe(score)
      expect(Date.now() - saved.lines[id]!.scoreAt!, id).toBeLessThan(MIN)
    }
    await w.pass(HOUR)
    // DSH 一开，输入栏那一行就会读一次余量。
    await w.rpc({ kind: 'read' })
    expect(await asks(w, 'mine')).toBe('ol')
    // 放了八天没用：不再拿旧的快慢说事。
    await w.restart()
    await w.pass(8 * DAY)
    await w.rpc({ kind: 'read' })
    expect(await asks(w, 'much-later')).toBe('go')
  })
})
