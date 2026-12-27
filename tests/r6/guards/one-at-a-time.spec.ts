/** 同一个会话同时只许有一笔主请求。守不住的话，同一步会发两遍：额度用两份，工具也跑两遍。整个插件、真会话、假上游。 */
import { afterEach, expect, it } from 'vitest'
import { within } from '../clock.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { SUBSCRIPTIONS_SERVICE, type SmartFlashSubscriptions } from '../../../subscription/bridge-port.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

/** 上游每一笔都等 go() 才答。 */
async function setup(id: string) {
  const waiting: Array<() => void> = []
  const host = await hostFixture(async call => {
    await new Promise<void>(done => waiting.push(done))
    return textReply(call.body.model)
  })
  open.push(host)
  await host.ctx.plugin(Flash)
  await host.create(id)
  const send = async (purpose?: string) => {
    const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const chunks: StreamChunk[] = []
    for await (const c of call.stream({
      ...call.config, sessionId: SessionId(id), ...purpose ? { purpose } : {},
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) chunks.push(c)
    const last = chunks.at(-1)
    return last?.type !== 'finish' ? 'none' : last.reason.kind === 'error' ? last.reason.failure.message : last.reason.kind
  }
  const arrived = async (n: number) => {
    await within(8_000, () => host.requests.length >= n)
    if (host.requests.length < n) throw Error(`上游只收到 ${host.requests.length} 笔，等的是 ${n} 笔`)
  }
  const go = () => { for (const done of waiting.splice(0)) done() }
  const access = () => host.ctx.get(SUBSCRIPTIONS_SERVICE as never) as unknown as SmartFlashSubscriptions
  return { host, send, arrived, go, access }
}
const soon = () => new Promise(r => setTimeout(r, 300))

it('上一笔还没答完，再来一笔主请求：当场回绝，上游只收到一笔；答完以后照常能发', async () => {
  const { host, send, arrived, go } = await setup('guard-one-0001')
  const first = send()
  await arrived(1)
  expect(await send()).toContain('上一条还没结束')
  expect(host.requests).toHaveLength(1)
  go()
  expect(await first).toBe('stop')
  const next = send()
  await arrived(2)
  go()
  expect(await next).toBe('stop')
}, 30_000)

it('两笔同时进来、都还没拿到座位：也只有一笔发出去，另一笔的座位还回来', async () => {
  const { host, send, arrived, go, access } = await setup('guard-one-0002')
  const both = Promise.all([send(), send()])
  await arrived(1)
  await soon()
  expect(host.requests).toHaveLength(1)
  const busy = () => access().view('guard-one-0002').endpoints.reduce((n, e) => n + (e.inFlight), 0)
  await within(8_000, () => busy() === 1)
  expect(busy()).toBe(1)
  go()
  const ends = await both
  expect(ends.filter(e => e === 'stop')).toHaveLength(1)
  expect(ends.filter(e => e.includes('上一条还没结束'))).toHaveLength(1)
  expect(busy()).toBe(0)
}, 30_000)

it('起标题这类附带的小请求不算主请求，不受影响', async () => {
  const { host, send, arrived, go } = await setup('guard-one-0003')
  const main = send()
  await arrived(1)
  const side = send('session-title')
  await arrived(2)
  go()
  expect(await Promise.all([main, side])).toEqual(['stop', 'stop'])
  expect(host.requests).toHaveLength(2)
}, 30_000)

it('T3 那边指定一条没登记的线路：当场回绝，选择不变', async () => {
  const { access } = await setup('guard-one-0004')
  const before = access().view('guard-one-0004').pick
  expect(() => access().pick('guard-one-0004', 'someone-elses-api', 't3')).toThrow('只能选自动')
  expect(access().view('guard-one-0004').pick).toBe(before)
}, 30_000)
