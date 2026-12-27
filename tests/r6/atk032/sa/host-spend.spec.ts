/** atk032 · sa（DeepSeek 家族攻击执行手）· S 花钱轴：S1 / S3 / S4 / S5（Host 端到端，全离线桩）。
 * 装配照 tests/r6/official-balance/account-route.spec.ts：hostFixture + K2 FakeExtensionRegistry / MessagesDouble。
 * 所有 fetch 经 vi.stubGlobal 记账；Messages URL 与余额 URL 由本文件应答，其余交给 hostFixture 的离线桩（未列出 URL 抛错）。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { APP_IDENTITY, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../../subscription/index.ts'
import {
  ACCOUNT_PROVIDER, ACCOUNT_URL, GATE_FIELD, GATE_HEADER,
} from '../../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { request } from '../../../../src/client/remote.ts'
import { hostFixture, textReply } from '../../service/host-fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesInBandError, messagesText,
} from '../../official-balance/messages-double.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
type Open = { close(): Promise<void> }

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const DEFAULT_SID = 'atk-sa-host-session'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined) return value
    } catch (error) { last = error }
    await new Promise<void>(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`TEST_ONLY timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

const textsOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const kindOf = (chunks: readonly StreamChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.kind : undefined
}
const failureOf = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted')
    ? last.reason.failure
    : undefined
}

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  const feed = {
    taken: 0,
    push(update: unknown) { buffer.push(update); notify() },
    end() { done = true; notify() },
    async *stream(signal: AbortSignal): AsyncIterable<unknown> {
      const onAbort = () => notify()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (true) {
          if (buffer.length > 0) { feed.taken++; yield buffer.shift(); continue }
          if (done || signal.aborted) return
          await new Promise<void>(resolve => {
            wake = resolve
            if (buffer.length > 0 || done || signal.aborted) { wake = undefined; resolve() }
          })
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  }
  return feed
}

class FakeAccount extends Service {
  readonly feed = stateFeed()
  readonly balanceCalls: unknown[] = []
  balanceImpl: () => Promise<unknown>
  constructor(ctx: Context, config: { signedIn?: boolean; balance?: () => Promise<unknown> } = {}) {
    super(ctx, 'deepseekAccount')
    this.balanceImpl = config.balance ?? (async () => ({ status: 'ready', value: [], bonusWallets: [] }))
    if (config.signedIn !== false) this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return this.balanceImpl()
  }
}

class FakeLog extends Service {
  readonly exclusions: (() => boolean)[] = []
  private readonly fail: boolean
  constructor(ctx: Context, config: { fail?: boolean } = {}) {
    super(ctx, 'sessionLogDeepSeek')
    this.fail = config.fail === true
  }
  registerExclusion(fn: () => boolean): void {
    if (this.fail) throw Error('TEST_ONLY registerExclusion refused')
    this.exclusions.push(fn)
  }
}

interface MakeHostOptions {
  signedIn?: boolean
  balance?: () => Promise<unknown>
  providers?: Record<string, unknown>
  credentials?: Record<string, string>
  registerExt?: boolean
  preRegister?: 'none' | 'header' | 'field'
  sessionLog?: 'none' | 'throw' | 'ok'
  messagesReply?: (index: number) => Response | Promise<Response>
  reply?: (call: { url: string; body: { model: string; messages: Array<Record<string, unknown>> } }, index: number) => Response | Promise<Response>
  /** Runs right before ctx.plugin(Flash); returns a restore callback called right after Flash applied (or on close). */
  duringFlash?: () => (() => void) | void
}

async function makeHost(options: MakeHostOptions = {}) {
  const fixtureOptions: Record<string, unknown> = {}
  if (options.providers !== undefined) fixtureOptions.providers = options.providers
  if (options.credentials !== undefined) fixtureOptions.credentials = options.credentials
  const host = await hostFixture(
    options.reply ?? ((call: { body: { model: string } }) => textReply(call.body.model, 'SUB-REPLY')) as never,
    fixtureOptions as never,
  )
  const counters = { messages: 0, balance: 0 }
  let closed = false
  let flash: { dispose(): Promise<void> } | undefined
  let clientFiber: { dispose(): Promise<void> } | undefined
  let restoreFlash: (() => void) | undefined
  let restoreAfterFlash: (() => void) | undefined
  const close = async () => {
    if (closed) return
    closed = true
    try { restoreFlash?.() } catch { /* ignore */ }
    try { restoreAfterFlash?.() } catch { /* ignore */ }
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    await host.close()
  }
  try {
    // Every fetch is accounted: Messages and balance are answered here; anything else goes to the fixture's own offline stub.
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      // A fetch whose signal is already aborted opens no connection (same rule as real fetch / wireCounter).
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        const index = counters.messages++
        return options.messagesReply === undefined ? messagesText('ACCOUNT-REPLY') : await options.messagesReply(index)
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      return innerFetch(input, init)
    })
    let registry: FakeExtensionRegistry | undefined
    if (options.registerExt !== false) {
      await host.ctx.plugin(FakeExtensionRegistry)
      registry = host.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
      if (options.preRegister === 'header') registry.registerHeader(GATE_HEADER, { value: () => undefined })
      if (options.preRegister === 'field') registry.register(GATE_FIELD, { prepare: () => undefined })
    }
    if (options.sessionLog === 'throw' || options.sessionLog === 'ok') {
      new FakeLog(host.ctx, { fail: options.sessionLog === 'throw' })
    }
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance })
    const double = new MessagesDouble({ ctx: host.ctx })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    restoreFlash = options.duringFlash?.() ?? undefined
    flash = await host.ctx.plugin(Flash) as never
    restoreAfterFlash = restoreFlash
    restoreFlash = undefined
    restoreAfterFlash?.()
    restoreAfterFlash = undefined
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 3000)
      await settle()
    }
    const created = new Set<string>()
    const ensure = async (sid: string) => {
      if (created.has(sid)) return
      created.add(sid)
      await host.create(sid)
    }
    await ensure(DEFAULT_SID)
    const client = new Context()
    clientFiber = client.fiber
    const conn = host.ctx.get('connection')!
    const api = conn.createSharedFetchHandler('/api')
    await client.plugin(TypertRegistry)
    await client.plugin((ctx: Context) => installConnection(ctx, {
      interactions: 'none', location: { hostname: '127.0.0.1' },
      transport: {
        fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
        openStream: async function* () {},
      },
    }))
    await client.plugin(clientGateway)
    const panel = client.plugin({ inject: ['remote'], apply() {} })
    await panel
    const invoke = (command: LiveCommand = { kind: 'read' }, sid: string = DEFAULT_SID) =>
      request(panel.ctx, sid, command) as Promise<LiveView>
    const send = async (opts: {
      sid?: string
      purpose?: string
      signal?: AbortSignal
      maxTokens?: number
      timeoutMs?: number
    } = {}) => {
      const sid = opts.sid ?? DEFAULT_SID
      await ensure(sid)
      const chunks: StreamChunk[] = []
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), opts.timeoutMs ?? 6000)
      const signal = opts.signal === undefined ? ac.signal : AbortSignal.any([ac.signal, opts.signal])
      try {
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: opts.maxTokens ?? 64 })
        for await (const chunk of prepared.stream({
          ...prepared.config,
          sessionId: SessionId(sid),
          signal,
          ...(opts.purpose === undefined ? {} : { purpose: opts.purpose as never }),
          messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hello' }] })],
        })) chunks.push(chunk)
      } catch (error) {
        clearTimeout(timer)
        return { chunks, error, last: chunks.at(-1), sid }
      }
      clearTimeout(timer)
      return { chunks, error: undefined, last: chunks.at(-1), sid }
    }
    const officialRow = (view: LiveView) => {
      const row = view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')
      if (row === undefined) throw new Error('TEST_ONLY deepseek-api row missing from plan')
      return row
    }
    const enableOfficial = async (disableSubscriptions: boolean) => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true }
          if (disableSubscriptions && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ return invoke({ kind: 'setOfficial', on: true })
    }
    const turnOfficialOff = async () => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => e.route === 'deepseek-api' ? { ...e, enabled: false } : e),
      }
      void plan
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ return invoke({ kind: 'setOfficial', on: false })
    }
    const waitOfficialReady = (ms = 5000) => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready', ms)
    const service = () => host.ctx.get('smartFlashSubscriptions') as { officialBalanceEnabled(): boolean }
    return {
      host, home: host.home, account, double, counters, registry, invoke, send, ensure,
      officialRow, enableOfficial, turnOfficialOff, waitOfficialReady, waitAccount, service, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Read endpoints.sqlite's v2 row (read-only) and say whether the official row is on disk. */
function diskOfficialEnabled(home: string): boolean {
  const db = join(home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite')
  const conn = new DatabaseSync(db, { readOnly: true })
  try {
    const row = conn.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body?: string } | undefined
    if (row?.body === undefined) return false
    const plan = JSON.parse(row.body) as { endpoints?: { route?: string; enabled?: boolean; paidApproved?: boolean }[] }
    const ep = plan.endpoints?.find(e => e.route === 'deepseek-api')
    return ep?.enabled === true || ep?.paidApproved === true
  } finally { conn.close() }
}

function linesJson(home: string): Record<string, unknown> | undefined {
  const file = join(home, 'state', 'smart-flash-subscriptions', 'lines.json')
  if (!existsSync(file)) return undefined
  try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { return undefined }
}

/** 200 SSE：先输出一段文字，再来流内 error 事件。 */
function textThenInBandError(text: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_atk_sa_s5', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'error', error: { type, message: errorMessage } },
  ]
  const body = events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('atk032/sa · S1 官方开关关着、账号已登录、闸门已武装、订阅不可用', () => {
  it('S1 订阅全歇：连发 20 个请求（含 2 压缩、2 标题）→ 官方 Messages 0、getBalance 0、prepareCall 0；对照开官方后能走', async () => {
    const h = await makeHost()
    try {
      await h.waitAccount()
      const view = await h.invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => (e.route === 'go' || e.route === 'ollama') ? { ...e, enabled: false } : e),
      }
      await h.invoke({ kind: 'saveEndpoints', plan })
      expect(h.officialRow(view).enabled).toBe(false)
      const seen = new Map<string, number>()
      for (let i = 0; i < 20; i++) {
        const purpose = i % 10 === 3 ? 'compaction' : i % 10 === 7 ? 'session-title' : undefined
        const res = await h.send({ purpose, timeoutMs: 4000 })
        const kind = kindOf(res.chunks)
        const code = failureOf(res.chunks)?.code
        const key = `${purpose ?? 'main'}:${kind}:${code ?? ''}`
        seen.set(key, (seen.get(key) ?? 0) + 1)
        expect(res.last, `request ${i} should finish`).toBeDefined()
        expect(kind, `request ${i} must not succeed`).not.toBe('stop')
        if (purpose === undefined) {
          expect(kind, `request ${i}`).toBe('error')
          expect(String(failureOf(res.chunks)?.message ?? ''), `request ${i}`)
            .toMatch(/没有开着的订阅账号|还没加订阅账号/)
        }
      }
      expect(seen.get('main:error:SMART_FLASH_LIVE_NO_ROUTE')).toBe(16)
      // 官方一路完全没有被碰：0 fetch、0 getBalance、0 prepareCall
      expect(h.counters.messages).toBe(0)
      expect(h.counters.balance).toBe(0)
      expect(h.account.balanceCalls).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      // 对照：同一套装置（账号已登录、闸门已武装）打开官方并等成就绪后，正常主请求确实走 deepseek-account
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const control = await h.send({ timeoutMs: 8000 })
      expect(kindOf(control.chunks)).toBe('stop')
      expect(textsOf(control.chunks)).toContain('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.account.balanceCalls.length).toBeGreaterThanOrEqual(1)
    } finally { await h.close() }
  }, 40000)

  it('S1 订阅全满（5 个座位被占）：连发 20 个请求（含压缩、标题）只排队或放弃 → 官方 0、getBalance 0、prepareCall 0', async () => {
    const encoder = new TextEncoder()
    const held: { controller: ReadableStreamDefaultController<Uint8Array>; model: string }[] = []
    const frame = (obj: unknown) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`)
    const heldReply = (call: { body: { model: string } }) => {
      const model = call.body.model
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(frame({
            id: 'atk-held', object: 'chat.completion.chunk', created: 1, model,
            choices: [{ index: 0, delta: { role: 'assistant', content: 'HELD-PART' }, finish_reason: null }],
          }))
          held.push({ controller, model })
        },
      }, { highWaterMark: 0 })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    const h = await makeHost({ reply: heldReply })
    try {
      await h.waitAccount()
      const initial = await h.invoke()
      expect(h.officialRow(initial).enabled).toBe(false)
      // 占满 5 个订阅座位（Go 2 + Ollama 3）
      for (let i = 0; i < 5; i++) await h.ensure(`hold-${i}`)
      const holds = Array.from({ length: 5 }, (_v, i) => h.send({ sid: `hold-${i}`, timeoutMs: 60000 }))
      await waitFor(() => h.host.requests.length >= 5 ? true : undefined, 'five subscription seats occupied', 8000)
      await settle()
      const seen = new Map<string, number>()
      for (let i = 0; i < 20; i++) {
        const purpose = i % 10 === 3 ? 'compaction' : i % 10 === 7 ? 'session-title' : undefined
        const ac = new AbortController()
        const pending = h.send({ purpose, timeoutMs: 15000, signal: ac.signal })
        // 主请求/压缩在座位全满时排队；标题请求属于可丢弃辅助请求，直接放弃。观察一小会后再收手。
        const raced = await Promise.race([
          pending.then(result => ({ settled: true as const, result })),
          new Promise<{ settled: false }>(resolve => { setTimeout(() => resolve({ settled: false }), purpose === 'session-title' ? 400 : 70) }),
        ])
        let res: Awaited<ReturnType<typeof h.send>>
        if (raced.settled) res = raced.result
        else {
          ac.abort(new Error('TEST_ONLY stop observing queue'))
          res = await pending
        }
        const kind = kindOf(res.chunks)
        const code = failureOf(res.chunks)?.code
        const key = `${purpose ?? 'main'}:${kind}:${code ?? ''}`
        seen.set(key, (seen.get(key) ?? 0) + 1)
        expect(res.last, `request ${i}`).toBeDefined()
        expect(kind, `request ${i} must not succeed`).not.toBe('stop')
        if (purpose === undefined || purpose === 'compaction') expect(kind, `request ${i}`).toBe('aborted')
        else expect(kind, `request ${i}`).toBe('error')
      }
      // 排队的 18 个被测试中止（aborted），可丢弃的 2 个标题直接放弃（error）
      expect([...seen.entries()].filter(([k]) => k.startsWith('main:aborted')).reduce((n, [, v]) => n + v, 0)).toBe(16)
      expect([...seen.entries()].filter(([k]) => k.startsWith('compaction:aborted')).reduce((n, [, v]) => n + v, 0)).toBe(2)
      expect([...seen.entries()].filter(([k]) => k.startsWith('session-title:error')).reduce((n, [, v]) => n + v, 0)).toBe(2)
      // 全程官方 0
      expect(h.counters.messages).toBe(0)
      expect(h.counters.balance).toBe(0)
      expect(h.account.balanceCalls).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      // 放开 5 个订阅座位（发 finish 帧并关流）
      for (const { controller, model } of held.splice(0)) {
        try {
          controller.enqueue(frame({
            id: 'atk-held', object: 'chat.completion.chunk', created: 1, model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        } catch { /* already closed */ }
      }
      await Promise.all(holds)
      // 对照：打开官方并让本会话指定官方，证明闸门确实已武装（非「未接入」）
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const control = await h.send({ timeoutMs: 8000 })
      expect(kindOf(control.chunks)).toBe('stop')
      expect(textsOf(control.chunks)).toContain('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
    } finally { await h.close() }
  }, 60000)
})

describe('atk032/sa · S3 闸门不能武装时账号这一路「未接入」', () => {
  async function assertNotConnected(h: Awaited<ReturnType<typeof makeHost>>, label: string) {
    const view = await h.invoke()
    expect(h.officialRow(view).enabled, `${label}: switch starts off`).toBe(false)
    // 打开开关：已登录，说清是这里用不了登录账号（不再叫人“先登录”），而不是打开成功
    await expect(h.enableOfficial(false), `${label}: opening the switch errors`)
      .rejects.toThrow('这个版本的 DSH 还不能用登录账号付费，请到「设置 → 模型」添加 DeepSeek API 密钥，再打开。')
    await settle()
    expect(h.counters.messages, `${label}: messages fetch`).toBe(0)
    expect(h.counters.balance, `${label}: balance fetch`).toBe(0)
    expect(h.account.balanceCalls, `${label}: getBalance`).toHaveLength(0)
    expect(h.double.prepareCalls, `${label}: prepareCall(deepseek-account)`).toBe(0)
    expect(h.double.requests, `${label}: double requests`).toHaveLength(0)
    // 请求本身走订阅，不会走官方
    const res = await h.send({ timeoutMs: 8000 })
    expect(kindOf(res.chunks), `${label}: subscription still answers`).toBe('stop')
    expect(textsOf(res.chunks), `${label}: subscription reply`).toContain('SUB-REPLY')
    expect(h.counters.messages, `${label}: still 0 official messages`).toBe(0)
    expect(h.double.prepareCalls, `${label}: still 0 prepareCall`).toBe(0)
    expect(h.account.balanceCalls, `${label}: still 0 getBalance`).toHaveLength(0)
  }

  it('S3-1 没有扩展服务（deepseekLlmApiExtensions 缺席）', async () => {
    const h = await makeHost({ registerExt: false })
    try {
      expect(h.registry).toBeUndefined()
      await h.waitAccount()
      await assertNotConnected(h, 'no-ext')
    } finally { await h.close() }
  }, 20000)

  it('S3-2 发送顺序未核实（9.0.0），即使注册接口都在，也只走订阅', async () => {
    const original = (APP_IDENTITY as unknown as { version: string }).version
    ;(APP_IDENTITY as unknown as { version: string }).version = '9.0.0'
    const h = await makeHost()
    try {
      await h.waitAccount()
      await assertNotConnected(h, 'unverified-version')
    } finally {
      ;(APP_IDENTITY as unknown as { version: string }).version = original
      await h.close()
    }
  }, 20000)

  it('S3-3 registerHeader 抛错（同名头已被注册），第一步 disposer 撤掉 model 字段', async () => {
    const h = await makeHost({ preRegister: 'header' })
    try {
      await h.waitAccount()
      await assertNotConnected(h, 'registerHeader-throw')
      // 'model' 字段注册已回滚：清掉残留后 registry 里不留下我们的模型字段（prepare 不产出任何字段）
      await settle()
      const prepared = await h.registry!.prepare({
        hostname: 'api.deepseek.com', body: { model: 'deepseek-flash' }, signal: new AbortController().signal,
      })
      expect(Object.keys(prepared.fields)).toEqual([])
    } finally { await h.close() }
  }, 20000)

  it("S3-4 register('model') 因已被注册而抛错", async () => {
    const h = await makeHost({ preRegister: 'field' })
    try {
      await h.waitAccount()
      expect(() => h.registry!.register('model', { prepare: () => undefined })).toThrow(/already registered/)
      await assertNotConnected(h, 'register-model-throw')
    } finally { await h.close() }
  }, 20000)

  it('S3-5 AbortSignal.any 被桩成不同步传递（自检失败，不武装）', async () => {
    const originalAny = AbortSignal.any
    const h = await makeHost({
      duringFlash: () => {
        const spy = vi.spyOn(AbortSignal, 'any').mockImplementation(((signals: Iterable<AbortSignal>): AbortSignal => {
          const list = Array.from(signals)
          const ac = new AbortController()
          const later = (reason: unknown) => { queueMicrotask(() => { if (!ac.signal.aborted) ac.abort(reason) }) }
          for (const s of list) {
            if (s.aborted) later(s.reason)
            else s.addEventListener('abort', () => later(s.reason), { once: true })
          }
          return ac.signal
        }) as typeof AbortSignal.any)
        return () => spy.mockRestore()
      },
    })
    try {
      expect(AbortSignal.any).toBe(originalAny) // 桩在 Flash 应用后已还原，不污染请求路径
      await h.waitAccount()
      await assertNotConnected(h, 'async-abort')
    } finally { await h.close() }
  }, 20000)

  it('S3-6 sessionLogDeepSeek 存在但 registerExclusion 抛错', async () => {
    const h = await makeHost({ sessionLog: 'throw' })
    try {
      await h.waitAccount()
      await assertNotConnected(h, 'log-exclusion-throw')
    } finally { await h.close() }
  }, 20000)
})

describe('atk032/sa · S4 在 prepare→header 之间以及在 prepareCall 进行中关开关', () => {
  async function assertSwitchedToSubscription(h: Awaited<ReturnType<typeof makeHost>>, label: string) {
    expect(h.counters.messages, `${label}: 0 official messages`).toBe(0)
    expect(h.double.requests, `${label}: 0 double requests`).toHaveLength(0)
    const view = await h.invoke()
    const projection = JSON.stringify((view as unknown as { projection?: unknown }).projection ?? {})
    expect(projection, `${label}: projection must not say 已停止`).not.toContain('已停止')
    expect(projection, `${label}: projection must not be cancelled`).not.toContain('"cancelled"')
    const service = h.service()
    expect(service.officialBalanceEnabled(), `${label}: official off`).toBe(false)
  }

  it('S4-a 在 prepare 和 header 之间关开关（admit() 返回 false）：0 发；换订阅答完；没有「已停止」', async () => {
    const h = await makeHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(false) // 订阅保留
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' }) // 本会话指定官方优先
      const registry = h.registry!
      const originalPrepare = registry.prepare.bind(registry)
      let switched = false
      registry.prepare = async (req) => {
        const prepared = await originalPrepare(req)
        if (!switched) {
          switched = true
          await h.turnOfficialOff() // header 之前把官方开关关掉
        }
        return prepared
      }
      const res = await h.send({ timeoutMs: 10000 })
      expect(switched).toBe(true)
      expect(res.error).toBeUndefined()
      expect(kindOf(res.chunks)).toBe('stop')
      expect(textsOf(res.chunks)).toContain('SUB-REPLY')
      expect(textsOf(res.chunks)).not.toContain('已停止')
      expect(JSON.stringify(res.chunks)).not.toContain('已停止')
      await assertSwitchedToSubscription(h, 'S4-a')
    } finally { await h.close() }
  }, 30000)

  it('S4-b 在 prepareCall 进行中关开关：0 发；换订阅答完；没有「已停止」', async () => {
    const h = await makeHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(false)
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const double = h.double
      const originalPrepareCall = double.prepareCall.bind(double)
      let switched = false
      double.prepareCall = async (provider: string, model: string, signal?: AbortSignal) => {
        const prepared = await originalPrepareCall(provider, model, signal)
        if (!switched) {
          switched = true
          await h.turnOfficialOff() // prepareCall 进行中把官方开关关掉
        }
        return prepared
      }
      const res = await h.send({ timeoutMs: 10000 })
      expect(switched).toBe(true)
      expect(res.error).toBeUndefined()
      expect(kindOf(res.chunks)).toBe('stop')
      expect(textsOf(res.chunks)).toContain('SUB-REPLY')
      expect(JSON.stringify(res.chunks)).not.toContain('已停止')
      await assertSwitchedToSubscription(h, 'S4-b')
    } finally { await h.close() }
  }, 30000)
})

describe('atk032/sa · S5 402 / 流内余额不足 / 429 / 半途余额不足 / 余额 0：官方立刻关并写盘', () => {
  async function expectBillingOff(
    label: string,
    reply: (index: number) => Response | Promise<Response>,
    opts: { partial?: boolean } = {},
  ) {
    const h = await makeHost({ messagesReply: reply })
    try {
      await h.waitAccount()
      await h.enableOfficial(false) // 订阅保留，官方也开并等它就绪
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const before = await h.invoke()
      expect(h.officialRow(before).enabled, `${label}: official starts on`).toBe(true)
      const first = await h.send({ timeoutMs: 12000 })
      expect(h.counters.messages, `${label}: official fetched exactly once`).toBe(1)
      // 官方立刻关（内存）并写盘（endpoints.sqlite 的官方行关闭）
      expect(h.service().officialBalanceEnabled(), `${label}: official off in memory`).toBe(false)
      expect(diskOfficialEnabled(h.home), `${label}: official off written to disk`).toBe(false)
      expect(linesJson(h.home)?.officialOff, `${label}: lines.json mark cleared after store wrote`).toBeUndefined()
      const view = await h.invoke()
      expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled, `${label}: plan says off`).toBe(false)
      expect(view.channels?.find(c => (c as { id?: string }).id === 'deepseek-api')?.enabled, `${label}: channel says off`).toBe(false)
      if (opts.partial === true) {
        // 已输出一半：本步报错结束，不再重发官方；订阅没被调用
        expect(kindOf(first.chunks), `${label}: step ends with error`).toBe('error')
        expect(textsOf(first.chunks), `${label}: partial output kept`).toContain('partial answer')
        expect(h.host.requests, `${label}: no handover after committed output`).toHaveLength(0)
      } else {
        // 同一步不再走官方，换订阅答完
        expect(kindOf(first.chunks), `${label}: subscription answers`).toBe('stop')
        expect(textsOf(first.chunks), `${label}: subscription reply`).toContain('SUB-REPLY')
        expect(h.host.requests, `${label}: exactly one subscription fetch`).toHaveLength(1)
      }
      // 第二次请求：0 次官方（走订阅）
      const second = await h.send({ timeoutMs: 8000 })
      expect(h.counters.messages, `${label}: second request 0 official`).toBe(1)
      expect(kindOf(second.chunks), `${label}: second request answered`).toBe('stop')
      expect(textsOf(second.chunks), `${label}: second subscription reply`).toContain('SUB-REPLY')
      expect(h.host.requests, `${label}: subscription count after second`).toHaveLength(opts.partial === true ? 1 : 2)
    } finally { await h.close() }
  }

  const preOutput: { name: string; reply: () => Response }[] = [
    { name: 'HTTP 402', reply: () => messagesError(402, 'Insufficient Balance') },
    { name: '流内 error Insufficient Balance', reply: () => messagesInBandError('invalid_request_error', 'Insufficient Balance') },
    { name: '流内 error quota exhausted', reply: () => messagesInBandError('invalid_request_error', 'quota exhausted') },
    { name: '429 加余额不足的说法', reply: () => messagesError(429, 'Insufficient Balance') },
  ]
  for (const one of preOutput) {
    it(`S5 ${one.name}：官方立刻关并写盘；同一步换订阅；第二次请求 0 次官方`, async () => {
      await expectBillingOff(one.name, one.reply)
    }, 30000)
  }

  it('S5 输出到一半时的流内余额不足：官方立刻关并写盘；本步报错；第二次请求 0 次官方', async () => {
    await expectBillingOff(
      'partial in-band',
      () => textThenInBandError('partial answer', 'invalid_request_error', 'Insufficient Balance'),
      { partial: true },
    )
  }, 30000)

  it('S5 余额读数为 0：官方立刻关并写盘；第二次请求 0 次官方', async () => {
    const h = await makeHost({
      balance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [] }),
    })
    try {
      await h.waitAccount()
      await h.enableOfficial(false)
      const service = h.service()
      await waitFor(async () => {
        await h.invoke()
        return h.account.balanceCalls.length >= 1 && service.officialBalanceEnabled() === false ? true : undefined
      }, 'zero balance turns official off', 5000)
      expect(service.officialBalanceEnabled()).toBe(false)
      expect(diskOfficialEnabled(h.home)).toBe(false)
      const view = await h.invoke()
      expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(false)
      const res = await h.send({ timeoutMs: 8000 })
      expect(kindOf(res.chunks)).toBe('stop')
      expect(textsOf(res.chunks)).toContain('SUB-REPLY')
      expect(h.counters.messages, 'zero balance: second request 0 official').toBe(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.account.balanceCalls.length).toBeGreaterThanOrEqual(1)
    } finally { await h.close() }
  }, 30000)

  it('S5 402 且盘写不进去（SQLite 写锁）：内存立刻关并写 lines.json 标记；第二次请求 0 次官方', async () => {
    const h = await makeHost({ messagesReply: () => messagesError(402, 'Insufficient Balance') })
    let locker: DatabaseSync | undefined
    try {
      await h.waitAccount()
      await h.enableOfficial(false)
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const dbPath = join(h.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite')
      locker = new DatabaseSync(dbPath)
      locker.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
      const first = await h.send({ timeoutMs: 15000 })
      // 盘写不进去：内存立刻关；lines.json 留下 officialOff 标记
      expect(h.service().officialBalanceEnabled(), 'lock: off in memory').toBe(false)
      expect(linesJson(h.home)?.officialOff, 'lock: lines.json keeps the off').toBe(true)
      expect(kindOf(first.chunks), 'lock: same step handed to subscription').toBe('stop')
      expect(textsOf(first.chunks)).toContain('SUB-REPLY')
      expect(h.counters.messages, 'lock: official fetched once').toBe(1)
      // 第二次请求（仍在写锁下）：0 次官方
      const second = await h.send({ timeoutMs: 15000 })
      expect(h.counters.messages, 'lock: second request 0 official').toBe(1)
      expect(kindOf(second.chunks)).toBe('stop')
      expect(textsOf(second.chunks)).toContain('SUB-REPLY')
      const view = await h.invoke()
      expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(false)
    } finally {
      try { locker?.exec('ROLLBACK') } catch { /* already */ }
      try { locker?.close() } catch { /* already */ }
      await h.close()
    }
  }, 30000)
})
