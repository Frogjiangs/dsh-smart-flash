/** 新任务先去此刻不翻倍的账号（choose.ts 的 rank）。世界时周一到周五，Go 1–10 点、Ollama 12–18 点按两倍扣额度。
 * 前半直接问 choose.ts，后半走真实插件入口。 */
import { afterEach, describe, expect, it } from 'vitest'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { HOUR, MIN, T0, world, type Post, type World } from './seat-decision-rig.ts'

const DAY = 24 * HOUR
/** 12 月 22 日是周二。晚上：纽约周一 21 点，Go 翻倍；早上：纽约 8 点，Ollama 翻倍；下午都不翻倍。 */
const NIGHT = Date.UTC(2026, 11, 22, 2), MORNING = Date.UTC(2026, 11, 22, 13), CALM = Date.UTC(2026, 11, 22, 20), SATURDAY = Date.UTC(2026, 11, 26)
/** 一条空着的好线，一个账号两个位子；`go-1` 是 Go，`ollama-1` 是 Ollama。本月还剩 `left`％，30 天后重置。 */
const line = (id: string, left: number, now: number, more: Partial<LineNow> = {}): LineNow => ({ id, route: id.split('-')[0]!, group: id, groupAt: 0, paid: false, on: true,
  at: { provider: id, model: 'flash' }, busy: 0, limit: 2, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000,
  meter: { eligible: true, checkedAt: now, windows: [{ key: 'monthly', percent: 100 - left, status: 'ok', resetsAt: new Date(now + 30 * DAY).toISOString() }] }, ...more })
const official = (now: number): LineNow => line('official-1', 50, now, { paid: true })
/** 刚派出来的任务，可以付费，最多等六小时。 */
const task = (now: number, more: Partial<Ask> = {}): Ask => ({ rank: 2, aux: false, primary: false, compare: false, pay: 'auto', image: false, reads: false, exclude: new Set(), avoid: new Set(),
  pick: 'auto', since: now, asked: now, limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: true }, ...more })
const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }
const goes = (ask: Ask, lines: LineNow[], now: number, rule = RULE): string => {
  const d = choose(ask, lines, rule, now)
  return d.kind === 'take' ? d.line.id : d.first ? `等 ${d.first.place.line.id}` : d.kind
}
const account = { id: 'go-1', provider: 'go-1', model: 'flash' }

describe('新任务先去此刻不翻倍的', () => {
  /** Go 剩得多，还排在前面。 */
  const goRich = (now: number, ollama: Partial<LineNow> = {}) => [line('go-1', 90, now), line('ollama-1', 20, now, ollama)]
  it('晚上 Go 翻倍：两家都有空位，去 Ollama；Ollama 满了就去 Go，不干等', () => {
    expect(goes(task(CALM), goRich(CALM), CALM), '对照：平时去剩得多的 Go').toBe('go-1')
    expect(goes(task(NIGHT), goRich(NIGHT), NIGHT)).toBe('ollama-1')
    expect(goes(task(NIGHT), goRich(NIGHT, { busy: 2 }), NIGHT)).toBe('go-1')
  })
  it('那边只剩一个空位就不抢，他自己的对话要用：照旧先去剩得多的', () => {
    expect(goes(task(NIGHT), goRich(NIGHT, { busy: 1 }), NIGHT)).toBe('go-1')
    expect(goes(task(NIGHT), [line('go-1', 20, NIGHT), line('ollama-1', 90, NIGHT, { busy: 1 })], NIGHT), '剩得多的正好是它').toBe('ollama-1')
  })
  it('早上 Ollama 翻倍：去 Go，哪怕 Ollama 剩得多', () => {
    const lines = (now: number) => [line('ollama-1', 90, now), line('go-1', 20, now)]
    expect(goes(task(CALM), lines(CALM), CALM), '对照：平时去剩得多的 Ollama').toBe('ollama-1')
    expect(goes(task(MORNING), lines(MORNING), MORNING)).toBe('go-1')
  })
  it('起标题这类也一样', () => {
    expect(goes(task(NIGHT, { rank: 3, aux: true, pay: 'never' }), goRich(NIGHT), NIGHT)).toBe('ollama-1')
  })
  it('周六、周日一整天都不分', () => {
    for (let h = 0; h < 48; h++) expect(goes(task(SATURDAY + h * HOUR), goRich(SATURDAY + h * HOUR), SATURDAY + h * HOUR), `周六 0 点过 ${h} 小时`).toBe('go-1')
  })
  it('都翻倍，照旧先去剩得多的', () => {
    expect(goes(task(NIGHT), [line('go-1', 30, NIGHT), line('go-2', 80, NIGHT)], NIGHT)).toBe('go-2')
  })
  it('答得慢也不改：后台任务宁可慢，也不去扣双倍的', () => {
    expect(goes(task(NIGHT), [line('go-1', 90, NIGHT, { score: 2_000 }), line('ollama-1', 20, NIGHT, { score: 9_000 })], NIGHT)).toBe('ollama-1')
  })
})

describe('别的一概不动', () => {
  const lines = [line('go-1', 90, NIGHT), line('ollama-1', 20, NIGHT)]
  it('已经有账号的任务，到了翻倍的钟点也不换；它满着就照旧等它', () => {
    expect(goes(task(NIGHT, { account }), lines, NIGHT)).toBe('go-1')
    expect(goes(task(NIGHT, { account }), [line('go-1', 90, NIGHT, { busy: 2 }), line('ollama-1', 20, NIGHT)], NIGHT)).toBe('等 go-1')
  })
  it('他自己的对话：刚发的新对话、自动接着走的步骤、压缩', () => {
    for (const his of [{ rank: 0, primary: true }, { rank: 1, primary: true }, { rank: 0, aux: true }]) expect(goes(task(NIGHT, his), lines, NIGHT), JSON.stringify(his)).toBe('go-1')
  })
  it('按比例、按顺序是他自己定的', () => {
    expect(goes(task(NIGHT), lines, NIGHT, { ...RULE, mode: 'ratio', weights: { 'go-1': 80, 'ollama-1': 20 } })).toBe('go-1')
    expect(goes(task(NIGHT), lines, NIGHT, { ...RULE, mode: 'order', order: ['go-1', 'ollama-1'] })).toBe('go-1')
  })
  it('官方开着：订阅内部 2× 避峰照常生效，且宁可去翻倍的 Go 也绝不去官方（0 付费溢出）', () => {
    expect(goes(task(NIGHT), [official(NIGHT), line('go-1', 90, NIGHT), line('ollama-1', 20, NIGHT)], NIGHT)).toBe('ollama-1')
    expect(goes(task(NIGHT), [{ ...official(NIGHT), on: false }, line('go-1', 90, NIGHT), line('ollama-1', 20, NIGHT)], NIGHT), '对照：官方关着').toBe('ollama-1')
    expect(goes(task(NIGHT), [official(NIGHT), line('go-1', 5, NIGHT), line('ollama-1', 90, NIGHT, { busy: 2 })], NIGHT)).toBe('go-1')
    expect(goes(task(NIGHT), [official(NIGHT), line('go-1', 90, NIGHT)], NIGHT)).toBe('go-1')
  })

  /** 同一个局面摆在两个时刻：平日翻倍的钟点，和四天后同一钟点的周末（谁都不翻倍，就是没有这条规矩的样子）。 */
  it('随便摆四万个局面，和周末的同一个局面比：能不能走、付不付费、等到几点全一样；换了账号的只有按余额平分且没账号的任务，而且一定是换到不翻倍、空着两个以上位子的', () => {
    let seed = 1
    const r = () => (seed = seed * 48_271 % 2_147_483_647) / 2_147_483_647, any = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
    const some = <T>(p: number, make: () => T): T | undefined => r() < p ? make() : undefined
    const play = (now: number) => {
      const facts = ['go-1', 'go-2', 'ollama-1', 'ollama-2', 'official-1'].map((id): LineNow => {
        const limit = 1 + Math.floor(r() * 3), spent = some(0.12, () => ({ ...some(0.7, () => ({ back: now + any([HOUR, 3 * DAY]) })), look: now + any([-1, MIN]) })), rests = some(0.12, () => any([5_000, HOUR]))
        return line(id, 5 + r() * 90, now, { paid: id === 'official-1', on: r() < (id === 'official-1' ? 0.5 : 0.9), limit, busy: Math.floor(r() * (limit + 1)), restUntil: rests ? now + rests : 0, restKind: rests ? any(['rate', 'fault', 'quota'] as const) : undefined,
          strikes: any([0, 0, 0, 1, 7]), spent, reading: r() < 0.05, score: any([undefined, 2_000, 5_000, 9_000]), sees: r() < 0.5, paused: some(0.05, () => 'auth' as const) })
      })
      const rank = any([0, 1, 2, 2, 2, 2, 2, 3]), at = any(['go-1', 'ollama-1']), since = now - any([0, 0, 3 * MIN])
      const ask = task(now, { rank, primary: rank < 2, aux: rank === 3, pay: any(['auto', 'never']), image: r() < 0.1, pick: any(['auto', 'auto', 'auto', 'go', 'ollama']), since, asked: since,
        account: some(0.3, () => ({ id: at, provider: at, model: 'flash' })), avoid: new Set(some(0.15, () => [any(['go-1', 'ollama-2'])])) })
      const rule: Rule = { ...RULE, mode: any(['balance', 'balance', 'balance', 'ratio', 'order']), weights: { 'go-1': any([0, 50, 90]) }, order: any([[], ['ollama-2', 'go-2']]), counts: { 'go-1': any([0, 3]), 'ollama-1': any([0, 2]) } }
      const d = choose(ask, facts, rule, now), took = d.kind === 'take' ? d.line : undefined
      return { fresh: rank >= 2 && !ask.account && rule.mode === 'balance', took, same: { kind: d.kind, paid: took?.paid, why: d.kind === 'take' ? d.why : undefined,
        ...d.kind === 'take' ? {} : { on: d.on, wake: d.wakeAt - now, first: d.first && [d.first.place.line.id, d.first.until - now] },
        places: d.places.map(p => [p.line.id, p.seat, p.out, p.back > now ? p.back - now : 0]) } }
    }
    let moved = 0, stayed = 0, paid = 0, waited = 0
    const cheap = (l: LineNow, dear: string) => l.route !== dear && l.limit - l.busy >= 2
    for (let n = 0; n < 40_000; n++) {
      const from = seed, [when, dear] = n % 2 ? [NIGHT, 'go'] as const : [MORNING, 'ollama'] as const, now = play(when)
      seed = from
      const calm = play(when + 4 * DAY)
      expect(now.same, `第 ${n} 局`).toEqual(calm.same)
      if (now.took?.id !== calm.took?.id) {
        moved++
        expect([now.fresh, cheap(calm.took!, dear), cheap(now.took!, dear)], `第 ${n} 局`).toEqual([true, false, true])
      } else if (now.took) stayed++; else waited++
      if (now.took?.paid) paid++
    }
    const counts = JSON.stringify({ moved, stayed, paid, waited })
    expect(Math.min(moved, stayed, waited), counts).toBeGreaterThan(200)
    expect(paid, counts).toBeGreaterThanOrEqual(150)
  })
})

describe('走真实插件入口', () => {
  const open: World[] = []
  afterEach(async () => { for (const w of open.splice(0)) await w.close() })
  /** 派一个任务，它的第一笔去了哪；答完要调用工具，活还没做完。 */
  const sends = async (w: World, id: string) => {
    w.child(id, 'P')
    await w.auto(id, 'agent-message')
    const p = w.last(id)
    await p.tool()
    return p.line
  }
  const goOn = async (w: World, id: string) => { await w.next(id); const p = w.last(id); await p.tool(); return p.line }
  it('晚上 8 点起派的任务去 Ollama，下午已热身的留在 Go、刚开首轮的切 1× Ollama；早上 5 点起派的又去 Go，晚上派的留在 Ollama。他的新对话照旧', async () => {
    const w = await world({ lines: { go: 3, ol: 3 }, left: { go: 90, ol: 20 } })
    open.push(w)
    const until = (utc: number) => w.pass(utc - Date.now())
    expect(await sends(w, 'afternoon')).toBe('go')
    expect(await goOn(w, 'afternoon')).toBe('go')
    await until(Date.UTC(2026, 11, 22, 1) - 1_000)
    expect(await sends(w, 'just-before')).toBe('go')
    await until(Date.UTC(2026, 11, 22, 1))
    expect(await sends(w, 'evening')).toBe('ol')
    expect(await goOn(w, 'afternoon')).toBe('go')
    expect(await goOn(w, 'just-before')).toBe('ol')
    await w.say('mine')
    expect(w.last('mine').line).toBe('go')
    await w.last('mine').ok()
    await until(Date.UTC(2026, 11, 22, 10))
    expect(await sends(w, 'morning')).toBe('go')
    expect(await goOn(w, 'evening')).toBe('ol')
    expect(w.paid()).toBe(0)
    expect(await w.afterStop()).toEqual([])
  })
  it('晚上一口气派四个任务：Ollama 三个位子只去两个，他自己在 Ollama 的对话接着说，一秒不等', async () => {
    const w = await world({ lines: { go: 3, ol: 3 }, left: { go: 90, ol: 20 } }), tasks: Post[] = []
    open.push(w)
    await w.settle('mine', 'ol')
    await w.pass(Date.UTC(2026, 11, 22, 2) - Date.now())
    for (const id of ['a', 'b', 'c', 'd']) { w.child(id, 'P'); await w.auto(id, 'agent-message'); tasks.push(w.last(id)) }
    expect(tasks.map(p => p.line)).toEqual(['ol', 'ol', 'go', 'go'])
    const asked = Date.now() - T0
    await w.say('mine')
    const mine = w.last('mine')
    expect([mine.line, mine.ms - asked]).toEqual(['ol', 0])
    for (const p of [...tasks, mine]) await p.ok()
    expect(w.paid()).toBe(0)
    expect(await w.afterStop()).toEqual([])
  })
  it('官方开着：晚上派的任务仍避峰去 1× Ollama，一笔没付', async () => {
    const w = await world({ lines: { go: 3, ol: 3, pay: 2 }, left: { go: 90, ol: 20 } })
    open.push(w)
    expect(await sends(w, 'afternoon')).toBe('go')
    await w.pass(Date.UTC(2026, 11, 22, 2) - Date.now())
    expect(await sends(w, 'evening')).toBe('ol')
    expect(w.paid()).toBe(0)
    expect(await w.afterStop()).toEqual([])
  })
})
