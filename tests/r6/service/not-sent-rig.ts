/** 一条消息没发出去时，用户在对话里看到的整句：真实插件入口、真实 AgentLoop 和 DSH 重试，
 * 请求经真实 fetch 打到本机假服务商（127.0.0.1）；断网和域名失败用 undici 同样形状的错误。时钟是假的，走得快。 */
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { WAIT } from '../../../subscription/lines.ts'
import { until } from '../clock.ts'
import { hostFixture } from './host-fixture.ts'

export type Line = 'go' | 'ollama' | 'official' | 'qwen'
export type Answer = (res: ServerResponse, call: { line: Line; index: number; model: string }) => void | 'hang'
/** `dead`：包发出去就没了回音，连用量也查不到。 */
/** 没接成的连接：undici 的错误号和它的话（证书、代理）。 */
export type Down = { code: string; message: string }
export type Upstream = Answer | Down | 'offline' | 'dns' | 'refused' | 'blocked' | 'dead'

const WIRE: Record<string, Line> = {
  'https://opencode.ai/inference/go/openai/v1/chat/completions': 'go',
  'https://ollama.com/v1/chat/completions': 'ollama',
  'https://api.deepseek.com/v1/chat/completions': 'official',
  'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions': 'qwen',
}
export const KEY = 'TEST_ONLY_say_key_5b1f7c2e9d'
const realFetch = globalThis.fetch

const frame = (model: string, delta: object, finish: string | null = null) => `data: ${JSON.stringify({
  id: 'say', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }],
})}\n\n`
const sse = (res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/event-stream' })
export const answer = {
  ok: ((res, { model }) => { sse(res); res.end(frame(model, { role: 'assistant', content: '好的' }) + frame(model, {}, 'stop') + 'data: [DONE]\n\n') }) as Answer,
  status: (code: number, message: string, headers: Record<string, string> = {}, more: object = {}): Answer => res => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ error: { message, ...more } }))
  },
  raw: (code: number, body: string, type = 'text/html'): Answer => res => { res.writeHead(code, { 'content-type': type }).end(body) },
  /** 收到请求就断开，一个字节都不回。 */
  reset: (res => { res.socket!.resetAndDestroy() }) as Answer,
  /** 收下请求，一直不回。 */
  silent: (() => 'hang') as Answer,
  /** 出了半句话，然后连接断开。 */
  half: ((res, { model }) => { sse(res); res.write(frame(model, { role: 'assistant', content: '写到一半' }), () => { setTimeout(() => res.socket?.destroy(), 0) }) }) as Answer,
  /** 出了半句话，然后服务商在流里报错。 */
  halfError: (message: string): Answer => (res, { model }) => { sse(res); res.end(frame(model, { role: 'assistant', content: '写到一半' }) + `data: ${JSON.stringify({ error: { message, code: 500 } })}\n\n`) },
  /** 出了半句话，然后没有动静。 */
  stall: ((res, { model }) => { sse(res); res.write(frame(model, { role: 'assistant', content: '写到一半' })); return 'hang' }) as Answer,
  /** 一直在慢慢出字，占着这条线路。 */
  flowing: ((res, { model }) => {
    sse(res)
    const tick = () => { if (!res.destroyed) { res.write(frame(model, { role: 'assistant', content: '字' })); setTimeout(tick, 5_000) } }
    tick()
    return 'hang'
  }) as Answer,
  /** 只连上，什么都没说就正常结束。 */
  empty: ((res, { model }) => { sse(res); res.end(frame(model, { role: 'assistant', content: '' }) + frame(model, {}, 'stop') + 'data: [DONE]\n\n') }) as Answer,
}

const down = (code: string, message: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) })

export interface RigOptions {
  /** 这几条线路接着（默认只有 Go）；`official` 指官方余额开着。 */
  lines?: Line[]
  /** 每条线路能同时跑几个。 */
  limit?: number
  /** Go 的用量读数：用完了、几点恢复。 */
  goSpent?: () => { until?: number } | undefined
  retry?: boolean
  /** 用户的新消息最多排多久。 */
  waitMs?: number
}
const ROUTE: Partial<Record<string, Line>> = { 'qwen-token-plan': 'qwen' }

export async function rig(up: Upstream | Partial<Record<Line, Upstream>>, options: RigOptions = {}) {
  // 用户的新消息最多排 6 小时；这里只看排到头以后说什么，缩成两分钟。
  const wait = WAIT.unattendedMs
  WAIT.unattendedMs = options.waitMs ?? 120_000
  vi.useFakeTimers({ now: new Date(2026, 11, 21, 14, 0, 0).getTime(), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
  const lines = options.lines ?? ['go']
  const of = (line: Line): Upstream => typeof up === 'object' && !('code' in up) ? up[line] ?? answer.ok : up as Upstream
  let live = false
  /** 还没有结果的本机请求；不回话的那种一收到就不再算。 */
  const working = new Set<string>()
  let jobs = 0
  const calls: Line[] = []
  const server = createServer((req: IncomingMessage, res) => {
    const line = req.url!.slice(1) as Line
    let body = ''
    req.on('data', d => { body += d }).on('end', () => {
      const said = (of(line) as Answer)(res, { line, index: calls.filter(c => c === line).length - 1, model: JSON.parse(body).model })
      if (said === 'hang') working.delete(String(req.headers['x-say-job']))
    })
  })
  /** 本机连接的两头。一头写了、另一头还没读到，或者只断了一头，就是还在路上。 */
  const near = new Map<number, Socket>(), far = new Map<number, Socket>()
  server.on('connection', s => { near.set(s.remotePort!, s) })
  const connected = (m: unknown) => { const { socket } = m as { socket: Socket }; if (socket.localPort) far.set(socket.localPort, socket) }
  subscribe('undici:client:connected', connected)
  const onWire = () => working.size > 0 || [...near].some(([port, a]) => {
    const b = far.get(port)
    return b !== undefined && (a.destroyed || b.destroyed ? a.destroyed !== b.destroyed : a.bytesWritten !== b.bytesRead || b.bytesWritten !== a.bytesRead)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  // 一个刚关掉的端口：真的 ECONNREFUSED。
  const shut = createServer()
  await new Promise<void>(resolve => shut.listen(0, '127.0.0.1', resolve))
  const closed = `http://127.0.0.1:${(shut.address() as AddressInfo).port}/`
  await new Promise(resolve => shut.close(resolve))
  const send = async (line: Line, init: RequestInit): Promise<Response> => {
    const to = of(line)
    calls.push(line)
    if (typeof to === 'object') throw down(to.code, to.message)
    if (to === 'offline') throw down('ENETUNREACH', 'connect ENETUNREACH 1.2.3.4:443')
    if (to === 'dns') throw down('ENOTFOUND', 'getaddrinfo ENOTFOUND opencode.ai')
    if (to === 'blocked') throw down('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error (attempted address: opencode.ai:443, timeout: 10000ms)')
    if (to === 'dead') return new Promise<Response>((_, reject) => { init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }) })
    const job = String(++jobs)
    working.add(job)
    try {
      return await realFetch(to === 'refused' ? closed : base + line, { ...init, headers: { 'x-say-job': job } })
    } finally {
      working.delete(job)
    }
  }
  const spent = () => {
    const s = options.goSpent?.()
    return Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
      percent: s ? 100 : 5, status: s ? 'rate-limited' : 'ok', resetsAt: new Date(s ? s.until ?? Date.now() - 1 : Date.now() + 3_600_000).toISOString(),
    }])) })
  }
  const host = await hostFixture(() => { throw Error('unused') }, {
    credentials: { A10_FIXTURE_GO: KEY, SAY_DS: 'TEST_ONLY_say_official_key_1', SAY_QWEN: KEY },
    goUsage: () => { if (live && (of('go') === 'offline' || of('go') === 'dead')) throw down('ENETUNREACH', 'connect ENETUNREACH 1.2.3.4:443'); return spent() },
    providers: {
      ...lines.includes('official') ? { deepseek: {
        apiKeyEnv: 'SAY_DS', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
        models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
      } } : {},
      ...lines.includes('qwen') ? { 'qwen-token-plan': {
        apiKeyEnv: 'SAY_QWEN', api: 'openai-completions', baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
        models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
      } } : {},
    },
  })
  const fixture = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const line = req.method === 'POST' ? WIRE[req.url] : undefined
    if (line !== undefined) return send(line, { method: 'POST', body: await req.text(), signal: init?.signal ?? null })
    if (req.url === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    return fixture(input, init)
  })
  if (options.retry !== false) await (host.ctx.plugin as unknown as (...a: unknown[]) => PromiseLike<unknown>).call(host.ctx, LlmRetry, {}, { random: () => 0.5 })
  const load = () => host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  let plugin = await load()
  const rpc = (sessionId: string, command: LiveCommand) => host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  /** 让假时钟往前走，直到这件事做完；读写文件和本机请求在路上时，时钟停着等它们。 */
  const drive = async <T>(work: Promise<T>, max = 15 * 60_000): Promise<T> => {
    let done = false
    void work.then(() => { done = true }, () => { done = true })
    if (!await until(() => done, max, { busy: onWire })) throw Error('没有在期限内结束')
    return work
  }
  const pass = (ms: number) => drive(new Promise<void>(resolve => { setTimeout(resolve, ms) }))
  const create = async (id: string) => {
    const agent = await drive(host.create(id))
    return agent
  }
  const me = await create('me')
  const plan = structuredClone((await drive(rpc('me', { kind: 'read' }))).endpointPlan)
  if (lines.includes('qwen')) {
    plan.groups.push({ id: 'qwen-token-plan-main', route: 'qwen-token-plan', label: '默认账号', limit: 2, limitSource: 'default' })
    plan.endpoints.push({ id: 'qwen-token-plan-1', label: 'Qwen Token Plan', route: 'qwen-token-plan', group: 'qwen-token-plan-main', limit: 2,
      limitSource: 'default', enabled: true, providerRef: 'qwen-token-plan' })
  }
  for (const g of plan.groups) if (options.limit !== undefined) g.limit = options.limit
  for (const ep of plan.endpoints) {
    if (ep.route !== 'deepseek-api') ep.enabled = lines.includes(ROUTE[ep.route] ?? ep.route as Line)
    if (options.limit !== undefined) ep.limit = options.limit
  }
  await drive(rpc('me', { kind: 'saveEndpoints', plan }))
  if (lines.includes('official')) await drive(rpc('me', { kind: 'setOfficial', on: true }))
  await drive(rpc('me', { kind: 'refresh' }))
  await pass(1_000)
  live = true

  type Shown = { message: string; code: string; publicCode?: string; status?: number }
  const ask = (agent: Agent = me, text = '你好', kind = 'user') => {
    const retries: Shown[] = []
    let end: { kind: string; failure?: Shown } | undefined
    const off = host.ctx.on('session/event', (session, ev) => {
      if (session !== agent.session) return
      const e = ev as unknown as { type: string; data: { failure?: Shown; reason?: { kind: string; failure?: Shown; error?: Shown } } }
      if (e.type === 'llm/retry') retries.push(e.data.failure!)
      if (e.type === 'turn/end') end = e.data.reason as typeof end
    })
    agent.followup(createUserMessage({ source: { kind } as { kind: 'user' }, content: [{ type: 'text', text }] }))
    return {
      stop: () => { agent.cancel?.({ kind: 'user' } as never) },
      /** 等它结束，最多走 `max` 毫秒。 */
      done: async (max?: number) => {
        await drive(agent.whenIdle(), max)
        off()
        return { retries, end, calls: [...calls] }
      },
    }
  }
  const close = async () => {
    WAIT.unattendedMs = wait
    vi.useRealTimers()
    unsubscribe('undici:client:connected', connected)
    server.closeAllConnections()
    server.close()
    await host.close()
  }
  return { host, me, calls, create, rpc, ask, pass, drive, close, set: (next: typeof up) => { up = next },
    /** 停用插件；再启用就是热重载。 */
    unload: () => drive(Promise.resolve(plugin.dispose())), enable: async () => { plugin = await drive(Promise.resolve(load())) } }
}
