import { expect, it, onTestFinished, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import type { PlanChange } from '../../../subscription/plan-change.ts'
import { settle } from '../clock.ts'
import { GO, sse } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

const spare = 'opencode-go-2', goRef = 'A10_FIXTURE_GO', ollamaRef = 'A10_FIXTURE_OLLAMA'
const keys = {
  go: 'fixture-go', spare: 'fixture-spare-go', refill: 'fixture-refilled-go',
  ollama: 'fixture-ollama', replacement: 'fixture-replaced-ollama',
}
const original = 'ORIGINAL_PROMPT', next = 'EXPLICIT_FOLLOWUP'

async function open(route: 'go' | 'ollama' = 'go') {
  const host = await hostFixture(({ body }) => sse(body.model, [
    { delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' },
  ], { prompt: 8_000, completion: 1 }), {
    credentials: { [goRef]: keys.go, [ollamaRef]: keys.ollama, SPARE_GO: keys.spare },
    providers: route === 'go' ? { [spare]: {
      apiKeyEnv: 'SPARE_GO', api: 'openai-completions', baseURL: GO.baseURL,
      models: [{ id: GO.model, contextWindow: 128_000, maxTokens: 65_536 }],
    } } : {},
  })
  onTestFinished(async () => {
    try { await host.close() } finally { vi.useRealTimers() }
  })

  const offline = globalThis.fetch
  const posts: { account: string; old: boolean; fresh: boolean; warm: boolean }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') {
      const auth = req.headers.get('authorization')
      const account = Object.entries(keys).find(([, key]) => auth === 'Bearer ' + key)?.[0] ?? 'unknown'
      const body = await req.clone().json() as { messages: unknown[]; max_tokens?: number; max_completion_tokens?: number }
      const messages = JSON.stringify(body.messages)
      posts.push({ account, old: messages.includes(original), fresh: messages.includes(next),
        warm: (body.max_tokens ?? body.max_completion_tokens) === 1 })
    }
    return offline(req)
  })
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 18), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { ctx } = host, sessionId = 'warm-account-switch'
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const agent = await host.create(sessionId)
  const view = (command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const change = (change: PlanChange) => view({ kind: 'changePlan', change })
  await view({ kind: 'pick', value: route })
  await followup(agent, original + ' 首轮长消息。'.repeat(1_000))
  const before = await view()
  const row = before.endpointPlan.endpoints.find(e => e.route === route && e.enabled)!
  expect(before.keepWarm).toMatchObject({ on: true, here: true, warms: 0 })
  expect(posts).toEqual([{ account: route, old: true, fresh: false, warm: false }])
  const elapsed = route === 'go' ? 239_000 : 60_000
  await vi.advanceTimersByTimeAsync(elapsed)
  expect(posts).toHaveLength(1)

  async function check(nextAccount?: keyof typeof keys) {
    await vi.advanceTimersByTimeAsync(240_000 - elapsed)
    await settle(() => ctx.get('smartFlashSubscriptions')!.view(sessionId).capacity.totalInFlight > 0)
    const idle = await view(), background = posts.slice(1)
    expect(idle.capacity.totalInFlight).toBe(0)
    // 同一会话只有明确追问才能带历史给新账号。逐笔核对，不能只看最后一笔。
    if (nextAccount) {
      const start = posts.length
      await followup(agent, next)
      expect(posts.slice(start)).toEqual([{ account: nextAccount, old: true, fresh: true, warm: false }])
      expect((await view()).capacity.totalInFlight).toBe(0)
    }
    expect(background).toEqual([])
    expect(idle.keepWarm?.warms).toBe(0)
    expect(Object.values(idle.keepWarm?.skipped ?? {}).some(count => count > 0)).toBe(true)
    return idle
  }
  return { host, view, change, before, row, check }
}

it('Go 原行改绑另一提供商，等到追问才用新账号', async () => {
  const { row, change, check } = await open()
  const edited = await change({ key: row.id, set: { providerRef: spare } })
  expect(edited.endpointPlan.endpoints.find(e => e.id === row.id)).toMatchObject({ providerRef: spare, enabled: true })
  await check('spare')
})

it('手选 Ollama 后不再保温 Go 的旧消息', async () => {
  const { view, check } = await open()
  expect((await view({ kind: 'pick', value: 'ollama' })).pick).toBe('ollama')
  await check('ollama')
})

it('停用最后一条 Go 后停止保温', async () => {
  const { row, change, check } = await open()
  const edited = await change({ key: row.id, set: { enabled: false } })
  expect(edited.endpointPlan.endpoints.find(e => e.id === row.id)?.enabled).toBe(false)
  await check()
})

it('首轮之后才加入的 Go 密钥不能接手已删除原行的保温', async () => {
  const { row, change, check } = await open()
  await change({ addKey: row.group, providerRef: spare })
  const edited = await change({ remove: [row.id], seen: [row.providerRef ?? ''] })
  expect(edited.endpointPlan.endpoints.find(e => e.id === row.id)).toBeUndefined()
  expect(edited.endpointPlan.endpoints).toContainEqual(expect.objectContaining({ providerRef: spare, enabled: true }))
  await check('spare')
})

it.each([
  { name: '仅清空', refill: false },
  { name: '清空后同名重填', refill: true },
])('Go 密钥$name，旧消息不再保温', async ({ refill }) => {
  const { host, check } = await open()
  host.changeCredential(goRef)
  await settle()
  if (refill) host.changeCredential(goRef, keys.refill)
  await check(refill ? 'refill' : undefined)
})

it('Ollama 不共享缓存，同名直接换钥后等到追问才用新密钥', async () => {
  const { host, before, check } = await open('ollama')
  host.changeCredential(ollamaRef, keys.replacement)
  const idle = await check('replacement')
  expect(idle.pick).toBe('ollama')
  expect(idle.endpointPlan.endpoints).toEqual(before.endpointPlan.endpoints)
})
