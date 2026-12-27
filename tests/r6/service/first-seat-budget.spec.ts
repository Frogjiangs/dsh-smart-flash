/** 用户自己的新消息一直排（最多 6 小时），T3、压缩和已经付过官方的重做仍是两分钟。
 * 真实 step.ts、LlmRuntime 和 pi-ai；路由和上游都在内存里，只看步骤层交给路由的参数。
 * 最后一题走真实插件入口，核对截止时间能原样到达 Lines。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveAcquireHandover, type LiveLease, type LiveRouting } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE as OFFICIAL } from '../../../subscription/channels.ts'
import type { EndpointConfig } from '../../../src/endpoints.ts'
import type { LiveAdapterHooks } from '../../../subscription/live-state.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { DEEPSEEK, GO, broken, status, text } from '../history/fixture.ts'
import { call, injected, live, prompt, result, words } from '../history/messages.ts'
import { chatReply, followup, hostFixture, textReply } from './host-fixture.ts'

const T0 = Date.UTC(2026, 11, 21, 23), MIN = 60_000, HOUR = 60 * MIN
const OWNER = 'owner'
const LONG = T0 + 6 * HOUR, SHORT = T0 + 2 * MIN

const open: Array<() => Promise<void>> = []
// 只固定日期，计时器照常走：真实的流和适配器不受影响。
beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['Date'] }) })
afterEach(async () => {
  try { for (const close of open.splice(0).reverse()) await close() } finally { vi.useRealTimers() }
})

type Ask = { signal: AbortSignal; purpose?: string; options: LiveAcquireHandover }
type Finish = Parameters<LiveLease['finish']>[0]

/** `paid`：路由给官方余额席位。`gate`：第一笔先不给席位，等它放行。 */
async function rig(replies: ((model: string) => Response)[] = [], o: { hooks?: LiveAdapterHooks; paid?: boolean; lines?: Lines; gate?: Promise<void> } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-first-seat-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  open.push(async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })
  const line = o.paid ? DEEPSEEK : GO
  const sent: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const to = o.lines && req.url === DEEPSEEK.baseURL + '/chat/completions' ? DEEPSEEK : line
    if (req.method !== 'POST' || req.url !== to.baseURL + '/chat/completions') throw Error('offline only: ' + req.url)
    sent.push(req.url)
    return (replies.shift() ?? text)(to.model)
  })
  ctx.provide('credentials', { resolve: async () => ({ value: 'offline-placeholder' }) })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: {
    [GO.provider]: { apiKeyEnv: 'FIRST_SEAT_GO', models: [{ id: GO.model }] },
    [DEEPSEEK.provider]: { apiKeyEnv: 'FIRST_SEAT_DS', api: 'openai-completions', baseURL: DEEPSEEK.baseURL,
      models: [{ id: DEEPSEEK.model, contextWindow: 128_000, maxTokens: 65_536 }] },
  } })
  const asks: Ask[] = []
  const finished: Finish[] = []
  const router: LiveRouting = {
    async acquire(_id, signal, _required, purpose, options) {
      asks.push({ signal, options: options ?? {}, ...purpose === undefined ? {} : { purpose } })
      if (o.lines) return o.lines.acquire(_id, signal, _required, purpose, { ...options, primary: purpose === undefined })
      const n = asks.length
      if (n === 1) await o.gate
      // 和真路由一样：只许走订阅时，不给官方席位。
      if (o.paid && options?.subscriptionOnly) throw Error('没有线路能接这条消息')
      return {
        endpointId: `line-${n}`, route: o.paid ? 'deepseek-api' : 'go', ...line,
        ...o.paid ? { billing: 'payg' as const, paidApproved: true } : { billing: 'subscription' as const },
        admit: () => true, finish: r => { finished.push(r) },
      }
    },
  }
  const hooks = 'hooks' in o ? o.hooks : { watched: () => true }
  await ctx.plugin({ name: 'first-seat', inject: ['llm'], apply: (c: Context) => installLiveAdapter(c, router, undefined, hooks) })
  const run = async (messages: RequestMessage[], extra: Partial<GenerateOptions> = {}) => {
    const chunks: StreamChunk[] = []
    const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(OWNER), messages, ...extra } as GenerateOptions
    for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
    const last = chunks.at(-1)
    return last?.type === 'finish' ? last.reason.kind : undefined
  }
  return { asks, finished, sent, run }
}
const times = (asks: Ask[]) => asks.map(a => a.options.until)
const sourced = (kind: string) => createUserMessage({ source: { kind } as never, content: [{ type: 'text', text: 'go on' }] })

describe('每一种请求最多等到几时', () => {
  it('用户的新消息 6 小时；被 429 后换线重试用同一个截止，不重新算', async () => {
    const t = await rig([() => { vi.setSystemTime(T0 + 30_000); return status(429, { 'retry-after': '60' }) }])
    expect(await t.run([prompt('hi')])).toBe('stop')
    expect(times(t.asks)).toEqual([LONG, LONG])
    expect(t.finished.map(f => f.state)).toEqual(['refused', 'ok'])
  })

  const tool = [prompt('hi'), live('go', [call('c1')]), result('c1', 'done')]
  const user = [prompt('hi')]
  const later = [prompt('hi'), live('go', [words('ok')])]
  const cases: [string, number, RequestMessage[], Partial<GenerateOptions>, LiveAdapterHooks | undefined][] = [
    ['工具做完后的下一步：6 小时', LONG, tool, {}, { watched: () => true }],
    ['自动继续的目标：6 小时', LONG, [...later, sourced('goal')], {}, { watched: () => true }],
    ['重启后自动恢复：6 小时', LONG, [...later, sourced('session-auto-resume')], {}, { watched: () => true }],
    ['定时任务：6 小时', LONG, [...later, sourced('schedule')], {}, { watched: () => true }],
    ['子任务的第一步：6 小时', LONG, [injected('agent-message', 'task')], {}, { watched: () => true }],
    ['起标题：不等', T0, user, { purpose: 'title' as never }, { watched: () => true }],
    ['压缩：两分钟', SHORT, user, { purpose: 'compaction' as never }, { watched: () => true }],
    ['宿主说明不是用户自己的会话（子任务、T3、自动恢复中的目标）：两分钟', SHORT, user, {}, { watched: () => false }],
    ['宿主没有说明：两分钟', SHORT, user, {}, undefined],
  ]
  it.each(cases)('%s', async (_name, until, messages, extra, hooks) => {
    const t = await rig([], { hooks })
    expect(await t.run(messages, extra)).toBe('stop')
    expect(times(t.asks)).toEqual([until])
  })

  it('回答中途断开后重做同一步、用户再发一条新消息：都是 6 小时', async () => {
    const t = await rig([model => broken(model, [{ delta: { role: 'assistant', content: 'half' } }])])
    const step = [prompt('hi')]
    expect(await t.run(step)).toBe('error')
    expect(await t.run(step)).toBe('stop')
    expect(await t.run([...step, live('go', [words('ok')]), prompt('next')])).toBe('stop')
    expect(times(t.asks)).toEqual([LONG, LONG, LONG])
    expect(t.asks[1]!.options.avoidEndpoints, '确实是断线重做').toEqual(['line-1'])
  })

  it('这一步已经用过官方余额，再问一次：只等两分钟，由用户决定要不要再付', async () => {
    const t = await rig([], { paid: true })
    const step = [prompt('hi')]
    expect(await t.run(step)).toBe('stop')
    await t.run(step)
    expect(times(t.asks)).toEqual([LONG, SHORT])
    expect(t.asks[1]!.options, '确实是付费重做').toMatchObject({ subscriptionOnly: true, noQuotaWait: true })
  })
})

describe('等过两分钟，照常能停、能接着发', () => {
  it('第 130 秒才拿到席位：只发一次，正常答完', async () => {
    let go!: () => void
    const t = await rig([], { gate: new Promise<void>(r => { go = r }) })
    const answer = t.run([prompt('hi')])
    await vi.waitFor(() => expect(t.asks).toHaveLength(1))
    vi.setSystemTime(T0 + 130_000)
    expect([t.sent, t.asks[0]!.signal.aborted]).toEqual([[], false])
    go()
    expect(await answer).toBe('stop')
    expect([t.sent.length, t.asks.length, t.finished.map(f => f.state)]).toEqual([1, 1, ['ok']])
  })

  it('第 130 秒按停止：路由收到停止，一次都没发，晚到的席位退回', async () => {
    let go!: () => void
    const stop = new AbortController()
    const t = await rig([], { gate: new Promise<void>(r => { go = r }) })
    const answer = t.run([prompt('hi')], { signal: stop.signal })
    await vi.waitFor(() => expect(t.asks).toHaveLength(1))
    vi.setSystemTime(T0 + 130_000)
    stop.abort(Error('用户停止'))
    expect(await answer).toBe('aborted')
    expect(t.asks[0]!.signal.aborted).toBe(true)
    go()
    await vi.waitFor(() => expect(t.finished.map(f => f.state)).toEqual(['unsent']))
    expect([t.sent, t.asks.length]).toEqual([[], 1])
  })
})


describe('为自己的账号排过队拿到的订阅席位', () => {
  it.each([
    ['又被限流', true, 429], ['又遇到服务故障', true, 503], ['又被限流', false, 429], ['又遇到服务故障', false, 503],
  ] as const)('%s（官方开着 %s）：开着就走官方，关着就歇完再发，核对实际收到的 POST', async (_, on, failure) => {
    vi.useRealTimers()
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    const rows = [{ id: 'a', route: 'go', limit: 1 }, ...on ? [{ id: 'pay', route: OFFICIAL, limit: 2 }] : []]
    const plan = { revision: 1, groups: rows.map(r => ({ ...r, label: r.id })),
      endpoints: rows.map(r => ({ ...r, group: r.id, label: r.id, enabled: true,
        providerRef: r.route === OFFICIAL ? DEEPSEEK.provider : GO.provider, ...r.route === OFFICIAL ? { paidApproved: true } : {} })) }
    const target = (ep: EndpointConfig) => ({ route: ep.route, ...ep.route === OFFICIAL ? DEEPSEEK : GO })
    const lines = new Lines({ registry: DEFAULT_REGISTRY, target, store: {
      read: () => structuredClone(plan), save: p => p,
    }, check: async ep => ({ ...target(ep), account: ep.id, eligible: true, checkedAt: Date.now() }) })
    open.push(async () => lines.dispose())
    await lines.refresh(new AbortController().signal)
    const t = await rig([text, () => status(failure, {'retry-after': '60'})], { lines })
    expect(await t.run([prompt('seed')])).toBe('stop')
    const other = await lines.acquire('other', new AbortController().signal)
    expect([other.endpointId, other.admit()]).toEqual(['a', true])
    const response = t.run([prompt('again')])
    await vi.advanceTimersByTimeAsync(0)
    expect(lines.waiting(OWNER)).toMatchObject({ accountWait: true })
    await vi.advanceTimersByTimeAsync(40_000)
    other.finish({ state: 'ok' })
    await vi.advanceTimersByTimeAsync(500)
    const subUrl = GO.baseURL + '/chat/completions', payUrl = DEEPSEEK.baseURL + '/chat/completions'
    expect(t.sent).toEqual([subUrl, subUrl, ...on ? [payUrl] : []])
    expect([t.asks.at(-1)!.options.subscriptionOnly, lines.queued()]).toEqual([undefined, on ? 0 : 1])
    await vi.advanceTimersByTimeAsync(MIN)
    expect(await response).toBe('stop')
    expect(t.sent).toEqual([subUrl, subUrl, on ? payUrl : subUrl])
    expect([lines.queued(), lines.seatsOut()]).toEqual([0, 0])
  })
})

it('真实插件入口：用户会话的首笔和工具后的下一步都是 6 小时，发给子会话的话仍是两分钟', async () => {
  const sockets = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => { throw Error('offline only') })
  const acquire = vi.spyOn(Lines.prototype, 'acquire')
  open.push(async () => { acquire.mockRestore(); sockets.mockRestore() })
  const host = await hostFixture(({ body }, index) => index > 0 ? textReply(body.model) : chatReply(body.model, [
    { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } }] } },
    { delta: {}, finish: 'tool_calls' },
  ]))
  open.push(host.close)
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  host.ctx.tools.register(defineTool({
    name: 'look', description: 'offline look', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute() { return {} },
  } as never))
  await followup(await host.create(OWNER), 'hi')
  const child = await host.ctx.agents.create({
    sessionId: SessionId('child'), agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
    meta: { cwd: host.home, origin: 'subagent', parentSession: SessionId(OWNER) },
  })
  await followup(child.agent, 'task')
  const main = acquire.mock.calls.filter(c => c[3] === undefined)
  expect(main.map(([id, , , , o]) => [id, o?.primary, o?.until])).toEqual([
    [OWNER, true, LONG], [OWNER, true, LONG], ['child', false, SHORT],
  ])
  expect(sockets).not.toHaveBeenCalled()
})
