import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { GO, sse } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

const keys = { A: 'fixture-go-a', B: 'fixture-go-b', B2: 'fixture-go-b-replaced', C: 'fixture-go-c' }
const spare = (apiKeyEnv: string): PiAiProviderProfile => ({
  apiKeyEnv, api: 'openai-completions', baseURL: GO.baseURL,
  models: [{
    id: GO.model, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'],
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    compat: { maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
  }],
})

// 第二次 POST 先不回包。三号同池时它是占满 A 的前台请求，单号时它是 A 的保温。
async function open(pool: boolean) {
  const reply = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }, index) => {
    if (index === 1) await reply.promise
    return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }],
      { prompt: 8_000, completion: 1 })
  }, {
    credentials: { A10_FIXTURE_GO: keys.A, POOL_GO_B: keys.B, POOL_GO_C: keys.C },
    providers: { 'opencode-go-2': spare('POOL_GO_B'), 'opencode-go-3': spare('POOL_GO_C') },
  })
  let busy: Promise<void> | undefined
  onTestFinished(async () => {
    reply.resolve()
    try { await busy } finally {
      try { await host.close() } finally { vi.useRealTimers() }
    }
  })
  const { ctx } = host, offline = globalThis.fetch, posts: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') {
      const auth = req.headers.get('authorization')
      posts.push(Object.entries(keys).find(([, key]) => auth === 'Bearer ' + key)?.[0] ?? 'unknown')
    }
    return offline(req)
  })
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 18), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const chat = async (id: string, text: string) => {
    const agent = await host.create(id)
    await rpc({ kind: 'pick', value: 'go' }, id)
    await followup(agent, text)
  }
  const talk = await host.create('talk')
  const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
  for (const row of plan.endpoints) if (row.route !== 'go') row.enabled = false
  const a = plan.endpoints.find(row => row.route === 'go')!
  if (pool) {
    for (const [n, label] of [[2, 'B'], [3, 'C']] as const) {
      const group = 'go-pool-' + n
      plan.groups.push({ id: group, route: 'go', label, limit: 2 })
      plan.endpoints.push({ id: 'go-' + n, group, route: 'go', label, limit: 2, enabled: true, providerRef: 'opencode-go-' + n })
    }
  }
  await rpc({ kind: 'saveEndpoints', plan })
  await rpc({ kind: 'setLimitMode', groupId: a.group, mode: 'fixed', limit: 1 })
  if (pool) await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: [a.group, 'go-pool-2', 'go-pool-3'] } })
  await followup(talk, '原会话的保温内容。'.repeat(600))
  expect(posts).toEqual(['A'])
  expect((await rpc()).keepWarm).toMatchObject({ on: true, here: true, warms: 0 })
  const occupy = async () => {
    busy = chat('other', '占住 A 的唯一席位')
    await settle(() => host.requests.length < 2)
    expect(posts).toEqual(['A', 'A'])
    expect((await rpc()).groups.find(g => g.id === a.group)).toMatchObject({ inFlight: 1, limit: 1 })
  }
  return { host, rpc, a, posts, occupy, chat, release: reply.resolve }
}

it.each([
  { name: 'B 未换钥，按顺序用 B', replace: false, target: 'B' },
  { name: 'B 同名换钥，跳过 B 用未变的 C', replace: true, target: 'C' },
])('Go A 满时保温，$name', async ({ replace, target }) => {
  const { host, rpc, posts, occupy, chat } = await open(true)
  await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
  if (replace) host.changeCredential('POOL_GO_B', keys.B2)
  await settle()
  await occupy()
  await vi.advanceTimersByTimeAsync(1_000)
  await settle(() => host.ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
  const after = await rpc(), warmed = posts.slice(2)
  expect(after.capacity.totalInFlight).toBe(1)
  // A 仍忙。新会话应能用当前的 B，排除 B 本来就不可用导致的空过。
  await chat('fresh', '新会话')
  expect(posts.slice(2 + warmed.length)).toEqual([replace ? 'B2' : 'B'])
  expect(warmed, JSON.stringify(after.keepWarm)).toEqual([target])
  expect(host.requests[2]!.body).toMatchObject({ max_tokens: 1, messages: host.requests[0]!.body.messages })
  expect(after.keepWarm?.warms).toBe(1)
})

it.each([
  { name: '停用原行', set: { enabled: false } },
  { name: '原行改绑到 B', set: { providerRef: 'opencode-go-2' } },
])('管理页$name，立即中断 A 的保温并释放席位', async ({ set }) => {
  const { host, rpc, a, posts, release } = await open(false)
  await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
  await settle(() => host.requests.length < 2)
  expect(posts).toEqual(['A', 'A'])
  const warm = host.prepared[1]!
  expect(warm).toMatchObject({ maxTokens: 1, signal: { aborted: false } })
  expect((await rpc()).capacity.totalInFlight).toBe(1)
  const saved = await rpc({ kind: 'changePlan', change: { key: a.id, set } })
  expect(saved.endpointPlan.endpoints.find(row => row.id === a.id)).toMatchObject({ enabled: true, ...set })
  await settle()
  // 不推进时钟，也不放行上游，防止超时或正常完成被当成撤销。
  const stopped = { aborted: warm.signal!.aborted, inFlight: (await rpc()).capacity.totalInFlight }
  release()
  await settle()
  expect(stopped).toEqual({ aborted: true, inFlight: 0 })
  expect((await rpc()).keepWarm?.warms).toBe(0)
  expect(posts).toEqual(['A', 'A'])
})
