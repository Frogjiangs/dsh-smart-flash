/** K5b · 辅助请求一律只走订阅（LEAD-DECISIONS 9）+ 账号线窗口（target.ref）+ onAccountChange 出错不盖拒绝信息。
 * 离线 Host 端到端：hostFixture + K2 FakeExtensionRegistry / FakeAccount / MessagesDouble；所有假值都是 TEST_ONLY_。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../subscription/account-line.ts'
import { Lines } from '../../../subscription/lines.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { request } from '../../../src/client/remote.ts'
import { hostFixture, textReply, type WireCall } from '../service/host-fixture.ts'
import { FakeExtensionRegistry, MessagesDouble, messagesText, type MessagesDoubleOptions } from './messages-double.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
type FixtureOptions = NonNullable<Parameters<typeof hostFixture>[1]>
type Open = { close(): Promise<void> }
const open: Open[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const h of open.splice(0).reverse()) await h.close()
})

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined) return value
    } catch (error) { last = error }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`TEST_ONLY timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  const feed = {
    taken: 0,
    push(update: unknown) { buffer.push(update); notify() },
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
  constructor(ctx: Context, config: { signedIn?: boolean } = {}) {
    super(ctx, 'deepseekAccount')
    if (config.signedIn !== false) this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return Promise.resolve({ status: 'ready', value: [], bonusWallets: [] })
  }
}

const encoder = new TextEncoder()
/** A subscription reply whose SSE stream stays open after the first text chunk, holding its seat until released. */
function holdSse(model: string): Response {
  const frame = `data: ${JSON.stringify({
    id: `hold-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { role: 'assistant', content: 'HOLD' }, finish_reason: null }],
  })}\n\n`
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) { sent = true; controller.enqueue(encoder.encode(frame)); return }
      return new Promise<void>(() => {})
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function makeAccountHost(options: {
  signedIn?: boolean
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  subReply?: (call: WireCall, index: number) => Response | Promise<Response>
} = {}) {
  const fixtureOptions: FixtureOptions = {}
  const host = await hostFixture(
    (call, index) => options.subReply === undefined ? textReply(call.body.model, 'SUB-REPLY') : options.subReply(call, index),
    fixtureOptions,
  )
  const counters = { messages: 0, balance: 0 }
  let closed = false
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    await host.close()
  }
  open.push({ close })
  try {
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        counters.messages++
        return messagesText('ACCOUNT-REPLY')
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      return innerFetch(input, init)
    })
    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn })
    const double = new MessagesDouble({ ctx: host.ctx, ...options.double })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const sid = 'k5b-aux-session'
    await host.create(sid)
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
    const invoke = (command: LiveCommand = { kind: 'read' }) => request(panel.ctx, sid, command) as Promise<LiveView>
    const send = async (options: { purpose?: string; timeoutMs?: number } = {}) => {
      const chunks: StreamChunk[] = []
      try {
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), options.timeoutMs ?? 4000)
        timer.unref?.()
        try {
          for await (const chunk of prepared.stream({
            ...prepared.config,
            sessionId: SessionId(sid),
            signal: ac.signal,
            ...(options.purpose === undefined ? {} : { purpose: options.purpose as never }),
            messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hello' }] })],
          })) chunks.push(chunk)
        } finally { clearTimeout(timer) }
      } catch (error) {
        return { chunks, error, last: chunks.at(-1) }
      }
      return { chunks, error: undefined, last: chunks.at(-1) }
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
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    return { host, account, double, counters, sid, invoke, send, enableOfficial, waitOfficialReady, waitAccount, close }
  } catch (error) {
    await close()
    throw error
  }
}

/** Occupies a subscription seat with an unfinished main request on a held stream. */
async function holdMainRequest(h: Awaited<ReturnType<typeof makeAccountHost>>, sessionId: string) {
  await h.host.create(sessionId)
  const prepared = await h.host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const ac = new AbortController()
  const iterator = prepared.stream({
    ...prepared.config,
    sessionId: SessionId(sessionId),
    signal: ac.signal,
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hold seat' }] })],
  })[Symbol.asyncIterator]()
  while (true) {
    const step = await iterator.next()
    if (step.done === true) throw new Error('TEST_ONLY held subscription stream ended before its first chunk')
    if (step.value.type === 'text-delta' && step.value.text.includes('HOLD')) break
  }
  return {
    async release() {
      ac.abort(new Error('TEST_ONLY release hold'))
      try { await Promise.race([iterator.return?.(undefined), new Promise(resolve => setTimeout(resolve, 300))]) } catch { /* TEST_ONLY */ }
    },
  }
}

/** Subscriptions full (only Go enabled, fixed 1 seat, that seat held) and the official account line on and ready. */
async function makeFullSubscriptionsHost() {
  const h = await makeAccountHost({ subReply: call => holdSse(call.body.model) })
  try {
    await h.waitAccount()
    const view = await h.invoke()
    const plan = {
      ...view.endpointPlan,
      endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
    }
    await h.invoke({ kind: 'saveEndpoints', plan })
    await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const hold = await holdMainRequest(h, 'k5b-aux-hold')
    expect(h.counters.messages, 'hold goes to the subscription, not official').toBe(0)
    expect(h.host.requests.length).toBeGreaterThanOrEqual(1)
    return { h, hold }
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('K5b · 所有辅助请求只走订阅（LEAD-DECISIONS 9）', () => {
  it('订阅全满、官方开着：压缩请求（compaction）官方 0 发', async () => {
    const { h, hold } = await makeFullSubscriptionsHost()
    try {
      await h.send({ purpose: 'compaction', timeoutMs: 400 })
      expect(h.counters.messages, '压缩请求不走官方').toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('订阅全满、官方开着：自动审阅请求（auto-review）官方 0 发，且同配置主请求仍能走官方', async () => {
    const { h, hold } = await makeFullSubscriptionsHost()
    try {
      await h.send({ purpose: 'auto-review', timeoutMs: 400 })
      expect(h.counters.messages, '自动审阅请求不走官方').toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
      // The same setup's main request does use the official account line, proving the official line was usable.
      const normal = await h.send()
      expect(normal.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.counters.messages).toBe(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })
})

describe('K5b · 账号线读自己的窗口（ensureWindows 用 target.ref）', () => {
  it('只开官方账号线时，面板 compaction.lineWindow 读到账号线自己的 1M 窗口，而不是 128k 占位', async () => {
    const h = await makeAccountHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const view = await h.invoke()
      expect(view.compaction).toMatchObject({
        preset: 'full',
        declaredWindow: 1_048_576,
        lineWindow: 1_048_576,
      })
    } finally {
      await h.close()
    }
  })
})

describe('K5b · onAccountChange 抛错不覆盖给用户的拒绝信息', () => {
  it('闸门 broken() 同步调 onAccountChange 抛错时，请求仍返回原本的 UNVERIFIED 拒绝', async () => {
    const h = await makeAccountHost({ double: { skipExtensions: true } })
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const spy = vi.spyOn(Lines.prototype, 'invalidateProviders').mockImplementation(() => {
        throw new Error('TEST_ONLY onAccountChange failure')
      })
      let res
      try {
        res = await h.send({ timeoutMs: 4000 })
      } finally {
        spy.mockRestore()
      }
      const last = res.last as { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } | undefined
      expect(last?.type).toBe('finish')
      expect(last?.reason).toMatchObject({ kind: 'error', failure: { code: 'SMART_FLASH_LIVE_UNVERIFIED' } })
      expect(last?.reason?.failure?.message).toContain('without passing the subscription gate')
      expect(last?.reason?.failure?.message).not.toContain('TEST_ONLY onAccountChange failure')
    } finally {
      await h.close()
    }
  })
})
