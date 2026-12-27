/** K5 · `subscription/index.ts` 接线：账号登录的 DeepSeek 官方余额线（Host 端到端，离线桩）。
 * 用 hostFixture 起宿主；pi-ai 默认不配 `deepseek`。在 ctx.plugin(Flash) 之前插入 K2 的 FakeExtensionRegistry、
 * 假的 deepseekAccount（watchState 先推 credential-stored，getBalance 计数）与 MessagesDouble（deepseek-account）。
 * 所有 fetch 经 vi.stubGlobal 记账：Messages URL 与余额 URL 由本文件应答，其余交给 hostFixture 的离线桩（未列出的 URL 抛错）。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { request } from '../../../src/client/remote.ts'
import { GO_MODEL, OLLAMA_MODEL, hostFixture, textReply } from '../service/host-fixture.ts'
import { FakeExtensionRegistry, MessagesDouble, messagesText } from './messages-double.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
type FixtureOptions = NonNullable<Parameters<typeof hostFixture>[1]>
type Open = { close(): Promise<void> }
const open: Open[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const DS_BASE = 'https://api.deepseek.com/v1'
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const DS_KEY_ENV = 'TEST_ONLY_K5_DS_KEY'
const DS_KEY_VALUE = 'TEST_ONLY_placeholder_ds_key_not_a_real_key'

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

async function makeAccountHost(options: {
  signedIn?: boolean
  balance?: () => Promise<unknown>
  providers?: Record<string, unknown>
  credentials?: Record<string, string>
  allowKeyChat?: boolean
} = {}) {
  const fixtureOptions: FixtureOptions = {}
  if (options.providers !== undefined) fixtureOptions.providers = options.providers as never
  if (options.credentials !== undefined) fixtureOptions.credentials = options.credentials
  const host = await hostFixture(call => textReply(call.body.model, 'SUB-REPLY'), fixtureOptions)
  const counters = { messages: 0, balance: 0, keyChat: 0 }
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    await host.close()
  }
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  open.push({ close })
  try {
    // Every fetch is accounted: Messages and balance are answered here; anything else goes to the fixture's own
    // offline stub (which throws for URLs it does not list).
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
      if (options.allowKeyChat === true && req.method === 'POST' && req.url === `${DS_BASE}/chat/completions`) {
        const body = await req.json() as { model?: unknown }
        counters.keyChat++
        return textReply(String(body.model ?? 'deepseek-flash'), 'KEY-REPLY')
      }
      return innerFetch(input, init)
    })
    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance })
    const double = new MessagesDouble({ ctx: host.ctx })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const sid = 'k5-account-route-session'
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
    const send = async (options: { purpose?: string } = {}) => {
      const chunks: StreamChunk[] = []
      try {
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), 4000)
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
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    return {
      host, account, double, counters, sid, invoke, send, officialRow, enableOfficial, waitOfficialReady, waitAccount,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

const textsOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')

describe('K5 subscription/index.ts · 账号登录官方余额线接线', () => {
  it('1 官方开关关着（默认）：订阅不可用时 Messages 0 次、getBalance 0 次、替身 prepareCall 0 次（保护）', async () => {
    const h = await makeAccountHost()
    try {
      const view = await h.invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => (e.route === 'go' || e.route === 'ollama') ? { ...e, enabled: false } : e),
      }
      await h.invoke({ kind: 'saveEndpoints', plan })
      expect(h.officialRow(view).enabled).toBe(false)
      await h.send()
      expect(h.counters.messages).toBe(0)
      expect(h.account.balanceCalls).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
    } finally { await h.close() }
  })

  it('2 saveEndpoints 打开官方（已存行 providerRef:deepseek）：保存成功，官方行可用，读余额并显示 12.5', async () => {
    const h = await makeAccountHost({
      balance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '12.5' }], bonusWallets: [] }),
    })
    try {
      const before = await h.invoke()
      const row = h.officialRow(before)
      expect(row.providerRef).toBe('deepseek')
      await h.waitAccount()
      await h.enableOfficial(false)
      const view = await waitFor(async () => {
        const current = await h.invoke()
        const ep = current.endpoints.find(e => e.id === row.id)
        const meter = current.meters['deepseek-api']
        return ep?.state === 'ready' && ep?.checkState === 'ok' && meter?.balanceCny === 12.5 ? current : undefined
      }, 'official row usable with balance 12.5')
      expect(view.endpointPlan.endpoints.find(e => e.id === row.id)?.enabled).toBe(true)
      expect(view.channels?.find(c => c.id === 'deepseek-api')).toMatchObject({ enabled: true, paidApproved: true })
      expect(h.account.balanceCalls.length).toBeGreaterThanOrEqual(1)
      expect(view.meters['deepseek-api']).toMatchObject({ eligible: true, balanceCny: 12.5 })
    } finally { await h.close() }
  })

  it('3 订阅不可用时请求走 deepseek-account：Messages fetch 1 次，带账号线显式档位', async () => {
    const h = await makeAccountHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const res = await h.send()
      expect(res.error).toBeUndefined()
      expect(textsOf(res.chunks)).toContain('ACCOUNT-REPLY')
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.counters.messages).toBe(1)
      expect(h.counters.keyChat).toBe(0)
      expect(h.double.requests).toHaveLength(1)
      const body = h.double.requests[0]!.body
      expect(body['model']).toBe('deepseek-flash')
      expect(body['thinking']).toEqual({ type: 'enabled' })
      expect(body['output_config']).toEqual({ effort: 'max' })
    } finally { await h.close() }
  })

  it('4 watchState 推 signed-out：官方行变成未接入，下一个请求 0 次官方', async () => {
    const h = await makeAccountHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      h.account.feed.push({ state: { status: 'signed-out' } })
      const view = await waitFor(async () => {
        const current = await h.invoke()
        const ep = current.endpoints.find(e => e.route === 'deepseek-api')
        return ep?.checkState === 'fail' && ep?.reason === 'DSH 中没有这个供应商' ? current : undefined
      }, 'official row 未接入 after signed-out')
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')!
      expect(ep.state).toBe('cooldown')
      expect(ep.checkState).toBe('fail')
      expect(ep.reason).toBe('DSH 中没有这个供应商')
      h.double.requests.length = 0
      await h.send()
      expect(h.counters.messages).toBe(0)
      expect(h.double.requests).toHaveLength(0)
    } finally { await h.close() }
  })

  it('5 pi-ai 里配了 deepseek（API Key）并打开官方：走 pi-ai 老路，Messages 0 次（两种都配走 API Key）', async () => {
    const h = await makeAccountHost({
      providers: {
        deepseek: {
          apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DS_BASE,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
      allowKeyChat: true,
    })
    try {
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const res = await h.send()
      expect(h.counters.keyChat).toBeGreaterThanOrEqual(1)
      expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(textsOf(res.chunks)).toContain('KEY-REPLY')
      expect(h.counters.messages).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)
    } finally { await h.close() }
  })

  it('6 账号未登录、也没有 Key，打开官方：报新文案', async () => {
    const h = await makeAccountHost({ signedIn: false })
    try {
      const view = await h.invoke()
      const row = h.officialRow(view)
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, enabled: true } : e),
      }
      void plan
      // 0.3.5: 打开官方只走开关（setOfficial）；保存不动官方开关。
      await expect(h.invoke({ kind: 'setOfficial', on: true, id: row.id })).rejects
        .toThrow('请在 DSH 左下角「更多 → 登录」登录 DeepSeek，或到「设置 → 模型」添加 DeepSeek API 密钥，再打开。')
      expect(h.account.balanceCalls).toHaveLength(0)
      expect(h.counters.messages).toBe(0)
    } finally { await h.close() }
  })

  it('7 余额读数为 0：官方被关，officialBalanceEnabled() 变 false，关后不再读余额', async () => {
    const h = await makeAccountHost({
      balance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [] }),
    })
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      const service = h.host.ctx.get('smartFlashSubscriptions')!
      expect(service.officialBalanceEnabled()).toBe(true)
      await waitFor(async () => {
        await h.invoke()
        return h.account.balanceCalls.length >= 1 && service.officialBalanceEnabled() === false ? true : undefined
      }, 'official turned off at zero balance')
      expect(service.officialBalanceEnabled()).toBe(false)
      const view = await h.invoke()
      expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(false)
      const reads = h.account.balanceCalls.length
      await settle()
      await h.invoke()
      await settle()
      expect(h.account.balanceCalls.length, '开关关着时绝不再读余额').toBe(reads)
      expect(h.counters.messages).toBe(0)
    } finally { await h.close() }
  })

  it('8 档位菜单：打开官方前后 smart-flash-live 逻辑模型的 reasoning.efforts 一样（改前红）', async () => {
    const levels = { off: null, low: 'low', high: 'high', max: 'max' }
    const h = await makeAccountHost({
      providers: {
        'opencode-go': {
          apiKeyEnv: 'A10_FIXTURE_GO',
          models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: levels }],
        },
        'ollama-cloud': {
          apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
          models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: levels }],
        },
        // Official API-Key line offers fewer levels than the subscriptions; its levels must not shrink the live menu.
        deepseek: {
          apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DS_BASE,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: { off: null, high: 'high' } }],
        },
      },
      credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
      allowKeyChat: true,
    })
    try {
      const before = await h.host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
      const beforeIds = before.reasoning?.efforts.map(e => String(e.id))
      expect(beforeIds).toEqual(['off', 'low', 'high', 'max'])
      await h.enableOfficial(false)
      const after = await h.host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
      expect(after.reasoning?.efforts.map(e => String(e.id))).toEqual(beforeIds)
    } finally { await h.close() }
  })

  it('9 上下文压缩请求只走订阅，不走官方（LEAD-DECISIONS 7）', async () => {
    const h = await makeAccountHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(true) // subscriptions disabled, official on and usable
      await h.waitOfficialReady()
      await h.send({ purpose: 'compaction' })
      expect(h.counters.messages, '压缩请求不走官方').toBe(0)
      expect(h.double.requests).toHaveLength(0)
      // The same setup's normal main request does use the official account line, proving it was usable.
      const normal = await h.send()
      expect(normal.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.counters.messages).toBe(1)
    } finally { await h.close() }
  })
})
