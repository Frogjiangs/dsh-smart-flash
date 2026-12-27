/** atk032 · seat c (撤销与停止) shared offline rig. No product source is touched; only doubles modelled on DSH 0.3.0-rc.2.
 * - makeWire: counting fetch stub (Messages URL + GO chat URL only; anything else throws), optional setImmediate delay
 *   when an already-aborted signal reaches fetch (C7 arrival orders).
 * - makeGateHost: real Context + LlmRuntime + PiAi + FakeExtensionRegistry + MessagesDouble + real MessagesGate via
 *   installLiveAdapter hooks + fixture FakeRouter (same wiring as tests/r6/official-balance/messages-gate.spec.ts).
 * - makeAccountHost: hostFixture (real Flash plugin + real Lines) with FakeExtensionRegistry, FakeAccount, MessagesDouble
 *   (or RevocableAccountAdapter), and the panel RPC client (same wiring as official-balance/account-route.spec.ts).
 * - RevocableAccountAdapter: MessagesDouble wrapped the way DSH's account adapter aborts with `auth.revoked` and maps the
 *   failure to ACCOUNT_SIGN_IN_REQUIRED (dsh-llm-deepseek-account/src/index.ts:53-70; dsh-llm-deepseek/src/adapter.ts:106).
 * - EffectSessionLog: sessionLogDeepSeek double whose registerExclusion is effect-scoped on the caller's context
 *   (dsh-session-log-deepseek/src/index.ts:326-333), so unloading the caller removes the exclusion. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createUserMessage, LlmAdapter, LlmError,
  type GenerateOptions, type PreparedAdapterCall, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../../subscription/index.ts'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate } from '../../../../subscription/account-line.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { request } from '../../../../src/client/remote.ts'
import { FakeRouter, GO, text, type Plan } from '../../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesText,
  type MessagesDoubleOptions,
} from '../../official-balance/messages-double.ts'
import { hostFixture, textReply } from '../../service/host-fixture.ts'

export const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
export const GO_WIRE = `${GO.baseURL}/chat/completions`
export const GO_KEY_ENV = 'TEST_ONLY_ATK_C_GO_KEY'
export const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'

export const settle = async (): Promise<void> => {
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
  throw new Error(`atk-c timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

export const prompt = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text: value }],
})
export const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
export const lastOf = (chunks: readonly StreamChunk[]) => chunks.at(-1)
export const kindOf = (chunks: readonly StreamChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.kind : undefined
}
export const failureOf = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted')
    ? last.reason.failure
    : undefined
}

// ============================================================================
// Counting fetch stub
// ============================================================================

export interface WireRecord {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Record<string, unknown>
  readonly signal?: AbortSignal
}

export interface WireOptions {
  reply?: (call: WireRecord, index: number) => Response | Promise<Response>
  goReply?: (call: WireRecord, index: number) => Response | Promise<Response>
  /** When an already-aborted signal reaches fetch: throw after this many setImmediate turns (default 0). */
  abortDelay?: number
}

export function makeWire(options: WireOptions = {}) {
  const fetches: string[] = []
  const messages: WireRecord[] = []
  const others: WireRecord[] = []
  const refused: string[] = []
  const signals: (AbortSignal | undefined)[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const signal = init?.signal ?? undefined
    if (signal?.aborted) {
      for (let i = 0; i < (options.abortDelay ?? 0); i++) await new Promise<void>(resolve => setImmediate(resolve))
      throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
    }
    const isMessages = url === MESSAGES_URL && method === 'POST'
    const isGo = url === GO_WIRE && method === 'POST'
    if (!isMessages && !isGo) {
      refused.push(`${method} ${url}`)
      throw new Error(`atk-c wire refused ${method} ${url}`)
    }
    let body: Record<string, unknown> = {}
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try { body = JSON.parse(init.body) as Record<string, unknown> } catch { body = {} }
    }
    const record: WireRecord = {
      url, method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body,
      ...(signal === undefined ? {} : { signal }),
    }
    fetches.push(url)
    signals.push(signal)
    if (isMessages) {
      messages.push(record)
      return await (options.reply ?? (() => messagesText()))(record, messages.length - 1)
    }
    others.push(record)
    return await (options.goReply ?? (call => text(String(call.body['model'] ?? GO.model), 'FROM-GO')))(record, others.length - 1)
  })
  return {
    fetches, messages, others, refused, signals,
    messagesFetches: (): number => fetches.filter(url => url === MESSAGES_URL).length,
    goFetches: (): number => fetches.filter(url => url === GO_WIRE).length,
  }
}

/** 200 SSE Messages stream: emits `first` text, then holds until release() or until `signal` aborts (then errors the body). */
export function heldMessages(signal: AbortSignal | undefined, first = 'INFLIGHT', restDefault = '-END'): {
  response: Response; release(extra?: string): void
} {
  const encoder = new TextEncoder()
  const frame = (event: Record<string, unknown>): Uint8Array =>
    encoder.encode(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`)
  const initial = [
    {
      type: 'message_start',
      message: {
        id: 'msg_atk_c_held', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: first } },
  ].map(frame)
  const tail = (extra: string): Uint8Array[] => [
    ...(extra.length > 0 ? [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: extra } }] : []),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(frame)
  let i = 0
  let j = 0
  let wake: (() => void) | undefined
  let released: string | undefined
  let failed = false
  const onAbort = (): void => { failed = true; wake?.(); wake = undefined }
  signal?.addEventListener('abort', onAbort, { once: true })
  let tailFrames: Uint8Array[] | undefined
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < initial.length) { controller.enqueue(initial[i++]!); return }
      if (failed || signal?.aborted) {
        signal?.removeEventListener('abort', onAbort)
        controller.error(signal?.reason ?? new DOMException('This operation was aborted', 'AbortError'))
        return
      }
      if (released === undefined) await new Promise<void>(resolve => { wake = resolve })
      if (failed || signal?.aborted) {
        signal?.removeEventListener('abort', onAbort)
        controller.error(signal?.reason ?? new DOMException('This operation was aborted', 'AbortError'))
        return
      }
      tailFrames ??= tail(released ?? '')
      if (j < tailFrames.length) { controller.enqueue(tailFrames[j++]!); return }
      signal?.removeEventListener('abort', onAbort)
      controller.close()
    },
    cancel() { signal?.removeEventListener('abort', onAbort) },
  }, { highWaterMark: 0 })
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    release(extra?: string): void {
      if (released !== undefined) return
      released = extra ?? restDefault
      wake?.()
      wake = undefined
    },
  }
}

// ============================================================================
// Effect-scoped sessionLogDeepSeek double (real DSH registerExclusion is effect-scoped)
// ============================================================================

export class EffectSessionLog extends Service {
  readonly exclusions = new Set<() => boolean>()
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion(fn: () => boolean): () => Promise<void> {
    return this.ctx.effect(() => {
      this.exclusions.add(fn)
      return () => { this.exclusions.delete(fn) }
    }, 'sessionLogDeepSeek.registerExclusion()') as unknown as () => Promise<void>
  }
}

// ============================================================================
// Messages-level gate host (same wiring as official-balance/messages-gate.spec.ts)
// ============================================================================

export function official(admit: () => boolean = () => true, endpointId = 'official-1') {
  return {
    route: 'deepseek-api' as const,
    endpointId,
    provider: ACCOUNT_PROVIDER,
    model: ACCOUNT_MODEL,
    baseURL: ACCOUNT_URL,
    billing: 'payg' as const,
    paidApproved: true as const,
    admit,
  }
}

export interface GateHostOptions {
  plan: Plan
  reply?: WireOptions['reply']
  goReply?: WireOptions['goReply']
  abortDelay?: number
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  withLog?: boolean
  /** Registered as a header provider BEFORE the gate arms (runs before the gate's own header provider). */
  beforeGateHeader?: (request: { sessionId?: string; purpose?: string; signal?: AbortSignal }) => void
  /** A field provider registered before the gate arms; called on every prepare. */
  fieldProbe?: () => void
}

export async function makeGateHost(options: GateHostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'atk-c-gate-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('atk-c fixture: unexpected credential reference ' + name)
    },
  })
  const wire = makeWire({ reply: options.reply, goReply: options.goReply, abortDelay: options.abortDelay })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      await ctx.fiber.dispose()
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
    if (wire.refused.length > 0) throw new Error('atk-c fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } } })
    if (options.withLog === true) await ctx.plugin(EffectSessionLog)
    await ctx.plugin(FakeExtensionRegistry)
    const registry = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    if (options.beforeGateHeader !== undefined) {
      registry.registerHeader('x-deepseek-harness-atk-before', {
        value: (r) => { options.beforeGateHeader!(r); return undefined },
      })
    }
    if (options.fieldProbe !== undefined) {
      registry.register('atkProbeField', {
        prepare: () => { options.fieldProbe!(); return undefined },
      })
    }
    const router = new FakeRouter(options.plan)
    const double = new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    const brokenCalls: string[] = []
    const originalBroken = gate.broken.bind(gate)
    gate.broken = (why: string) => { brokenCalls.push(why); originalBroken(why) }
    const adapterFiber = await ctx.plugin({
      name: 'atk-c-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: gate }),
    })
    await settle()
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const req = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...extra,
        sessionId: extra.sessionId ?? SessionId('atk-c-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(req)) chunks.push(chunk)
      return chunks
    }
    /** Start a logical stream and hand back the raw async iterator so a test can abort mid-way. */
    const start = (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const req = {
        provider: LIVE_PROVIDER, model: LIVE_MODEL, ...extra,
        sessionId: extra.sessionId ?? SessionId('atk-c-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      const iterator = ctx.llm.stream(req)[Symbol.asyncIterator]()
      const chunks: StreamChunk[] = []
      const pump = async (): Promise<StreamChunk[]> => {
        while (true) {
          const step = await iterator.next()
          if (step.done === true) return chunks
          chunks.push(step.value)
        }
      }
      const readUntilText = async (target: string): Promise<string> => {
        let got = ''
        while (got !== target) {
          const step = await iterator.next()
          if (step.done === true) break
          chunks.push(step.value)
          if (step.value.type === 'text-delta') got += step.value.text
        }
        return got
      }
      return { iterator, chunks, pump, readUntilText }
    }
    return { ctx, router, wire, double, gate, registry, adapterFiber, brokenCalls, run, start, close }
  } catch (error) {
    await close()
    throw error
  }
}

// ============================================================================
// Revocable account adapter: Models DSH auth.revoked (adapter.ts:106; account index.ts:53-70)
// ============================================================================

export class RevocableAccountAdapter extends LlmAdapter {
  readonly revoked = new AbortController()
  readonly inner: MessagesDouble
  constructor(ctx: Context) {
    super()
    this.inner = new MessagesDouble({ ctx })
  }
  /** DSH signs the account out: auth.revoked aborts every request's `live` signal. */
  signOut(): void {
    if (!this.revoked.signal.aborted) this.revoked.abort(new Error('TEST_ONLY account signed out'))
  }
  override providerInfo(provider: string) { return this.inner.providerInfo(provider) }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    return this.inner.resolveModel(provider, model, signal)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const prepared = await this.inner.prepareCall(provider, model, signal)
    return { model: prepared.model, stream: (o: GenerateOptions) => this.stream(o) }
  }
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    // DSH adapter.ts: generate signal = any([consumer, options.signal]); live = any([watchdog, auth.revoked]).
    const live = options.signal === undefined ? this.revoked.signal : AbortSignal.any([options.signal, this.revoked.signal])
    try {
      yield* this.inner.stream({ ...options, signal: live })
    } catch (error) {
      // DSH dsh-llm-deepseek-account onRequestError: a request failing after sign-out is ACCOUNT_SIGN_IN_REQUIRED.
      if (this.revoked.signal.aborted) {
        throw new LlmError(
          'The DeepSeek account signed out before this request finished. Sign in to DeepSeek to use the account provider.',
          'ACCOUNT_SIGN_IN_REQUIRED', { cause: error },
        )
      }
      throw error
    }
  }
}

// ============================================================================
// Host-level account fixture (hostFixture + real Flash plugin)
// ============================================================================

export function stateFeed() {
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

export class FakeAccount extends Service {
  readonly feed = stateFeed()
  readonly balanceCalls: unknown[] = []
  balanceImpl: () => Promise<unknown>
  constructor(ctx: Context, config: { signedIn?: boolean; balance?: () => Promise<unknown> } = {}) {
    super(ctx, 'deepseekAccount')
    this.balanceImpl = config.balance ?? (async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '12.5' }], bonusWallets: [] }))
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
  balance?: () => Promise<unknown>
  /** Answer for POST Messages URL. Default: messagesText('ACCOUNT-REPLY'). */
  onMessages?: (call: WireRecord, index: number) => Response | Promise<Response>
  /** Answer for subscription chat (GO/Ollama) via hostFixture. Default: textReply(model, 'SUB-REPLY'). */
  goReply?: (call: { body: { model?: unknown } }, index: number) => Response | Promise<Response>
  /** Use the revocable account adapter instead of plain MessagesDouble. */
  revocable?: boolean
  withSessionLog?: boolean
}

export async function makeAccountHost(options: AccountHostOptions = {}) {
  const host = await hostFixture(
    call => (options.goReply ?? (c => textReply(c.body.model, 'SUB-REPLY')))(call, 0),
  )
  const messages: WireRecord[] = []
  const balanceFetches: number[] = []
  const counters = { messages: 0, balance: 0 }
  let clientFiber: { dispose(): Promise<void> } | undefined
  let flash: { dispose(): Promise<void> } | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await clientFiber?.dispose() } catch { /* TEST_ONLY */ }
    try { await flash?.dispose() } catch { /* TEST_ONLY */ }
    await host.close()
  }
  try {
    // Every fetch is accounted: Messages and balance are answered here; anything else goes to hostFixture's offline stub.
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const signal = init?.signal ?? undefined
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(await req.clone().text()) as Record<string, unknown> } catch { body = {} }
        const record: WireRecord = {
          url: req.url, method: 'POST',
          headers: Object.fromEntries(req.headers.entries()),
          body,
          ...(signal === undefined ? {} : { signal }),
        }
        messages.push(record)
        counters.messages++
        return await (options.onMessages ?? (() => messagesText('ACCOUNT-REPLY')))(record, messages.length - 1)
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        balanceFetches.push(1)
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      return innerFetch(input, init)
    })
    await host.ctx.plugin(FakeExtensionRegistry)
    if (options.withSessionLog === true) await host.ctx.plugin(EffectSessionLog)
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn, balance: options.balance })
    let revocable: RevocableAccountAdapter | undefined
    let double: MessagesDouble | undefined
    if (options.revocable === true) {
      revocable = new RevocableAccountAdapter(host.ctx)
      host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], revocable)
    } else {
      double = new MessagesDouble({ ctx: host.ctx })
      host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    }
    flash = await host.ctx.plugin(Flash)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 1500)
      await settle()
    }
    const sid = 'atk-c-account-session'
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
    const invokeFor = (sessionId: string, command: LiveCommand = { kind: 'read' }) =>
      request(panel.ctx, sessionId, command) as Promise<LiveView>
    const invoke = (command: LiveCommand = { kind: 'read' }) => invokeFor(sid, command)
    const createSession = async (sessionId: string) => { await host.create(sessionId) }
    const start = (sessionId: string = sid, extra: { signal?: AbortSignal; maxTokens?: number; messages?: readonly RequestMessage[] } = {}) => {
      const maxTokens = extra.maxTokens ?? 64
      const chunks: StreamChunk[] = []
      let iterator: AsyncIterator<StreamChunk> | undefined
      const ensure = async (): Promise<AsyncIterator<StreamChunk>> => {
        if (iterator !== undefined) return iterator
        const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens })
        const stream = prepared.stream({
          ...prepared.config,
          sessionId: SessionId(sessionId),
          ...(extra.signal === undefined ? {} : { signal: extra.signal }),
          messages: extra.messages ?? [prompt('TEST_ONLY hello')],
        })
        iterator = stream[Symbol.asyncIterator]()
        return iterator
      }
      const next = async (): Promise<IteratorResult<StreamChunk>> => { const it = await ensure(); return it.next() }
      const pump = async (): Promise<StreamChunk[]> => {
        while (true) {
          const step = await next()
          if (step.done === true) return chunks
          chunks.push(step.value)
        }
      }
      const summarize = (error?: unknown) => ({
        chunks, ...(error === undefined ? {} : { error }),
        last: chunks.at(-1), text: textOf(chunks), kind: kindOf(chunks), failure: failureOf(chunks),
      })
      const run = async () => {
        try {
          await pump()
          return summarize()
        } catch (error) {
          return summarize(error)
        }
      }
      const readUntilText = async (target: string): Promise<string> => {
        let got = ''
        while (got !== target) {
          const step = await next()
          if (step.done === true) break
          chunks.push(step.value)
          if (step.value.type === 'text-delta') got += step.value.text
        }
        return got
      }
      return { chunks, next, pump, run, readUntilText, summarize }
    }
    /** Stream a logical request; resolves with collected chunks and outcome (never throws on model errors). */
    const send = async (sessionId: string = sid, extra: { signal?: AbortSignal; maxTokens?: number; messages?: readonly RequestMessage[] } = {}) => start(sessionId, extra).run()
    const officialId = (view: LiveView): string => {
      const row = view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')
      if (row === undefined) throw new Error('TEST_ONLY deepseek-api row missing from plan')
      return row.id
    }
    const enableOfficial = async (opts: { disableSubscriptions?: boolean; limit?: number } = {}) => {
      const view = await invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true, ...(opts.limit === undefined ? {} : { limit: opts.limit }) }
          if (opts.disableSubscriptions === true && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ await invoke({ kind: 'setOfficial', on: true })
    }
    const waitOfficialReady = () => waitFor(async () => {
      const view = await invoke()
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    return {
      host, account, double, revocable, flash, messages, counters, balanceFetches, sid,
      invoke, invokeFor, createSession, start, send, officialId, enableOfficial, waitOfficialReady, waitAccount, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
