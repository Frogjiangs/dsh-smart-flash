/** 排过队的长消息也要去装得下的账号；挑大窗口不能让人多等。
 * 占座、还座会把所有窗口暂时标成“没读到”，排队的请求恰好在那一刻被分配，所以要用最近一次读到的数来比；
 * 但只要账号方案、绑定或供应商发生变动，这个旧读数必须立刻作废。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import * as Flash from '../../../subscription/index.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from '../service/host-fixture.ts'

const english = (n: number) => 'The clerk wrote down every boat that came in before noon. '.repeat(Math.ceil(n / 58)).slice(0, n)

describe('发出去的请求', () => {
  let host: Awaited<ReturnType<typeof hostFixture>> | undefined
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 27, 12), shouldAdvanceTime: true }) })
  afterEach(async () => { await host?.close(); host = undefined; vi.useRealTimers() })
  it('大账号满着，长消息排队；它一空出来就去它那里，不去装不下的小账号', async () => {
    const open: (() => void)[] = []
    host = await hostFixture(call => JSON.stringify(call.body.messages).includes('#hold#') ? new Promise<Response>(r => { open.push(() => r(textReply(call.body.model, 'ok'))) }) : textReply(call.body.model, 'ok'), {
      providers: { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] } } as never,
      // 大账号用掉七成：两家都空着时，按余量会先选小账号。
      goUsage: () => Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map((key, i) => [key, { percent: 70, status: 'ok', resetsAt: new Date(Date.now() + [3, 96, 480][i]! * 3_600_000).toISOString() }])) }),
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const pick = (id: string, route: string) => host!.ctx.get('smartFlashSubscriptions')!.pick(SessionId(id), route as never)
    const panel = await host.create('panel')
    await host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'panel', command: { kind: 'refresh' } } } as never)
    await followup(panel, 'hello')
    expect(host.requests[0]!.body.model).toBe(OLLAMA_MODEL)
    const busy = []
    for (const id of ['h0', 'h1']) { const agent = await host.create(id); pick(id, 'go'); busy.push(followup(agent, '#hold#')) }
    await vi.waitFor(() => expect(open).toHaveLength(2))
    const agent = await host.create('long')
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: english(452_000) }] }))
    await new Promise(r => setTimeout(r, 300))
    expect(host.requests).toHaveLength(3)
    open[0]!(); await agent.whenIdle(); open[1]!(); await Promise.all(busy)
    const { model, max_tokens, max_completion_tokens } = host.requests[3]!.body as never as { model: string; max_tokens?: number; max_completion_tokens?: number }
    expect([model, max_tokens ?? max_completion_tokens]).toEqual([GO_MODEL, 16_000])
  })

  it('账号方案改绑到小窗口供应商后，不沿用旧的大窗口读数', async () => {
    const open: (() => void)[] = []
    host = await hostFixture(call => JSON.stringify(call.body.messages).includes('#hold#') ? new Promise<Response>(r => { open.push(() => r(textReply(call.body.model, 'ok'))) }) : textReply(call.body.model, 'ok'), {
      providers: {
        'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] },
        'opencode-go-small': { api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }] },
      } as never,
      goUsage: () => Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map((key, i) => [key, { percent: 70, status: 'ok', resetsAt: new Date(Date.now() + [3, 96, 480][i]! * 3_600_000).toISOString() }])) }),
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const pick = (id: string, route: string) => host!.ctx.get('smartFlashSubscriptions')!.pick(SessionId(id), route as never)
    const panel = await host.create('panel')
    const rpc = (command: unknown) => host!.ctx.typertGateway.invoke({ peer: host!.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'panel', command } } as never)
    await rpc({ kind: 'refresh' })
    const busy = []
    for (const id of ['h0', 'h1']) { const agent = await host.create(id); pick(id, 'go'); busy.push(followup(agent, '#hold#')) }
    await vi.waitFor(() => expect(open).toHaveLength(2))
    const agent = await host.create('long')
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: english(452_000) }] }))
    await new Promise(r => setTimeout(r, 200))
    expect(host.requests).toHaveLength(2)
    // Rebind go-1 to the 128k provider via endpointPlan without touching llm-pi-ai settings, then wake the queue.
    await rpc({ kind: 'changePlan', change: { key: 'go-1', set: { providerRef: 'opencode-go-small' } } })
    open[0]!(); await agent.whenIdle(); open[1]!(); await Promise.all(busy)
    // Both go-1 (rebound to 128k) and ollama-1 (128k) are now small; ollama has higher quota (100% vs 30%).
    expect(host.requests[2]!.body.model).toBe(OLLAMA_MODEL)
  })
})

describe('选哪个账号', () => {
  const NOW = Date.UTC(2026, 11, 27, 12), LATER = NOW + 3_600_000, RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 120_000 }
  const line = (id: string, more: Partial<LineNow> = {}): LineNow => ({ id, route: id, group: id, groupAt: 0, paid: false, on: true, at: { provider: id, model: 'flash' },
    busy: 0, limit: 2, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000, ...more })
  const unread = (id: string, lastWindow: number, more: Partial<LineNow> = {}) => line(id, { window: 0, lastWindow, ...more })
  const goes = (lines: LineNow[], more: Partial<Ask> = {}) => {
    const d = choose({ rank: 0, aux: false, primary: true, compare: false, pay: 'auto', image: false, reads: false, exclude: new Set(), avoid: new Set(), pick: 'auto', since: NOW, asked: NOW,
      limit: { seat: LATER, quota: LATER, undated: false }, account: { id: 'small', provider: 'small', model: 'flash' }, roomyContext: { text: 141_000, pictures: 0 }, ...more }, lines, RULE, NOW)
    return d.kind === 'take' ? d.line.id : d.kind
  }
  it('座位刚变动、窗口暂时没读到：按最近一次读到的比', () => {
    expect(goes([unread('small', 128_000), unread('big', 1_000_000)])).toBe('big')
    // 中文按我们的数法超了，DSH 的数法没超：只有总长度这一个依据。
    expect(goes([unread('small', 128_000), unread('big', 1_000_000)], { roomyContext: undefined, minContext: 133_000 })).toBe('big')
  })
  it.each([
    ['刚连续失败', { strikes: 2 }, {}],
    ['此前拒绝', {}, { declinedRoute: 'broken' }],
    ['从未读出', { lastWindow: undefined }, {}],
  ] as const)('窗口读数暂时失效时，不让%s的账号截走长消息', (_case, bad, ask) => {
    const available = unread('big', 1_000_000, { busy: 1 })
    const rows = [unread('small', 128_000), unread('broken', 1_000_000, bad), available, line('paid', { paid: true })]
    expect(goes(rows, { minContext: 135_000, ...ask })).toBe('big')
  })
  it('留给前台的最后一个空位仍保留，后台不因此去付费或等候', () => {
    const rows = [unread('small', 128_000, { busy: 1 }), unread('weak', 1_000_000, { strikes: 2 }),
      unread('good', 1_000_000, { limit: 1, score: 80 }), line('paid', { paid: true })]
    expect(goes(rows, { rank: 2, primary: false, pay: 'never' })).toBe('small')
  })
  it('新旧读数混合且都小于估计总长时，能立刻尝试的订阅不新增排队', () => {
    const old = unread('small', 128_000, { busy: 2 })
    const current = line('available', { window: 128_000 })
    expect(goes([old, current], { minContext: 162_204, roomyContext: undefined })).toBe('available')
  })
  it('不把已知偏小的新读数当成排队长消息的新去处', () => {
    const old = unread('small', 128_000)
    const current = line('also-small', { window: 128_000 })
    const large = unread('big', 1_000_000, { busy: 1 })
    const options = { minContext: 162_204, roomyContext: undefined }
    expect(goes([old, current, large], options)).toBe('big')
    expect(goes([old, current], options)).toBe('small')
  })
  it('那一刻也不为此等、不为此付费、不动手选的', () => {
    const official = unread('official', 1_000_000, { paid: true })
    expect(goes([unread('small', 128_000), unread('big', 1_000_000, { busy: 2 }), official], { minContext: 133_000 })).toBe('small')
    expect(goes([unread('small', 128_000), official], { minContext: 133_000 })).toBe('small')
    expect(goes([unread('small', 128_000), unread('big', 1_000_000)], { pick: 'small' })).toBe('small')
  })
  it('同家只剩一个小窗口和一个没读出窗口的账号，已有别家的大窗口空着', () => {
    const shared = { route: 'go', sharedAccountCache: true }
    const rows = [unread('small', 128_000, shared), unread('home', 1_000_000, { ...shared, busy: 2 }),
      unread('large', 1_000_000), line('unknown', { ...shared, window: 0 }), line('paid', { paid: true })]
    const ask = { account: { id: 'home', provider: 'home', model: 'flash' }, minContext: 173_037 }
    expect(goes(rows, { ...ask, roomyContext: undefined, minContext: undefined })).toBe('small')
    expect(goes(rows, ask)).toBe('large')
    expect(goes(rows, { ...ask, pick: 'go' })).toBe('small')
  })
  it('手选供应商可用就保留，停用后只在已有的订阅备选里挑能回答的', () => {
    const others = [unread('small', 128_000), unread('failing', 1_000_000, { strikes: 2 }),
      unread('large', 1_000_000, { busy: 1 }), line('paid', { paid: true })]
    expect(goes([unread('go', 128_000), ...others], { pick: 'go' })).toBe('go')
    expect(goes([unread('go', 128_000, { paused: 'auth' }), ...others], { pick: 'go' })).toBe('large')
    expect(goes([unread('go', 128_000), ...others], { pick: 'go', exclude: new Set(['go']) })).toBe('large')
  })
  it('原来的大账号满着，同一家的小账号空着，别家的大账号也空着：马上去别家，不原地等', () => {
    const home = (more: Partial<LineNow> = {}) => line('home', { route: 'go', sharedAccountCache: true, busy: 2, ...more }), account = { id: 'home', provider: 'home', model: 'flash' }
    const beside = line('beside', { route: 'go', sharedAccountCache: true, window: 128_000 })
    expect(goes([home(), beside, line('big')], { account })).toBe('big')
    // 没有别的大账号时照旧去同一家的小账号；同一家的装得下，就留在同一家。
    expect(goes([home(), beside], { account })).toBe('beside')
    expect(goes([home(), line('roomy', { route: 'go', sharedAccountCache: true }), line('big')], { account })).toBe('roomy')
  })
})
