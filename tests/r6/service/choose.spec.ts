/** choose.ts 直接考：喂事实，看它选谁。这里只放别处没有题盯着的几条。 */
import { describe, expect, it } from 'vitest'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'

const NOW = Date.UTC(2026, 11, 22, 12), MIN = 60_000, DAY = 86_400_000
/** 一条空着的好线，一个账号两个位子；`go-1` 是 Go，`ollama-1` 是 Ollama。 */
const line = (id: string, more: Partial<LineNow> = {}): LineNow => ({ id, route: id.split('-')[0]!, group: id, groupAt: 0, paid: false, on: true, at: { provider: id, model: 'flash' },
  busy: 0, limit: 2, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000, ...more })
/** 他刚发的一句话，最多等六小时。 */
const said = (more: Partial<Ask> = {}): Ask => ({ rank: 0, aux: false, primary: true, compare: false, pay: 'never', image: false, reads: false, exclude: new Set(), avoid: new Set(),
  pick: 'auto', since: NOW, asked: NOW, limit: { seat: NOW + 360 * MIN, quota: NOW + 360 * MIN, undated: false }, ...more })
const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }
/** 本月还剩百分之几、几天后重置。 */
const left = (percent: number, days: number): Partial<LineNow> => ({ meter: { eligible: true, checkedAt: NOW,
  windows: [{ key: 'monthly', percent: 100 - percent, status: 'ok', resetsAt: new Date(NOW + days * DAY).toISOString() }] } })
const goes = (ask: Ask, lines: LineNow[]): string => {
  const d = choose(ask, lines, RULE, NOW)
  return d.kind === 'take' ? d.line.id : d.first ? `等 ${d.first.place.line.id}` : d.kind
}

describe('选哪个账号', () => {
  it('自己的账号满着就等它；这一步刚在它那家失败过，就不等，去别家', () => {
    const lines = [line('go-1', { busy: 2 }), line('ollama-1')], account = { id: 'go-1', provider: 'go-1', model: 'flash' }
    expect(goes(said({ account }), lines)).toBe('等 go-1')
    expect(goes(said({ account, avoid: new Set(['go-1', 'go']) }), lines)).toBe('ollama-1')
    expect(goes(said({ account, avoid: new Set(['go-2', 'go']) }), lines)).toBe('ollama-1')
  })
  it('条条都失败过：最早失败的那条先', () => {
    const lines = [line('go-1'), line('ollama-1')]
    expect(goes(said({ avoid: new Set(['go-1', 'ollama-1']) }), lines)).toBe('go-1')
    expect(goes(said({ avoid: new Set(['ollama-1', 'go-1']) }), lines)).toBe('ollama-1')
  })
  it('自己的账号空着就在前：压缩也是，一家里别的账号刚失败也是', () => {
    const lines = [line('ollama-1'), line('go-1'), line('go-2')], account = { id: 'go-2', provider: 'go-2', model: 'flash' }
    expect(goes(said({ account, aux: true, primary: false, reads: true }), lines)).toBe('go-2')
    expect(goes(said({ account, avoid: new Set(['go-1', 'go']) }), lines)).toBe('go-2')
    expect(goes(said({ avoid: new Set(['go-1', 'go']) }), lines)).toBe('ollama-1')
  })
  it('都空着，谁先：自己的账号，剩得多的（答得慢也一样），剩得少的，这一步刚失败的，官方', () => {
    const lines = [line('official-1', { paid: true }), line('failed-1', left(95, 30)), line('slow-1', { ...left(95, 30), route: 'go', score: 9_000 }), line('less-1', left(40, 30)),
      line('more-1', { ...left(80, 30), route: 'go', score: 1_000 }), line('own-1', left(5, 30))]
    const d = choose(said({ pay: 'auto', aux: true, primary: false, reads: true, account: { id: 'own-1', provider: 'own-1', model: 'flash' }, avoid: new Set(['failed-1']) }), lines, RULE, NOW)
    expect(d.kind === 'take' ? d.ranked.map(r => r.line.id) : d.kind).toEqual(['own-1', 'slow-1', 'more-1', 'less-1', 'failed-1', 'official-1'])
    const cross = choose(said(), [line('other-1', { ...left(95, 30), score: 9_000 }), line('go-1', { ...left(80, 30), score: 1_000 })], RULE, NOW)
    expect(cross.kind === 'take' ? cross.line.id : cross.kind).toBe('other-1')
  })
  it('按余额平分：比每天能用多少，不只比剩多少', () => {
    expect(goes(said(), [line('go-1', left(60, 30)), line('go-2', left(40, 10))])).toBe('go-2')
    expect(goes(said(), [line('go-1', left(60, 10)), line('go-2', left(40, 10))])).toBe('go-1')
  })
  it('手选的那家全停住了：退回别的订阅，别的订阅也停住时绝不去官方；手选官方就走官方', () => {
    const official = line('official-1', { paid: true })
    expect(goes(said({ pick: 'go', pay: 'auto' }), [line('go-1', { paused: 'auth' }), line('ollama-1'), official])).toBe('ollama-1')
    const d = choose(said({ pick: 'go', pay: 'auto' }), [line('go-1', { paused: 'auth' }), line('ollama-1', { paused: 'auth' }), official], RULE, NOW)
    expect(d.kind === 'take' && d.line.paid).toBe(false)
    expect(goes(said({ pick: 'official', pay: 'auto' }), [line('go-1'), official])).toBe('official-1')
  })
})
