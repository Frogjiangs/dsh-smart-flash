/** 到点该醒的那一下不能丢：定时器早到 1 毫秒，而「还没到」的判断和「下次几点醒」之间时钟恰好走过那一刻
 * （parity-0227 在集群上偶尔 4001 毫秒就是它）。丢了就会等到总期限：有人看着 2 分钟，没人看着 6 小时。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Target } from '../../../subscription/lines.ts'

const SAVED = { ...WAIT }
beforeEach(() => { vi.useFakeTimers(); Object.assign(WAIT, { attendedMs: 4_000, unattendedMs: 4_000 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); Object.assign(WAIT, SAVED) })
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
}
function setup(routes: string[]) {
  let plan = {
    revision: 1, groups: routes.map(route => ({ id: `${route}-main`, route, label: route, limit: 1 })),
    endpoints: routes.map(route => ({ id: `${route}-1`, route, group: `${route}-main`, label: route, limit: 1, enabled: true })),
  } as unknown as EndpointPlan
  const store = { read: () => structuredClone(plan), save: (next: EndpointPlan) => structuredClone(plan = { ...next, revision: next.revision + 1 }) } as EndpointStore
  let edge = Infinity, crossed = false
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: (ep: EndpointConfig) => T[ep.route]! })
  const read = Date.now
  vi.spyOn(Date, 'now').mockImplementation(() => {
    const t = read()
    // 判断做完、正在报告谁在等的时候，时钟走到那一刻。
    if (!crossed && t === edge - 1 && new Error().stack!.includes('reportWaits')) {
      crossed = true
      vi.setSystemTime(edge)
    }
    return t
  })
  /** 让 `at` 那次定时器早到 1 毫秒。 */
  const early = async (at: number) => {
    const saved = Error.stackTraceLimit
    try {
      Error.stackTraceLimit = 32
      edge = at
      vi.setSystemTime(Date.now() - 1)
      await vi.advanceTimersByTimeAsync(600)
      expect(crossed, '必须真的在派位判断后、定时器重排前跨过那 1 毫秒').toBe(true)
    } finally { Error.stackTraceLimit = saved }
  }
  return { lines, early }
}
const signal = () => new AbortController().signal

it('自己的线路满着，只等几秒就换空着的那条', async () => {
  const { lines, early } = setup(['go', 'ollama'])
  WAIT.attendedMs = 200
  // 在 Go 上答过一笔，Go 就是它自己的线路。
  const once = await lines.acquire('mine', signal())
  once.admit()
  once.finish({ state: 'ok' })
  lines.pick('holder', 'go', 'user')
  await lines.acquire('holder', signal())
  const start = Date.now()
  let got: [string, number] | undefined
  void lines.acquire('mine', signal(), undefined, undefined, { unattended: true }).then(s => { got = [s.route, Date.now() - start] })
  await early(Date.now() + 200)
  if (!got) await vi.advanceTimersByTimeAsync(4000)
  lines.dispose()
  expect(got?.[0]).toBe('ollama')
  expect(got?.[1]).toBeGreaterThanOrEqual(200)
  expect(got?.[1]).toBeLessThanOrEqual(210)
})
it('唯一的线路歇完了，排着的马上接上', async () => {
  const { lines, early } = setup(['go'])
  const first = await lines.acquire('first', signal())
  first.admit()
  first.finish({ state: 'refused', reason: 'rate', retryMs: 300 })
  const start = Date.now()
  let got: [string, number] | undefined
  void lines.acquire('mine', signal()).then(s => { got = [s.route, Date.now() - start] })
  await early(Date.now() + 300)
  if (!got) await vi.advanceTimersByTimeAsync(4000)
  lines.dispose()
  expect(got?.[0]).toBe('go')
  expect(got?.[1]).toBeGreaterThanOrEqual(300)
  expect(got?.[1]).toBeLessThanOrEqual(310)
})
