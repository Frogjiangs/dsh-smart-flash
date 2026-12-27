/** atk-a · 轴1/3：即点即存开关在宿主上的并发拨动（离线桩，任何 api.deepseek.com 请求都会被记下并失败）。
 * 官方开着 → 同一份旧计划同时发出「关官方」和「拨一个订阅账号」（两种先后顺序都试）→ 官方必须是关；之后订阅全部限流，
 * 也不得再有一个官方请求或查余额；日志里有官方开关的记录、没有 key。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { switchPlan } from '../endpoint-ui/switch-plan.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { LOG_DIR } from '../../../subscription/run-log.ts'
import { request } from '../../../src/client/remote.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
const open: Array<{ close(): Promise<unknown> }> = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }) })
afterEach(async () => { vi.useRealTimers(); for (const h of open.splice(0).reverse()) await h.close() })
const DS_KEY = 'sk-' + '0123456789abcdef'.repeat(2)
const officialRows: Record<string, number> = {}

async function send(ctx: Context, id: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), 4_000)
  let done = false
  const work = (async () => {
    try {
      for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id), signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
    } catch (e) { return { error: String(e) } } finally { clearTimeout(t); done = true }
    return chunks.at(-1)
  })()
  await clockUntil(() => done, 10_000)
  return await work
}
async function panelOf(host: Host, id: string) {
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
  return (command: LiveCommand = { kind: 'read' }) => request(panel.ctx, id, command) as Promise<LiveView>
}

describe('atk-a · 官方开关并发拨动', () => {
  for (const order of ['off-first', 'sub-first'] as const) {
    it(`同一份旧计划并发「关官方」+「拨订阅」（${order}）：官方是关，之后订阅全限流也 0 个官方请求`, async () => {
      let limited = false
      const host = await hostFixture(call => limited
        ? new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } })
        : textReply(call.body.model, 'ok'), {
        providers: { deepseek: { apiKeyEnv: 'ATKA_DS', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }] } as never },
        credentials: { ATKA_DS: DS_KEY },
      })
      open.push(host)
      const fork = await host.ctx.plugin(Flash)
      const sid = `atk-a-official-${order}`
      await host.create(sid)
      const panel = await panelOf(host, sid)
      let view = await panel()
      const off = view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
      view = await panel({ kind: 'setOfficial', on: true, id: off.id })
      expect(view.endpointPlan.endpoints.find(e => e.id === off.id)).toMatchObject({ enabled: true })
      const stale = view.endpointPlan
      const go = stale.endpoints.find(e => e.route === 'go')!
      const pSub = switchPlan(stale, go.id, false)!
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ const offCmd = { kind: 'setOfficial' as const, on: false }
      const subCmd = { kind: 'saveEndpoints' as const, plan: pSub }
      const first = order === 'off-first' ? offCmd : subCmd
      const second = order === 'off-first' ? subCmd : offCmd
      const results = await Promise.allSettled([panel(first), panel(second)])
      console.log(`[atk-a] ${order}:`, JSON.stringify(results.map(r => r.status === 'fulfilled' ? 'ok' : String((r as PromiseRejectedResult).reason).slice(0, 80))))
      view = await panel()
      expect(view.endpointPlan.endpoints.find(e => e.id === off.id)?.enabled).toBe(false)
      const dsBefore = host.fetched.filter(u => /deepseek/i.test(u)).length
      limited = true
      for (let i = 0; i < 3; i++) await send(host.ctx, sid)
      await panel({ kind: 'refresh' })
      const dsAfter = host.fetched.filter(u => /deepseek/i.test(u))
      console.log(`[atk-a] ${order}: deepseek fetches before OFF=${dsBefore}, after OFF=${dsAfter.length - dsBefore}`, JSON.stringify(dsAfter.slice(dsBefore)))
      expect(dsAfter.length - dsBefore).toBe(0)
      vi.useRealTimers()
      await fork.dispose()
      const dir = join(host.home, 'state', 'smart-flash-subscriptions', LOG_DIR)
      const text = existsSync(dir) ? readdirSync(dir).map(n => readFileSync(join(dir, n), 'utf8')).join('') : ''
      const cmds = text.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter((r: { k: string; name?: string }) => r.k === 'cmd' && r.name === 'official')
      console.log(`[atk-a] ${order}: official cmd rows`, JSON.stringify(cmds))
      officialRows[order] = cmds.length
      expect(text).not.toContain(DS_KEY.slice(3, 15))
    }, 60_000)
  }
  it('【非阻断·复现】sub-first 里官方已当场关掉（lines.save 抛「已关闭…其他改动没存上」），日志也该有这次 official=0', () => {
    expect(officialRows['off-first']).toBe(2)
    expect(officialRows['sub-first']).toBe(2)
  })
})
