/** 一条线歇完了，要告诉桥接器“有空位了”（onLinesChanged），每次都要说到。0.4.35 有两种情况会漏：闹钟早响不到 1 毫秒；
 * 电脑忙，闹钟还没轮到就先来了一条请求。漏了以后，桥接器里排着的 T3 任务要等它自己 10 秒一次的查看才发。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const T0 = Date.UTC(2026, 11, 22, 8), REST = 80
beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
const sig = () => new AbortController().signal
const target = (ep: EndpointConfig): Target => ({ route: ep.route, provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' })
function make(): Lines {
  const plan: EndpointPlan = { revision: 1, groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 3 }],
    endpoints: [{ id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 3, enabled: true, providerRef: 'opencode-go' }] }
  const store: EndpointStore = { read: () => structuredClone(plan), save: p => p }
  return new Lines({ store, registry: DEFAULT_REGISTRY, target })
}
/** 唯一的线刚被限流，要歇 80 毫秒；从这时起数通知。 */
async function resting() {
  const l = make(), seat = await l.acquire('a', sig())
  seat.admit()
  seat.finish({ state: 'refused', reason: 'rate', retryMs: REST })
  await vi.advanceTimersByTimeAsync(0)
  let told = 0
  l.onLinesChanged(() => { told++ })
  return { l, told: () => told }
}

it('计时器早响不到 1 毫秒，两次看钟之间正好过点', async () => {
  const { l, told } = await resting()
  const clock = Date.now.bind(Date)
  let first = true
  vi.spyOn(Date, 'now').mockImplementation(() => {
    const t = clock()
    if (t === T0 + REST && first) { first = false; return t - 1 }
    return t
  })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(first, '计时器响过了').toBe(false)
  expect(told(), '歇完 10 秒了，一次也没通知').toBeGreaterThan(0)
  l.dispose()
})

it('电脑忙，计时器晚响；响之前先来了一条新请求', async () => {
  const { l, told } = await resting()
  // 过了 100 毫秒，计时器还没轮到（setSystemTime 只拨钟，不触发计时器）。
  vi.setSystemTime(T0 + 100)
  const seat = await l.acquire('b', sig())
  seat.admit()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(l.view('b').endpoints.find(e => e.id === 'go-1')!.checkState, '线路已经好了，还空着两个位子').not.toBe('cooldown')
  expect(told(), '歇完 10 秒了，一次也没通知').toBeGreaterThan(0)
  l.dispose()
})

it('对照：计时器准点响，当场通知', async () => {
  const { l, told } = await resting()
  await vi.advanceTimersByTimeAsync(REST)
  expect(told()).toBeGreaterThan(0)
  l.dispose()
})
