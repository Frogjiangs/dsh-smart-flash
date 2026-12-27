/** 一个账号第一次只答了几个字：时间几乎全花在开头和收尾上，按“每个字多久”算就成了慢线。
 * 字太少的回答不拿来定快慢：有人在等的先用快的账号（v069-quick.spec.ts），快慢就看这个数。 */
import { afterEach, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const sig = () => new AbortController().signal
const target = (ep: EndpointConfig): Target => ep.route === 'go'
  ? { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  : { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
const made: Lines[] = []
afterEach(() => { for (const l of made.splice(0)) l.dispose() })
function make(): Lines {
  const plan: EndpointPlan = { revision: 1,
    groups: [{ id: 'g', route: 'go', label: 'Go', limit: 3 }, { id: 'o', route: 'ollama', label: 'Ollama', limit: 3 }],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'g', limit: 3, enabled: true, providerRef: 'opencode-go' },
      { id: 'ol-1', label: 'Ollama', route: 'ollama', group: 'o', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
    ] }
  const store: EndpointStore = { read: () => structuredClone(plan), save: p => p }
  const l = new Lines({ store, registry: DEFAULT_REGISTRY, target })
  made.push(l)
  return l
}
type Route = 'go' | 'ollama'
/** 两条线一样快：1 秒出首字，之后每秒 100 个字，最后半秒收尾。 */
const reply = (tokens: number) => { const genMs = tokens * 10 + 500; return { state: 'ok' as const, metrics: { ttftMs: 1_000, genMs, totalMs: 1_000 + genMs, outputTokens: tokens } } }
async function send(l: Lines, id: string, route: Route, tokens?: number) {
  l.pick(id, route, 'user')
  const seat = await l.acquire(id, sig())
  expect(seat.route).toBe(route)
  if (tokens !== undefined) seat.finish(reply(tokens))
}
/** 这个账号量出来的快慢：写 500 个字大约几毫秒；还没量过就没有。 */
const speed = (l: Lines, route: Route): number | undefined => l.view('x').groups.find(g => g.route === route)?.speed?.estMs

it.each([1, 10, 29])('第一次只答了 %i 个字：还不算量过', async tokens => {
  const l = make()
  await send(l, 'a', 'go', tokens)
  expect(speed(l, 'go')).toBeUndefined()
  await send(l, 'b', 'go', 400)
  expect(speed(l, 'go')).toBe(Math.round(1_000 + 4_500 / 400 * 500))
})

it('正常答过以后再来一次很短的：量出来的数不变；够 30 个字就算数', async () => {
  const l = make()
  await send(l, 'a', 'go', 400)
  const usual = speed(l, 'go')
  await send(l, 'b', 'go', 29)
  expect(speed(l, 'go')).toBe(usual)
  await send(l, 'c', 'go', 30)
  expect(speed(l, 'go')).toBeGreaterThan(usual!)
})
