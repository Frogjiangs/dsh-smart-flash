/** atk032 claude harness — copied from the sc seat's offline Host fixture, plus: settings.mutate, a counted/hangable
 * account adapter (resolveModel is what asks DSH for the account's model list), and aborted fetches refused as real fetch does.
 * Reuses service/host-fixture.ts + official-balance/messages-double.ts (FakeExtensionRegistry / MessagesDouble).
 * Every fetch is intercepted and counted here or by hostFixture's offline stub; nothing opens a socket, reads the user's
 * DSH data, or enables the real official balance. */
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { vi } from 'vitest'
import * as Flash from '../../../../subscription/index.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../../subscription/account-line.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { request } from '../../../../src/client/remote.ts'
import { hostFixture, textReply, type WireCall } from '../../service/host-fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesText,
  type MessagesDoubleOptions,
} from '../../official-balance/messages-double.ts'
export { messagesText }

type Host = Awaited<ReturnType<typeof hostFixture>>
type FixtureOptions = NonNullable<Parameters<typeof hostFixture>[1]>

export const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
export const DS_BASE = 'https://api.deepseek.com/v1'
export const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
export const DS_KEY_ENV = 'TEST_ONLY_SC_DS_KEY'
export const DS_KEY_VALUE = 'TEST_ONLY_placeholder_ds_key_not_a_real_key'

export type OpenHost = { close(): Promise<void> }
export const openHosts: OpenHost[] = []
export async function closeOpenHosts(): Promise<void> {
  vi.restoreAllMocks()
  for (const h of openHosts.splice(0).reverse()) {
    try { await h.close() } catch { /* TEST_ONLY */ }
  }
}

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

export interface FakeAccountConfig {
  signedIn?: boolean
  balance?: (meta: unknown) => Promise<unknown>
  /** Extra fields an over-sharing host projection might carry (S15 sentinel test); SF must ignore and never log them. */
  extra?: Record<string, unknown>
}

export class FakeAccount extends Service {
  readonly feed = stateFeed()
  readonly balanceCalls: unknown[] = []
  balanceImpl: (meta: unknown) => Promise<unknown>
  readonly extra: Record<string, unknown>
  constructor(ctx: Context, config: FakeAccountConfig = {}) {
    super(ctx, 'deepseekAccount')
    this.extra = config.extra ?? {}
    this.balanceImpl = config.balance ?? (async () => ({
      status: 'ready',
      value: [{ currency: 'CNY', balance: '100.00', ...this.extra }],
      bonusWallets: [],
    }))
    if (config.signedIn !== false) this.feed.push({ state: { status: 'credential-stored', ...this.extra } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return this.balanceImpl(meta)
  }
}

/** MessagesDouble that counts model look-ups and can hold them: in DSH that look-up waits for the account's model list. */
export class CountingDouble extends MessagesDouble {
  resolveCalls = 0
  readonly resolveSignals: (AbortSignal | undefined)[] = []
  /** While set, resolveModel waits for it (DSH gives the wait up when the caller's signal aborts). */
  hang: Promise<void> | undefined
  override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    this.resolveCalls++
    this.resolveSignals.push(signal)
    if (this.hang !== undefined) {
      await Promise.race([this.hang, new Promise<never>((_, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })])
    }
    return super.resolveModel(provider, model, signal)
  }
}

export interface WireBodyCall {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

export interface AccountHostOptions {
  signedIn?: boolean
  balance?: (meta: unknown) => Promise<unknown>
  accountExtra?: Record<string, unknown>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  doubleOverride?: (ctx: Context) => MessagesDouble
  providers?: Record<string, unknown>
  credentials?: Record<string, string>
  subReply?: (call: WireCall, index: number) => Response | Promise<Response>
  messagesReply?: (call: WireBodyCall, index: number) => Response | Promise<Response>
  keyChatReply?: (call: WireBodyCall, index: number) => Response | Promise<Response>
  balanceHttpReply?: (call: WireBodyCall) => Response | Promise<Response>
  flashOptions?: Record<string, unknown>
  mutable?: boolean
}

export interface SendOptions {
  sessionId?: string
  purpose?: string
  timeoutMs?: number
  messages?: readonly RequestMessage[]
  reasoningEffort?: string
  maxTokens?: number
}

const encoder = new TextEncoder()
/** A subscription reply whose SSE stream stays open after the first text chunk, holding its seat until released. */
export function holdSse(model: string): Response {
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

/** A Messages (official account) SSE stream that yields one text delta and then stays open until the signal aborts. */
export function holdMessagesSse(text = 'OFFICIAL-HOLD', signal?: AbortSignal): Response {
  const frames: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_hold', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ]
  const pending = frames.map(event => encoder.encode(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`))
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = pending.shift()
      if (next !== undefined) { controller.enqueue(next); return }
      return new Promise<void>(resolve => {
        if (signal?.aborted) { resolve(); return }
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** A 200 Messages SSE reply carrying one tool_use block (official-produced tool step, S13). */
export function messagesToolCall(id: string, name: string, input: Record<string, unknown>): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_tool', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  const body = events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

export type StreamChunks = {
  chunks: StreamChunk[]
  error: unknown
  last: StreamChunk | undefined
}

export async function makeAccountHost(options: AccountHostOptions = {}) {
  const fixtureOptions: FixtureOptions = {}
  if (options.providers !== undefined) fixtureOptions.providers = options.providers as never
  if (options.credentials !== undefined) fixtureOptions.credentials = options.credentials
  if (options.mutable === true) fixtureOptions.mutable = true
  const subReply = options.subReply ?? ((call: WireCall) => textReply(call.body.model, 'SUB-REPLY'))
  const host = await hostFixture((call, index) => subReply(call, index), fixtureOptions)
  const counters = { messages: 0, balance: 0, keyChat: 0, urls: [] as string[] }
  let closed = false
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  let account: FakeAccount
  let double: MessagesDouble
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    await host.close()
  }
  openHosts.push({ close })
  try {
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')).toUpperCase()
      const parse = (): WireBodyCall => {
        let body: Record<string, unknown> = {}
        if (typeof init?.body === 'string' && init.body.length > 0) {
          try { body = JSON.parse(init.body) as Record<string, unknown> } catch { body = {} }
        }
        let headers: Record<string, string> = {}
        try { headers = Object.fromEntries(new Headers(init?.headers ?? (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined)).entries()) } catch { /* TEST_ONLY */ }
        return { url, headers, body }
      }
      if (init?.signal?.aborted) throw init.signal.reason
      if (method === 'POST' && url === MESSAGES_URL) {
        const index = counters.messages++
        counters.urls.push(url)
        const call = parse()
        return options.messagesReply === undefined ? messagesText('ACCOUNT-REPLY') : options.messagesReply(call, index)
      }
      if (method === 'GET' && url === DS_BALANCE_URL) {
        counters.balance++
        counters.urls.push(url)
        const call = parse()
        if (options.balanceHttpReply !== undefined) return options.balanceHttpReply(call)
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      if (method === 'POST' && url === `${DS_BASE}/chat/completions`) {
        const index = counters.keyChat++
        counters.urls.push(url)
        const call = parse()
        if (options.keyChatReply !== undefined) return options.keyChatReply(call, index)
        return textReply(String(call.body['model'] ?? 'deepseek-flash'), 'KEY-REPLY')
      }
      return innerFetch(input, init)
    })
    await host.ctx.plugin(FakeExtensionRegistry)
    account = new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance, extra: options.accountExtra })
    double = options.doubleOverride !== undefined
      ? options.doubleOverride(host.ctx)
      : new CountingDouble({ ctx: host.ctx, ...options.double })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash, options.flashOptions as never)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const ownerSid = 'owner-main'
    await host.create(ownerSid)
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
    const invoke = (command: LiveCommand = { kind: 'read' }, sid = ownerSid) =>
      request(panel.ctx, sid, command) as Promise<LiveView>
    const view = (sid = ownerSid) => invoke({ kind: 'read' }, sid)
    const send = async (opts: SendOptions = {}): Promise<StreamChunks> => {
      const chunks: StreamChunk[] = []
      const sessionId = opts.sessionId ?? ownerSid
      try {
        // As dsh-agent-loop does (agent.ts:626): the level and the user's stop are already in the preparation.
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), opts.timeoutMs ?? 4000)
        timer.unref?.()
        const prepared = await host.ctx.llm.prepareCall({
          provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: opts.maxTokens ?? 64,
          ...(opts.reasoningEffort === undefined ? {} : { reasoningEffort: opts.reasoningEffort as never }),
        }, ac.signal)
        try {
          for await (const chunk of prepared.stream({
            ...prepared.config,
            sessionId: SessionId(sessionId),
            signal: ac.signal,
            ...(opts.purpose === undefined ? {} : { purpose: opts.purpose as never }),
            messages: opts.messages ?? [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hello' }] })],
          })) chunks.push(chunk)
        } finally { clearTimeout(timer) }
      } catch (error) {
        return { chunks, error, last: chunks.at(-1) }
      }
      return { chunks, error: undefined, last: chunks.at(-1) }
    }
    /** 0.3.5: only setOfficial turns the official balance on; 「保存」 keeps its switch as in force. */
    const enableOfficial = async (disableSubscriptions: boolean) => {
      const current = await invoke()
      if (disableSubscriptions) {
        await invoke({ kind: 'saveEndpoints', plan: {
          ...current.endpointPlan,
          endpoints: current.endpointPlan.endpoints.map(e => e.route === 'go' || e.route === 'ollama' ? { ...e, enabled: false } : e),
        } })
      }
      await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const current = await invoke()
      const ep = current.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? current : undefined
    }, 'official row ready')
    /** Occupies a subscription (Go) seat with a held SSE answer; the reply function must answer TEST_ONLY hold marker with holdSse. */
    const holdSubscriptionSeat = async (sessionId: string, prompt = 'TEST_ONLY hold seat') => {
      await host.create(sessionId)
      const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      const ac = new AbortController()
      const iterator = prepared.stream({
        ...prepared.config,
        sessionId: SessionId(sessionId),
        signal: ac.signal,
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })],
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
    const service = () => host.ctx.get('smartFlashSubscriptions' as never) as unknown as {
      officialBalanceEnabled(): boolean
      observeDispatch(id: string, receive: (route: string, endpoint: string) => void, options?: { subscriptionOnly?: boolean }): () => void
      observeWait(id: string, receive: (wait: unknown) => void): () => void
    }
    return {
      host, account, double, counters, sid: ownerSid, invoke, view, send, enableOfficial, waitOfficialReady,
      waitAccount, holdSubscriptionSeat, service, close,
      /** Unload Smart Flash only; DSH, the account and the double stay. */
      unloadFlash: async () => { const f = flash; flash = undefined; await f?.dispose() },
    }
  } catch (error) {
    await close()
    throw error
  }
}

export type AccountHost = Awaited<ReturnType<typeof makeAccountHost>>
