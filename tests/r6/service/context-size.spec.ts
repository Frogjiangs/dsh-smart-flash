/**
 * 0.2.21（真实使用中发现，12-16 17:51）：Smart Flash 一直报 12.8 万上下文、默认预留 6.5 万输出，
 * DSH 再留 6.5 万余量就成了负数，于是长会话压缩不了，换过别的模型的会话也换不回来。
 * 现在按在用线路里最小的那个如实报，并保证减掉两处预留以后还有余地。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { defaultOutput } from '../../../subscription/compaction.ts'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { hostFixture, OLLAMA_MODEL, textReply } from './host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })
/** DSH 的算法（dsh-compaction-basic resolveCompactSpec，余量默认 65,536）。 */
const room = (window: number, output: number) => window - output - 65_536

async function declared(ollamaWindow: number) {
  const host = await hostFixture(call => textReply(call.body.model), {
    providers: { 'ollama-cloud': { apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: ollamaWindow, maxTokens: 65_536 }] } as never },
  })
  open.push(host)
  await host.ctx.plugin(Flash)
  const info = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
  return { window: info.context!.contextWindow!, output: info.defaultMaxTokens! }
}

describe('Smart Flash 报给 DSH 的上下文大小', () => {
  it('百万窗口接受 393216 输出，给压缩保留 65536，压缩点和实际日用一致', async () => {
    const { window, output } = await declared(1_000_000)
    expect(window).toBe(1_000_000)
    expect(output).toBe(393_216)
    expect(room(window, output)).toBe(541_248)
  })

  it('有一条只有 20 万：按最小的报，请求落到哪条都装得下', async () => {
    expect((await declared(200_000)).window).toBe(200_000)
  })

  it('有一条只有 12.8 万：少留一点输出，照样压缩得了', async () => {
    const { window, output } = await declared(128_000)
    expect(window).toBe(128_000)
    expect(room(window, output)).toBeGreaterThan(32_000)
  })

  // DSH 的用量圈是「已经聊了多少 ÷ 报的大小」：账号一关就改报 12.8 万，14 万字的对话当场变成 100%。
  it.each([['两条都在 DSH 里', {}], ['另一条开着，但 DSH 里没有', { 'opencode-go': undefined }]])('账号全关掉，报的和开着时一样大；重启以后也一样 · %s', async (_name, others) => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: { ...others, 'ollama-cloud': { apiKeyEnv: 'A10_FIXTURE_OLLAMA',
      api: 'openai-completions', baseURL: 'https://ollama.com/v1', models: [{ id: OLLAMA_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] } } as never })
    open.push(host)
    let plugin = await host.ctx.plugin(Flash)
    await host.create('c')
    const rpc = (command: LiveCommand) => host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'c', command } }) as Promise<LiveView>
    const size = async () => (await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context!.contextWindow!
    const on = await size()
    expect(on).toBeGreaterThan(128_000)
    const plan = structuredClone((await rpc({ kind: 'read' })).endpointPlan)
    for (const e of plan.endpoints) if (host.ctx.llm.listProviders().some(p => p.id === e.providerRef)) e.enabled = false
    await rpc({ kind: 'saveEndpoints', plan })
    expect([await size(), (await rpc({ kind: 'read' })).compaction!.declaredWindow]).toEqual([on, on])
    await plugin.dispose()
    plugin = await host.ctx.plugin(Flash)
    expect(await size()).toBe(on)
  })

  it('个人版大窗口输出保留到升级后，小窗口与平衡档沿用原预算', () => {
    expect(defaultOutput(128_000)).toBe(16_000)
    expect(defaultOutput(256_000)).toBe(65_536)
    expect(defaultOutput(512_000)).toBe(65_536)
    expect(defaultOutput(1_048_576)).toBe(393_216)
  })

  it('任何可用的大小都留得出余地', () => {
    for (const window of [128_000, 131_072, 163_840, 196_608, 200_000, 262_144, 1_000_000, 1_048_576])
      expect(room(window, defaultOutput(window)), String(window)).toBeGreaterThan(32_000)
  })
})
