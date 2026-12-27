/** atk032/sb shared offline harness: real hostFixture + real Flash plugin + FakeExtensionRegistry / FakeAccount /
 * MessagesDouble, with a counting fetch stub. Only MESSAGES_URL, the balance URL and hostFixture's own Go/Ollama wires
 * answer; everything else throws inside hostFixture. No real network, no real account, no credentials. */
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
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
  FakeExtensionRegistry, MessagesDouble, messagesText, type MessagesDoubleOptions, type WireCallRecord,
} from '../../official-balance/messages-double.ts'

export const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
export const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'

type Host = Awaited<ReturnType<typeof hostFixture>>
type FixtureOptions = NonNullable<Parameters<typeof hostFixture>[1]>
type Open = { close(): Promise<void> }
const opened: Open[] = []

/** Close every host still open (call in afterEach). Idempotent per host. */
export async function closeOpenedHosts(): Promise<void> {
  for (const h of opened.splice(0).reverse()) {
    try { await h.close() } catch { /* TEST_ONLY cleanup */ }
  }
}

export const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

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

export function stateFeed() {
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

export class FakeAccount extends Service {
  readonly feed = stateFeed()
  readonly balanceCalls: unknown[] = []
  constructor(ctx: Context, config: { signedIn?: boolean } = {}) {
    super(ctx, 'deepseekAccount')
    if (config.signedIn !== false) this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return Promise.resolve({ status: 'ready', value: [{ currency: 'CNY', balance: '100.00' }], bonusWallets: [] })
  }
}

export class FakeSessionLog extends Service {
  exclusions: (() => boolean)[] = []
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion(fn: () => boolean): void { this.exclusions.push(fn) }
}

const encoder = new TextEncoder()
/** A subscription reply whose SSE stream stays open after the first text chunk, holding its seat until cancelled. */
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

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

/** Minimal attachments contract like tests/r6/service/image-and-files.spec.ts (claims images, no real disk). */
export function mountAttachments(ctx: { provide: (name: string, val: unknown) => void }): void {
  ctx.provide('attachments', {
    imageLimits: {
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      maxImagesPerMessage: 10, maxImageBytes: 10 * 1024 * 1024, maxMessageImageBytes: 20 * 1024 * 1024,
      maxImagePixels: 25_000_000, maxImageDimension: 8192,
    },
    imageHostPath: (ref: { attachmentId: string }) => `/host/attachments/images/${ref.attachmentId}.png`,
    fileHostPath: (ref: { attachmentId: string; name: string }) => `/host/attachments/files/${ref.attachmentId}-${ref.name}`,
    readImageRequest: async (ref: { width: number; height: number }, target: { width: number; height: number }) => ({
      data: new Uint8Array(TINY_PNG), mediaType: 'image/png' as const, bytes: TINY_PNG.byteLength,
      width: Math.min(ref.width, target.width), height: Math.min(ref.height, target.height),
    }),
  })
  ctx.provide('fs', { processPathFromHostFile: undefined, processPathFromHostPath: (hostPath: string) => hostPath })
}

export interface AccountHostOptions {
  signedIn?: boolean
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  subReply?: (call: WireCall, index: number) => Response | Promise<Response>
  /** Reply to a real POST `${MESSAGES_URL}`; default messagesText('ACCOUNT-REPLY'). */
  messagesReply?: (record: WireCallRecord) => Response | Promise<Response>
  keepWarm?: { on: boolean; minContextTokens: number; maxSessions: number; maxIdleMs: number; lines: Record<string, { ttlMs: number; intervalMs: number; measured: boolean }> }
  mountAttachments?: boolean
  panelSid?: string
}

export interface SendOptions {
  purpose?: string
  reasoningEffort?: string
  messages?: readonly RequestMessage[]
  timeoutMs?: number
  maxTokens?: number
  tools?: readonly ToolSchema[]
}

export type AccountHost = Awaited<ReturnType<typeof makeAccountHost>>

export async function makeAccountHost(options: AccountHostOptions = {}) {
  const fixtureOptions: FixtureOptions = {}
  const host = await hostFixture(
    (call, index) => options.subReply === undefined ? textReply(call.body.model, 'SUB-REPLY') : options.subReply(call, index),
    fixtureOptions,
  )
  const counters = { messages: 0, balance: 0 }
  const messagesCalls: WireCallRecord[] = []
  const allUrls: string[] = []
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
  opened.push({ close })
  try {
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      allUrls.push(req.url)
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        counters.messages++
        const raw = await req.text()
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(raw) as Record<string, unknown> } catch { /* TEST_ONLY */ }
        const record: WireCallRecord = {
          url: req.url, method: req.method,
          headers: Object.fromEntries(req.headers.entries()), body,
        }
        messagesCalls.push(record)
        if (options.messagesReply) return await options.messagesReply(record)
        return messagesText('ACCOUNT-REPLY')
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      return innerFetch(input, init)
    })
    if (options.mountAttachments === true) mountAttachments(host.ctx)
    await host.ctx.plugin(FakeSessionLog)
    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx, { signedIn: options.signedIn })
    const double = new MessagesDouble({ ctx: host.ctx, ...options.double })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash, options.keepWarm === undefined ? {} : { keepWarm: options.keepWarm } as never)
    const waitAccount = async () => {
      await waitFor(() => account.feed.taken >= 1 ? true : undefined, 'account state consumed', 2000)
      await settle()
    }
    const panelSid = options.panelSid ?? 'atk-sb-panel'
    await host.create(panelSid)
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
    const invoke = (command: LiveCommand = { kind: 'read' }, sid: string = panelSid) =>
      request(panel.ctx, sid, command) as Promise<LiveView>
    const createSession = async (sid: string) => {
      const agent = await host.create(sid)
      return agent
    }
    const send = async (sid: string, options: SendOptions = {}) => {
      const chunks: StreamChunk[] = []
      try {
        const prepared = await host.ctx.llm.prepareCall({
          provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: options.maxTokens ?? 64,
          ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort as never }),
        })
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('TEST_ONLY request timeout')), options.timeoutMs ?? 5000)
        timer.unref?.()
        try {
          for await (const chunk of prepared.stream({
            ...prepared.config,
            sessionId: SessionId(sid),
            signal: ac.signal,
            ...(options.purpose === undefined ? {} : { purpose: options.purpose as never }),
            ...(options.tools === undefined ? {} : { tools: options.tools as never }),
            messages: options.messages === undefined
              ? [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY hello' }] })]
              : [...options.messages],
          } as GenerateOptions)) chunks.push(chunk)
        } finally { clearTimeout(timer) }
      } catch (error) {
        const last = chunks.at(-1)
        const finish = last?.type === 'finish' ? last : undefined
        const text = chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
        return { chunks, error, last, finish, text }
      }
      const last = chunks.at(-1)
      const finish = last?.type === 'finish' ? last : undefined
      const text = chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
      return { chunks, error: undefined, last, finish, text }
    }
    const enableOfficial = async (disableSubscriptions: boolean, sid: string = panelSid) => {
      const view = await invoke({ kind: 'read' }, sid)
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true }
          if (disableSubscriptions && (e.route === 'go' || e.route === 'ollama')) return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan }, sid)
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ await invoke({ kind: 'setOfficial', on: true }, sid)
    }
    const disableSubscriptionsAndEnableOfficial = async (sid: string = panelSid) => {
      const view = await invoke({ kind: 'read' }, sid)
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => {
          if (e.route === 'deepseek-api') return { ...e, enabled: true }
          if (e.route === 'go' || e.route === 'ollama') return { ...e, enabled: false }
          return e
        }),
      }
      await invoke({ kind: 'saveEndpoints', plan }, sid)
      /* 0.3.5: 保存不动官方开关，只有 setOfficial 能动 */ await invoke({ kind: 'setOfficial', on: true }, sid)
    }
    const waitOfficialReady = (sid: string = panelSid) => waitFor(async () => {
      const view = await invoke({ kind: 'read' }, sid)
      const ep = view.endpoints.find(e => e.route === 'deepseek-api')
      return ep?.state === 'ready' && ep?.checkState === 'ok' ? view : undefined
    }, 'official row ready')
    const officialGroupId = async (sid: string = panelSid) => {
      const view = await invoke({ kind: 'read' }, sid)
      const group = view.endpointPlan.groups.find(g => g.route === 'deepseek-api')
      if (!group) throw new Error('TEST_ONLY official group not in plan')
      return group.id
    }
    return {
      host, account, double, counters, messagesCalls, allUrls, panelSid, invoke, createSession, send,
      enableOfficial, disableSubscriptionsAndEnableOfficial, waitOfficialReady, waitAccount, officialGroupId,
      wait: waitFor, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Hold the single Go subscription seat with an unfinished main request (like aux-subscription-only's helper). */
export async function holdSubscriptionSeat(h: AccountHost, sessionId: string) {
  await h.createSession(sessionId)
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

export function userText(text: string): RequestMessage {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}
