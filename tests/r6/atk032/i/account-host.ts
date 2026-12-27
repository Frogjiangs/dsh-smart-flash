/** ATK032-i shared offline host for I1–I6 (installation & rollback axis).
 * Same shape as tests/r6/official-balance/account-route.spec.ts: a real hostFixture with an offline counting fetch
 * wrapper, K2's MessagesDouble + FakeExtensionRegistry, and a fake deepseekAccount service. Every variant
 * (missing extension service, missing adapter, missing account service, renamed hooks, another DSH version) is a switch here.
 * No network, no real DSH data, no credentials. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { APP_IDENTITY, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { request } from '../../../../src/client/remote.ts'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { defaultEndpoints, validateEndpoints, type EndpointPlan } from '../../../../src/endpoints.ts'
import { hostFixture, textReply } from '../../service/host-fixture.ts'
import { FakeExtensionRegistry, MessagesDouble, messagesText } from '../../official-balance/messages-double.ts'

export const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
export const DS_BASE_URL = 'https://api.deepseek.com/v1'
export const DS_KEY_CHAT_URL = `${DS_BASE_URL}/chat/completions`
export const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
export const NEW_OPEN_TEXT = '请在 DSH 左下角「更多 → 登录」登录 DeepSeek，或到「设置 → 模型」添加 DeepSeek API 密钥，再打开。'
/** Signed in already, but the login account cannot pay here: 「先登录」 would send the user in a circle. */
export const SIGNED_IN_TEXT = '这个版本的 DSH 还不能用登录账号付费，请到「设置 → 模型」添加 DeepSeek API 密钥，再打开。'
export const OFFICIAL_ROUTE = 'deepseek-api'

export type Host = Awaited<ReturnType<typeof hostFixture>>

export const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}

export async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, what: string, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined) return value
    } catch (error) { last = error }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`ATK032-i timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

export function stateDir(home: string): string {
  return join(home, 'state', 'smart-flash-subscriptions')
}

/** Plan with go + ollama + the official balance row (providerRef 'deepseek', as the user's stored row is). */
export function officialPlan(options: { official?: boolean; subscriptions?: boolean; providerRef?: string } = {}): EndpointPlan {
  const base = defaultEndpoints()
  const subs = options.subscriptions !== false
  return validateEndpoints({
    revision: 0,
    groups: [...base.groups, { id: 'deepseek-api-main', route: OFFICIAL_ROUTE, label: '默认账号', limit: 4 }],
    endpoints: [
      ...base.endpoints.map(e => (e.route === 'go' || e.route === 'ollama') ? { ...e, enabled: subs } : { ...e, enabled: false }),
      {
        id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: OFFICIAL_ROUTE, group: 'deepseek-api-main', limit: 4,
        enabled: options.official === true, ...(options.official === true ? { paidApproved: true } : {}),
        providerRef: options.providerRef ?? 'deepseek',
      },
    ],
  })
}

/** Write an initial endpoints.sqlite into the host's state directory before the plugin loads (a user's saved state). */
export function seedPlan(home: string, plan: EndpointPlan): void {
  const dir = stateDir(home)
  mkdirSync(dir, { recursive: true })
  const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan)
  store.close()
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

class RenamedHooks extends Service {
  constructor(ctx: Context) { super(ctx, 'deepseekLlmApiExtensions') }
}

export class FakeAccount extends Service {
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

export interface AccountHostOptions {
  signedIn?: boolean
  /** Provide the deepseekAccount service (default true). */
  accountService?: boolean
  /** Register the deepseek-account Messages adapter (default true). */
  accountAdapter?: boolean
  /** Provide deepseekLlmApiExtensions (default true). */
  extensionService?: boolean
  /** The service is there, but a later DSH renamed its hooks. */
  hooksRenamed?: boolean
  balance?: () => Promise<unknown>
  providers?: Record<string, unknown>
  credentials?: Record<string, string>
  allowKeyChat?: boolean
  /** The settings can be changed while the host runs. */
  mutable?: boolean
  /** Temporarily replace APP_IDENTITY.version while the plugin loads/arms (restored on close). */
  version?: string
  /** Run before the Flash plugin loads (seed state files into the host's home). */
  beforePlugin?: (home: string) => void | Promise<void>
}

export type AccountHost = Awaited<ReturnType<typeof makeAccountHost>>

export async function makeAccountHost(options: AccountHostOptions = {}) {
  const fixtureOptions: NonNullable<Parameters<typeof hostFixture>[1]> = {}
  if (options.providers !== undefined) fixtureOptions.providers = options.providers as never
  if (options.credentials !== undefined) fixtureOptions.credentials = options.credentials
  if (options.mutable) fixtureOptions.mutable = true
  const host = await hostFixture(call => textReply(call.body.model, 'SUB-REPLY'), fixtureOptions)
  const counters = { messages: 0, balance: 0, keyChat: 0 }
  let closed = false
  const savedVersion = APP_IDENTITY.version
  if (options.version !== undefined) APP_IDENTITY.version = options.version
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    APP_IDENTITY.version = savedVersion
    await host.close()
  }
  try {
    // Every fetch is accounted: Messages, the balance endpoint and (when allowed) the API-Key chat URL are answered
    // here; anything else goes to the fixture's own offline stub (which throws for URLs it does not list).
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
      if (options.allowKeyChat === true && req.method === 'POST' && req.url === DS_KEY_CHAT_URL) {
        const body = await req.json() as { model?: unknown }
        counters.keyChat++
        return textReply(String(body.model ?? 'deepseek-flash'), 'KEY-REPLY')
      }
      return innerFetch(input, init)
    })
    if (options.extensionService !== false) await host.ctx.plugin(options.hooksRenamed === true ? RenamedHooks : FakeExtensionRegistry)
    const account = options.accountService === false ? undefined : new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance })
    const double = options.accountAdapter === false ? undefined : new MessagesDouble({ ctx: host.ctx })
    if (double !== undefined) host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    if (options.beforePlugin !== undefined) await options.beforePlugin(host.home)
    flash = await host.ctx.plugin(Flash)
    const waitAccount = async () => {
      if (account === undefined) return
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const sid = 'atk032i-account-host'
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
    const send = async (opts: { purpose?: string } = {}) => {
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
            ...(opts.purpose === undefined ? {} : { purpose: opts.purpose as never }),
            messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hello' }] })],
          })) chunks.push(chunk)
        } finally { clearTimeout(timer) }
      } catch (error) {
        return { chunks, error, last: chunks.at(-1) }
      }
      return { chunks, error: undefined, last: chunks.at(-1) }
    }
    const setOfficial = async (on: boolean, opts: { disableSubscriptions?: boolean } = {}) => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === OFFICIAL_ROUTE) return { ...e, enabled: on }
          if (opts.disableSubscriptions && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      if (opts.disableSubscriptions) await invoke({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ return invoke({ kind: 'setOfficial', on })
    }
    return {
      host, account, double, counters, sid, invoke, send, setOfficial, waitAccount, close,
      version: () => APP_IDENTITY.version,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export const textsOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')

export function officialRowOf(view: LiveView): Record<string, unknown> {
  const row = view.endpoints.find(e => e.route === OFFICIAL_ROUTE)
  if (row === undefined) throw new Error('ATK032-i deepseek-api row missing from view')
  return row as unknown as Record<string, unknown>
}

export const waitOfficialReady = (h: AccountHost) => waitFor(async () => {
  const view = await h.invoke()
  const ep = view.endpoints.find(e => e.route === OFFICIAL_ROUTE)
  return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
}, 'official row ready')
