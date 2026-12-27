/** 0.6.3 合包 · 停止与费用轴。真实 DSH 宿主、真实 pi-ai、真实插件入口，模拟账号和假上游，不开网络。
 * 官方余额真的打开；第三方按量商预置旧绑定并确认启动后保持停用、界面拒绝再次加入。每题末尾用普通前台消息证明官方此刻付得出，
 * 用宿主直接调一次按量商证明它的密钥、假上游和记录器都通，前面的零才算数。 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, onTestFinished, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { held, sse, status } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

type Who = 'go' | 'ollama' | 'official' | 'payg'
export type Answer = 'ok' | 'hold' | 'half' | 'talk' | 'drop' | 'empty' | number
type Post = { who: Who; at: number; warm: boolean; text: string; signal: AbortSignal }
const HOSTS: Record<string, Who> = { 'opencode.ai': 'go', 'ollama.com': 'ollama', 'api.deepseek.com': 'official', 'api.deepinfra.com': 'payg' }
export const MIN = 60_000, HOUR = 60 * MIN
export const LONG = '会话里的长内容。'.repeat(600)

export async function open() {
  const posts: Post[] = [], late: (() => void)[] = []
  const up = { answer: (_: Post): Answer => 'ok', spent: false }
  const model = (id: string) => [{ id, contextWindow: 128_000, maxTokens: 65_536 }]
  const host = await hostFixture(() => { throw Error('所有 POST 都由这道题自己答') }, {
    providers: {
      deepseek: { apiKeyEnv: 'SC_OFFICIAL', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', models: model('deepseek-flash') },
      deepinfra: { displayName: 'Metered', apiKeyEnv: 'SC_METERED', api: 'openai-completions', baseURL: 'https://api.deepinfra.com/v1/openai', models: model('deepseek-ai/DeepSeek-V4.1-Flash-1214') },
    } as never,
    credentials: { SC_OFFICIAL: 'fixture-official', SC_METERED: 'fixture-metered' },
    goUsage: () => Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
      percent: up.spent ? 100 : 0, status: up.spent ? 'rate-limited' : 'ok', resetsAt: new Date(Date.now() + 5 * HOUR).toISOString() }])) }),
  })
  onTestFinished(async () => {
    for (const go of late) go()
    try { await host.close() } finally { vi.useRealTimers() }
  })
  const offline = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init), url = new URL(req.url)
    if (req.method === 'GET' && req.url === 'https://api.deepseek.com/user/balance')
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    if (req.method !== 'POST') return offline(input, init)
    const who = HOSTS[url.hostname]
    if (!who) throw Error('没有这个假上游 ' + req.url)
    const body = await req.json() as { model: string; max_tokens?: number; messages: unknown[] }
    const post: Post = { who, at: Date.now(), warm: body.max_tokens === 1, text: JSON.stringify(body.messages.at(-1)), signal: init?.signal ?? req.signal }
    posts.push(post)
    const how = up.answer(post)
    if (typeof how === 'number') return status(how)
    if (how === 'drop') throw new TypeError('fetch failed: connect ENETUNREACH 1.2.3.4:443')
    if (how === 'empty') return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    if (how === 'half') return held(body.model, [{ delta: { role: 'assistant', content: '半' } }])
    // 一直慢慢出字，占着席位（宿主自己 5 分钟没动静就断流）。
    if (how === 'talk') {
      const line = () => new TextEncoder().encode(`data: ${JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '字' }, finish_reason: null }] })}\n\n`)
      let beat: ReturnType<typeof setInterval>
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(line()); beat = setInterval(() => { try { c.enqueue(line()) } catch { clearInterval(beat) } }, 30_000) },
        cancel() { clearInterval(beat) },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    // 上游不理会取消，照样把迟到的成功答复送回来。
    if (how === 'hold') await new Promise<void>(go => { late.push(go) })
    return sse(body.model, [{ delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
  })
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 18), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { ctx } = host
  const folder = join(host.home, 'state', 'smart-flash-subscriptions')
  mkdirSync(folder, { recursive: true })
  const store = new LocalEndpointStore(join(folder, 'endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
  try {
    const legacy = store.read()
    legacy.groups.push({ id: 'deepinfra-main', route: 'deepinfra', label: 'Metered', limit: 2 })
    legacy.endpoints.push({ id: 'deepinfra-1', label: 'Metered', route: 'deepinfra', group: 'deepinfra-main', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepinfra' })
    store.save(legacy)
  } finally { store.close() }
  const load = () => ctx.plugin(Flash, { keepAwake: { platform: 'linux' }, firstTokenTimeoutMs: 48 * HOUR, streamStallTimeoutMs: 48 * HOUR } as never)
  let plugin = await load()
  const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'main') => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const agents = new Map<string, Awaited<ReturnType<typeof host.create>>>()
  const agent = async (id: string) => { if (!agents.has(id)) agents.set(id, await host.create(id)); return agents.get(id)! }
  await agent('main'); await agent('other')

  // 官方真的打开；第三方按量旧绑定启动后保持停用，界面再次加入必须明确拒绝。
  await expect(rpc({ kind: 'changePlan', change: { addProvider: 'deepinfra' } })).rejects.toThrow(/不支持第三方按量/)
  await rpc({ kind: 'setOfficial', on: true })
  const ready = async () => {
    for (let i = 0; i < 50; i++) {
      const v = await rpc()
      if (v.endpoints.some(e => e.route === 'deepseek-api' && e.enabled && e.state === 'ready')) return v
      await pass(200)
    }
    throw Error('官方线没有就绪 ' + JSON.stringify((await rpc()).endpoints.map(e => [e.route, e.enabled, e.state])))
  }
  const first = await ready()
  expect(first.endpointPlan.endpoints.some(e => e.route === 'deepinfra' && e.providerRef === 'deepinfra' && !e.enabled && e.paidApproved === false), '按量旧绑定保留且停用').toBe(true)
  expect(first.discovered.find(d => d.providerId === 'deepinfra')).toMatchObject({ billing: 'payg', bound: true, status: 'excluded', enabled: false })

  const say = async (id: string, text: string, pick?: string) => {
    const a = await agent(id)
    if (pick) await rpc({ kind: 'pick', value: pick }, id)
    let done = false
    const run = followup(a, text).finally(() => { done = true })
    for (let i = 0; !done && i < 400; i++) await pass(1_000)
    expect(done, id + ' 这句话有结果').toBe(true)
    await run
  }
  const paid = () => posts.filter(p => p.who === 'official' || p.who === 'payg').map(p => p.who)
  const inFlight = async () => (await rpc()).capacity.totalInFlight
  const only = async (on: Partial<Record<'go' | 'ollama', boolean>>) => {
    const plan = structuredClone((await rpc()).endpointPlan)
    for (const e of plan.endpoints) if (e.route === 'go' || e.route === 'ollama') e.enabled = on[e.route] ?? false
    await rpc({ kind: 'saveEndpoints', plan })
  }
  /** 正对照：同一个记录器、同一套账号，订阅关掉后，用户自己的话确实会让官方收到一笔；宿主直接调按量商，它也收得到。 */
  const payable = async () => {
    up.answer = () => 'ok'
    await only({})
    const before = posts.length
    await say('pay-auto', '自动')
    expect(posts.slice(before).map(p => p.who), '自动选路此刻真的会付官方').toEqual(['official'])
    const direct = await ctx.llm.prepareCall({ provider: 'deepinfra' as never, model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', maxTokens: 8 })
    for await (const _ of direct.stream({ ...direct.config, sessionId: SessionId('native'),
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '直接调' }] })] })) { /* 读完 */ }
    expect(posts.slice(before).map(p => p.who), '按量商的假上游和记录器是通的').toEqual(['official', 'payg'])
  }
  /** 标题、压缩这类带用途的请求，走宿主真正的入口。 */
  const aux = (purpose: string) => {
    const stop = new AbortController(), chunks: StreamChunk[] = [], state = { done: false, stop, chunks }
    const run = (async () => {
      const prepared = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      for await (const c of prepared.stream({ ...prepared.config, sessionId: SessionId('main'), signal: stop.signal, purpose: purpose as never,
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '辅助 ' + purpose }] })] })) chunks.push(c)
    })().catch(() => {}).finally(() => { state.done = true })
    return Object.assign(state, { run })
  }
  const restart = async (between?: () => void) => { await plugin.dispose(); between?.(); plugin = await load() }
  const reload = async (between?: () => void) => { await restart(between); await ready() }
  return { host, home: host.home, posts, late, up, rpc, pass, agent, say, paid, inFlight, only, payable, aux, reload, restart }
}
