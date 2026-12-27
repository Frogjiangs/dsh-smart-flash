/** 用户已经按了停止，请求才走到智能订阅：什么都不发，也不占座位；下一句话照常能发。整个插件、真会话、假上游。 */
import { afterEach, expect, it } from 'vitest'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { SUBSCRIPTIONS_SERVICE, type SmartFlashSubscriptions } from '../../../subscription/bridge-port.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease } from '../../../subscription/contracts.ts'
import { adapterHost, FakeRouter, GO, text } from '../history/fixture.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

async function setup(id: string) {
  const host = await hostFixture(call => textReply(call.body.model))
  open.push(host)
  await host.ctx.plugin(Flash)
  await host.create(id)
  const send = async (signal: AbortSignal, purpose?: string) => {
    const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const chunks: StreamChunk[] = []
    try {
      for await (const c of call.stream({
        ...call.config, sessionId: SessionId(id), signal, ...purpose ? { purpose } : {},
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) chunks.push(c)
    } catch { return 'aborted' }
    const last = chunks.at(-1)
    return last?.type === 'finish' ? last.reason.kind : 'none'
  }
  const access = host.ctx.get(SUBSCRIPTIONS_SERVICE as never) as unknown as SmartFlashSubscriptions
  const seats = () => access.view(id).endpoints.reduce((n, e) => n + e.inFlight, 0)
  return { host, send, seats }
}

it.each([['主请求', undefined], ['压缩', 'compaction'], ['起标题', 'session-title']] as const)('%s：停止在前，一笔都不发', async (_name, purpose) => {
  const { host, send, seats } = await setup('guard-stop-0001')
  expect(await send(AbortSignal.abort(), purpose)).toBe('aborted')
  await new Promise(r => setTimeout(r, 200))
  expect(host.requests).toHaveLength(0)
  expect(seats()).toBe(0)
  expect(await send(new AbortController().signal)).toBe('stop')
  expect(host.requests).toHaveLength(1)
}, 30_000)

it('刚开口、还在查线路时按了停止：一笔都不发，座位不占', async () => {
  const { host, send, seats } = await setup('guard-stop-0002')
  for (const turns of [0, 1, 2, 4, 8, 16]) {
    const stop = new AbortController()
    const end = send(stop.signal)
    for (let i = 0; i < turns; i++) await Promise.resolve()
    stop.abort()
    expect(await end, `第 ${turns} 拍停`).toBe('aborted')
  }
  await new Promise(r => setTimeout(r, 200))
  expect(host.requests).toHaveLength(0)
  expect(seats()).toBe(0)
}, 30_000)

/** 座位到手和按停止撞在一起。漏还一次，这个账号就一直少一路。 */
class Stopping extends FakeRouter {
  readonly stop = new AbortController()
  readonly returned: string[] = []
  admitted = 0
  constructor(private readonly when: '座位递来的同一刻' | '正在准备请求' | '已经不等了，座位才到') { super() }
  override acquire(): Promise<LiveLease> {
    const lease = {
      endpointId: 'row', route: 'go', ...GO, billing: 'subscription',
      effort: () => { if (this.when === '正在准备请求') this.stop.abort() },
      admit: () => { this.admitted++; return true }, finish: ({ state }: { state: string }) => { this.returned.push(state) },
    } as unknown as LiveLease
    if (this.when === '座位递来的同一刻') this.stop.abort()
    if (this.when !== '已经不等了，座位才到') return Promise.resolve(lease)
    setTimeout(() => this.stop.abort(), 20)
    return new Promise(done => setTimeout(() => done(lease), 60))
  }
}
it.each(['座位递来的同一刻', '正在准备请求', '已经不等了，座位才到'] as const)('%s按了停止：什么都不发，座位还回去一次', async when => {
  const router = new Stopping(when), host = await adapterHost(call => text(call.body.model), router)
  open.push(host)
  const chunks = await host.run({
    signal: router.stop.signal, reasoningEffort: 'high' as never,
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] })],
  })
  await new Promise(r => setTimeout(r, 100))
  expect(router.stop.signal.aborted).toBe(true)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  expect(host.wire.calls).toHaveLength(0)
  expect(router).toMatchObject({ admitted: 0, returned: ['unsent'] })
})
