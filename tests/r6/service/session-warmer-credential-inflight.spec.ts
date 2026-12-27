import { expect, it, onTestFinished, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { settle } from '../clock.ts'
import { sse } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

const ref = 'A10_FIXTURE_OLLAMA', oldKey = 'fixture-before-change', newKey = 'fixture-after-change'
const prompt = '换钥前的长消息。'.repeat(600), next = '换钥后明确追问'
const interval = 4 * 60_000

// 只换同一个引用的值。上游收到指定的 POST 后先不回包，直到测试放行。
async function open(hold: '前台' | '保温') {
  const reply = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }, index) => {
    if (index === (hold === '前台' ? 0 : 1)) await reply.promise
    return sse(body.model, [
      { delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' },
    ], { prompt: 8_000, completion: 1 })
  }, { credentials: { [ref]: oldKey } })
  onTestFinished(async () => {
    reply.resolve()
    try { await host.close() } finally { vi.useRealTimers() }
  })

  const offline = globalThis.fetch, keys: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') {
      const auth = req.headers.get('authorization')
      keys.push(auth === 'Bearer ' + oldKey ? '旧' : auth === 'Bearer ' + newKey ? '新' : '未知')
    }
    return offline(req)
  })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { ctx } = host, sessionId = 'warm-credential-inflight'
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const agent = await host.create(sessionId)
  const view = (command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  await view({ kind: 'pick', value: 'ollama' })
  return { host, agent, view, keys, release: reply.resolve }
}

it('前台发出后同名换钥，迟到的成功回复不能登记保温，直到用户再次发言', async () => {
  const { host, agent, view, keys, release } = await open('前台')
  const pending = followup(agent, prompt)
  await settle(() => host.requests.length === 0)
  expect(keys).toEqual(['旧'])
  expect(await view()).toMatchObject({ capacity: { totalInFlight: 1 }, keepWarm: { on: true, sessions: 0 } })
  host.changeCredential(ref, newKey)
  await settle()
  release()
  await pending
  const late = await view()
  expect(late.receipts).toMatchObject([{ route: 'ollama', state: 'ok', input: 8_000 }])
  await vi.advanceTimersByTimeAsync(interval)
  const idle = await view(), cut = keys.length
  const beforeNext = {
    registered: late.keepWarm?.sessions, posts: keys.slice(1), warms: idle.keepWarm?.warms,
    inFlight: idle.capacity.totalInFlight,
  }

  // 同一会话的下一次前台允许带历史。随后保温必须用这一次的完整消息。
  await followup(agent, next)
  expect(keys.slice(cut)).toEqual(['新'])
  const latest = host.requests.at(-1)!.body.messages
  expect(JSON.stringify(latest)).toContain(next)
  expect((await view()).keepWarm).toMatchObject({ on: true, here: true, sessions: 1 })
  await vi.advanceTimersByTimeAsync(interval)
  const resumed = await view()
  expect(keys.slice(cut)).toEqual(['新', '新'])
  expect(host.requests.at(-1)!.body.messages).toEqual(latest)
  expect(resumed.keepWarm?.warms).toBe(idle.keepWarm!.warms + 1)
  expect(resumed.capacity.totalInFlight).toBe(0)
  expect(beforeNext).toEqual({ registered: 0, posts: [], warms: 0, inFlight: 0 })
})

it('保温已经发出时同名换钥，立即取消并归还席位，迟到回包也不能续保', async () => {
  const { host, agent, view, keys, release } = await open('保温')
  await followup(agent, prompt)
  await vi.advanceTimersByTimeAsync(interval)
  await settle(() => host.requests.length < 2)
  expect(keys).toEqual(['旧', '旧'])
  const warm = host.prepared.at(-1)!
  expect(warm).toMatchObject({ maxTokens: 1, signal: { aborted: false } })
  expect((await view()).capacity.totalInFlight).toBe(1)
  host.changeCredential(ref, newKey)
  await settle()
  const stopped = { aborted: warm.signal!.aborted, inFlight: (await view()).capacity.totalInFlight }
  release()
  await settle()
  await vi.advanceTimersByTimeAsync(interval)
  const idle = await view()
  expect({ ...stopped, posts: keys.slice(2), sessions: idle.keepWarm?.sessions, warms: idle.keepWarm?.warms })
    .toEqual({ aborted: true, inFlight: 0, posts: [], sessions: 0, warms: 0 })
})
