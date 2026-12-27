/** 一两百个子任务同时排队。每个排队的都要核对每条线路接好没有，这件事一轮只该问一次：以前每个人各问二十多遍，
 * 170 个排着时换一个人上要问一万多次，一起涌进来会把整个 DSH 卡住半秒以上。
 * 真实 Lines，内存方案；数的是问了几次，不看快慢，忙的机器上也不会时红时绿。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines, type Seat } from '../../../subscription/lines.ts'

const open: Lines[] = []
beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 18), toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }) })
afterEach(() => { for (const l of open.splice(0)) l.dispose(); vi.useRealTimers() })
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** 五个账号、30 个位子，子任务占满 29 个（总给用户留一个），再排 `waiting` 个。 */
async function full(waiting: number) {
  const accounts = [['go', 8], ['go', 8], ['go', 8], ['ollama', 3], ['ollama', 3]] as const
  const plan: EndpointPlan = {
    revision: 1,
    groups: accounts.map(([route, limit], i) => ({ id: `g${i}`, route, label: `账号 ${i}`, limit })),
    endpoints: accounts.map(([route, limit], i) => ({ id: `e${i}`, label: `账号 ${i}`, route, group: `g${i}`, limit, enabled: true, providerRef: `p${i}` })),
  }
  let asked = 0
  const lines = new Lines({
    store: { read: () => structuredClone(plan), save: p => p }, registry: DEFAULT_REGISTRY,
    target: ep => { asked++; return { route: ep.route, provider: ep.providerRef!, model: 'fake', baseURL: 'https://fake.invalid/v1' } },
  })
  open.push(lines)
  const seats: Seat[] = [], stop = new AbortController(), left: string[] = [], told = new Map<string, boolean>()
  lines.onWait((id, wait) => { told.set(id, wait !== undefined) })
  const ask = (id: string) => {
    lines.acquire(id, stop.signal, undefined, undefined, { background: true }).then(s => { s.admit(); seats.push(s) }, () => { left.push(id) })
  }
  for (let i = 0; i < 29 + waiting; i++) ask(`kid-${i}`)
  await settle()
  expect(seats).toHaveLength(29)
  /** 做一件事，问了几次。 */
  const during = async (work: () => void) => { const from = asked; work(); await settle(); return asked - from }
  return { lines, seats, stop, left, told, ask, during }
}

it('排得再长，换一个人上、再来一个、整批按停，每件事问线路的次数都不跟着变多', async () => {
  const count = async (waiting: number) => {
    const q = await full(waiting)
    const next = await q.during(() => { q.seats[0]!.finish({ state: 'ok' }) })
    expect(q.seats, '空出来的位子给了排在最前的那个').toHaveLength(30)
    const more = await q.during(() => { q.ask('kid-new') })
    const stopped = await q.during(() => { q.stop.abort(new Error('用户按了停止')) })
    expect(q.left, '排着的全都放走了').toHaveLength(waiting)
    expect([...q.told.values()].filter(Boolean), '每个等着的都收到“不等了”').toEqual([])
    return { next, more, eachStop: stopped / waiting }
  }
  const short = await count(10), long = await count(160)
  expect(long.next).toBeLessThanOrEqual(short.next * 2)
  expect(long.more).toBeLessThanOrEqual(short.more * 2)
  expect(long.eachStop).toBeLessThanOrEqual(Math.max(1, short.eachStop * 2))
})
