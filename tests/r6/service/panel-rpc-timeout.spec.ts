/** 0.2.27 · 面板命令不被宿主卡死（atk-school-cq F3）：每条面板 RPC 回执前要读一遍各线路的模型窗口，
 * 宿主在 resolveModelInfo 上卡住（连给它的中止信号也不理）时，回执最多多等约 2 秒，命令本身照常生效，
 * 下一条命令不会因为上一条没回来而被「上一操作仍在进行」挡住。整插件、离线。
 * 0.3.0：面板命令本身不再读线路模型窗口（只用缓存），所以这里由 DSH 自己的逻辑模型查询（resolveModelInfo →
 * 各线路窗口）去碰那个卡住的宿主，同时面板照常发命令：卡住的查询绝不挡面板。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { request } from '../../../src/client/remote.ts'
import { hostFixture, textReply } from './host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }) })
afterEach(async () => { vi.useRealTimers(); await Promise.all(open.splice(0).map(h => h.close())) })
const sleep = (ms: number) => new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), ms))
async function drive<T>(work: Promise<T>, maxMs = 10_000): Promise<T> {
  let done = false
  const p = work.finally(() => { done = true })
  await clockUntil(() => done, maxMs)
  return await p
}

async function ownerRpc(host: Awaited<ReturnType<typeof hostFixture>>, id: string) {
  const client = new Context()
  open.push({ close: () => client.fiber.dispose() })
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}

describe('面板命令回执不被宿主卡死', () => {
  it('宿主卡在线路模型信息上（不理中止）时，每条命令约 2 秒内回执且已生效，后面的命令照常', async () => {
    const host = await hostFixture(call => textReply(call.body.model))
    open.push(host)
    type Resolve = (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
    const llm = host.ctx.llm as unknown as { resolveModelInfo: Resolve }
    const real: Resolve = llm.resolveModelInfo.bind(llm)
    let hang = false
    let hung = 0
    llm.resolveModelInfo = (provider, model, signal) => {
      if (hang && provider !== LIVE_PROVIDER) { hung++; return new Promise(() => {}) }
      return real(provider, model, signal)
    }
    await host.ctx.plugin(Flash)
    const agent = await host.create('panel-rpc-timeout')
    const rpc = await ownerRpc(host, String(agent.session.id))
    expect((await rpc({ kind: 'read' })).pick).toBe('auto')

    hang = true
    // DSH asks for the logical model's window while the Host hangs on a line's model info.
    void host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL).catch(() => {})
    await vi.advanceTimersByTimeAsync(50)
    const steps: Array<[LiveCommand, (view: LiveView) => void]> = [
      [{ kind: 'pick', value: 'go' }, view => expect(view.pick).toBe('go')],
      [{ kind: 'setKeepAwake', enabled: false }, view => expect(view.keepAwake?.enabled).toBe(false)],
      [{ kind: 'pick', value: 'auto' }, view => expect(view.pick).toBe('auto')],
      [{ kind: 'read' }, view => expect(view.pick).toBe('auto')],
    ]
    for (const [command, check] of steps) {
      const t0 = Date.now()
      const reply = await drive(Promise.race([rpc(command), sleep(6_000)]))
      expect(reply, command.kind).not.toBe('hung')
      expect(Date.now() - t0).toBeLessThan(5_000)
      check(reply as LiveView)
    }
    expect(hung).toBeGreaterThan(0)

    // Once the Host answers again, the next command reads the windows as before.
    hang = false
    const t0 = Date.now()
    await drive(rpc({ kind: 'read' }))
    expect(Date.now() - t0).toBeLessThan(1_500)
  }, 40_000)
})
