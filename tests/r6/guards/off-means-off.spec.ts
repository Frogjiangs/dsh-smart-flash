/** 关掉就是关掉：面板上关「防睡眠」当场见效，停用插件也一样。整个插件、真面板连接、真会话，上游和电源是假的。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { within } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { request } from '../../../src/client/remote.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { hostFixture, textReply, type WireCall } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { vi.useRealTimers(); for (const h of open.splice(0).reverse()) await h.close() })

async function setup(id: string, reply: (call: WireCall) => Response | Promise<Response>, options: object, before?: (ctx: Context) => void) {
  const host = await hostFixture(reply)
  open.push(host)
  before?.(host.ctx)
  const plugin = await host.ctx.plugin(Flash, options as never) as unknown as { dispose(): Promise<void> }
  const agent = await host.create(id)
  const client = new Context()
  open.push({ close: () => client.fiber.dispose() })
  const conn = host.ctx.get('connection')!, api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const seat = client.plugin({ inject: ['remote'], apply() {} })
  await seat
  const panel = (command: LiveCommand = { kind: 'read' }) => request(seat.ctx, id, command) as Promise<LiveView>
  return { host, plugin, agent, panel }
}
async function until(check: () => boolean, what: string) {
  await within(8_000, check)
  if (!check()) throw Error('一直没等到：' + what)
}
/** 宿主都起好了，往后要算缓冲、算等多久：换成假时钟，电脑卡一下也不会先到点。 */
const stopTheClock = () => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) }

describe('防睡眠：不需要了就放开，不然电脑一直不睡', () => {
  async function running(graceMs: number) {
    let held = false, answer!: () => void
    const t = await setup('guard-awake', async call => { await new Promise<void>(done => { answer = done }); return textReply(call.body.model) },
      { keepAwake: { platform: 'win32', graceMs, driver: { hold: () => { held = true; return 'active' }, release: () => { held = false } } } })
    const stop = new AbortController()
    const call = await t.host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const end = (async () => {
      try {
        for await (const _ of call.stream({ ...call.config, sessionId: SessionId('guard-awake'), signal: stop.signal,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)) { /* 读完 */ }
      } catch { /* 停止 */ }
    })()
    await until(() => t.host.requests.length === 1, '请求发出去')
    expect(held, '请求在跑，电脑不许睡').toBe(true)
    return { ...t, stop, end, answer: () => answer(), held: () => held }
  }

  it('答完以后，过了缓冲时间就放开', async () => {
    const t = await running(60_000)
    stopTheClock()
    t.answer()
    await t.end
    await vi.advanceTimersByTimeAsync(59_000)
    expect(t.held()).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.held()).toBe(false)
  }, 30_000)

  it('按了停止：马上放开，不等缓冲', async () => {
    const t = await running(60_000)
    t.stop.abort()
    await t.end
    await until(() => !t.held(), '放开')
  }, 30_000)

  it('请求还在跑就关掉开关：当场放开，面板也写着关', async () => {
    const t = await running(60_000)
    expect((await t.panel({ kind: 'setKeepAwake', enabled: false })).keepAwake).toMatchObject({ enabled: false })
    expect(t.held()).toBe(false)
    t.answer()
    await t.end
    expect(t.held()).toBe(false)
  }, 30_000)

  it.each(['请求还在跑', '刚答完、还在缓冲时间里'])('%s就停用插件：当场放开', async when => {
    const t = await running(60_000)
    if (when !== '请求还在跑') { t.answer(); await t.end }
    expect(t.held()).toBe(true)
    await t.plugin.dispose()
    expect(t.held()).toBe(false)
    t.answer()
    await t.end
  }, 30_000)
})
