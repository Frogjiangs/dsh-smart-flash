/** F02 offline host: the real Cordis context, LlmRuntime, pi-ai adapter and Flash live adapter, with a
 * scripted router and an in-memory `fetch`. Nothing here opens a socket, reads a credential, a user
 * setting, a profile or a session path: every request is answered from memory, and anything other than
 * the two approved chat endpoints throws. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, {
  createUserMessage,
  type ContentBlock, type GenerateOptions, type RequestMessage, type StreamChunk, type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { vi } from 'vitest'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveAcquireHandover, type LiveLease, type LiveRoute, type LiveRouting } from '../../../subscription/contracts.ts'

export const GO = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' } as const
export const OLLAMA = { provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' } as const
export const DEEPSEEK = { provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' } as const
export const TARGET: Readonly<Record<LiveRoute, typeof GO | typeof OLLAMA | typeof DEEPSEEK>> = { go: GO, ollama: OLLAMA, 'deepseek-api': DEEPSEEK }
export const WIRE: Readonly<Record<LiveRoute, string>> = {
  go: GO.baseURL + '/chat/completions',
  ollama: OLLAMA.baseURL + '/chat/completions',
  'deepseek-api': DEEPSEEK.baseURL + '/chat/completions',
}
const CREDENTIALS = ['F02_FIXTURE_GO', 'F02_FIXTURE_OLLAMA', 'F02_FIXTURE_DEEPSEEK']

const PROVIDERS = {
  [GO.provider]: { apiKeyEnv: CREDENTIALS[0], models: [{ id: GO.model }] },
  [OLLAMA.provider]: {
    apiKeyEnv: CREDENTIALS[1], api: 'openai-completions', baseURL: OLLAMA.baseURL,
    models: [{ id: OLLAMA.model, contextWindow: 128_000, maxTokens: 65_536 }],
  },
  [DEEPSEEK.provider]: {
    apiKeyEnv: CREDENTIALS[2], api: 'openai-completions', baseURL: DEEPSEEK.baseURL,
    models: [{ id: DEEPSEEK.model, contextWindow: 128_000, maxTokens: 65_536 }],
  },
}

// ---------------------------------------------------------------- wire

export type WireMessage = Record<string, unknown> & { role: string }
export interface WireCall {
  readonly route: LiveRoute
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: { model: string; messages: WireMessage[]; tools?: unknown[]; [key: string]: unknown }
}
export type WireReply = (call: WireCall, index: number) => Response | Promise<Response>

type Frame = { delta: object; finish?: string }
/** One OpenAI-compatible SSE body; `usage` rides on the last frame when given. */
export function sse(model: string, frames: readonly Frame[], usage: { prompt: number; completion: number; cached?: number } | null = { prompt: 12, completion: 3 }): Response {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `f02-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 && usage !== null
      ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion,
        ...(usage.cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cached } }) } }
      : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}
export const text = (model: string, value = 'fixture answer') => sse(model, [{ delta: { role: 'assistant', content: value } }, { delta: {}, finish: 'stop' }])
export const toolCall = (model: string, callId: string, name: string, args: object, reasoning?: string) => sse(model, [
  ...(reasoning === undefined ? [] : [{ delta: { role: 'assistant', reasoning_content: reasoning } }]),
  { delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
  { delta: {}, finish: 'tool_calls' },
])
export const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message: `fixture ${code}` } }), { status: code, headers: { 'content-type': 'application/json', ...headers } })

/**
 * A 200 SSE stream that delivers `frames` (with `usage` on the last one, when given) and only then
 * breaks, before any terminal frame: the reader sees every frame before the error.
 */
export function broken(model: string, frames: readonly Frame[], usage?: { prompt: number; completion: number }): Response {
  const encoder = new TextEncoder()
  const pending = frames.map(({ delta }, i) => encoder.encode(`data: ${JSON.stringify({
    id: 'f02-broken', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: null }],
    ...(i === frames.length - 1 && usage !== undefined
      ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } }
      : {}),
  })}\n\n`))
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = pending.shift()
      if (next !== undefined) {
        controller.enqueue(next)
        return
      }
      // Let the consumer process every delivered frame before the connection drops.
      await new Promise(resolve => setTimeout(resolve, 5))
      controller.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** A 200 SSE stream that delivers `frames` and then stays open until the reader cancels it. */
export function held(model: string, frames: readonly Frame[]): Response {
  const encoder = new TextEncoder()
  const pending = frames.map(({ delta }) => encoder.encode(`data: ${JSON.stringify({
    id: 'f02-held', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`))
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = pending.shift()
      if (next !== undefined) controller.enqueue(next)
      return next !== undefined ? undefined : new Promise<void>(() => {})
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** Connection refused before any byte left: what undici reports for a closed port. */
export function refusedConnection(): never {
  throw Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
  })
}

function routeOf(url: string): LiveRoute | undefined {
  return url === WIRE.go ? 'go' : url === WIRE.ollama ? 'ollama' : url === WIRE['deepseek-api'] ? 'deepseek-api' : undefined
}

/** Replace the global fetch for this test; only the two approved chat URLs answer, from memory. */
function offlineFetch(reply: WireReply) {
  const calls: WireCall[] = []
  const refused: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const route = routeOf(request.url)
    if (request.method !== 'POST' || route === undefined) {
      refused.push(`${request.method} ${request.url}`)
      throw new Error(`F02 offline fetch refused ${request.method} ${request.url}`)
    }
    const call: WireCall = {
      route, url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.json() as WireCall['body'],
    }
    calls.push(call)
    return reply(call, calls.length - 1)
  })
  return { calls, refused }
}

// ---------------------------------------------------------------- router

export type LeaseResult = Parameters<LiveLease['finish']>[0]
export interface AcquireCall { readonly sessionId: string; readonly required?: string; readonly purpose?: string; readonly argc: number; readonly options?: LiveAcquireHandover }
export interface Grant {
  readonly route: LiveRoute
  readonly endpointId?: string
  /** Overrides for misbehaving-router cases. */
  readonly provider?: string
  readonly model?: string
  readonly baseURL?: string
  readonly admit?: () => boolean
  readonly billing?: LiveLease['billing']
  readonly paidApproved?: boolean
}
export type Plan = (call: AcquireCall, index: number) => Grant | Error

/** Scripted LiveRouting: records every acquire and every lease's single finish. */
export class FakeRouter implements LiveRouting {
  readonly calls: AcquireCall[] = []
  readonly stepKeys: (string | undefined)[] = []
  readonly finished: { endpointId: string; route: LiveRoute; result: LeaseResult }[] = []
  readonly admits: string[] = []
  plan: Plan

  constructor(plan?: Plan) {
    this.plan = plan ?? FakeRouter.honoring('go')
  }

  /** Give the required provider's route when one is named, else `fallback`. */
  static honoring(fallback: LiveRoute): Plan {
    return call => ({ route: call.required === OLLAMA.provider ? 'ollama' : call.required === GO.provider ? 'go' : fallback })
  }

  acquire(sessionId: string, _signal: AbortSignal, required?: string, purpose?: string, options?: LiveAcquireHandover): Promise<LiveLease> {
    // Keep per-message identity separate from routing intent, just like the deadline and estimate.
    const { until: _until, estimatedInputTokens, stepKey, ...rest } = options ?? {}
    this.stepKeys.push(stepKey)
    if (!Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens! < 0) throw Error('Invalid input token estimate')
    options = Object.keys(rest).length ? rest : undefined
    const argc = options !== undefined ? 5 : purpose !== undefined ? 4 : 3
    const call: AcquireCall = {
      sessionId, argc, ...required === undefined ? {} : { required }, ...purpose === undefined ? {} : { purpose },
      ...options === undefined ? {} : { options },
    }
    const grant = this.plan(call, this.calls.length)
    // A provider the step has ruled out is never offered again, as by the real router: a plan with one line has no other.
    if (!(grant instanceof Error) && options?.excludeEndpoints?.includes(grant.route)) return Promise.reject(Error('no other line'))
    this.calls.push(call)
    if (grant instanceof Error) return Promise.reject(grant)
    const target = TARGET[grant.route]
    const endpointId = grant.endpointId ?? `${grant.route}-${this.calls.length}`
    const lease: LiveLease = {
      endpointId,
      route: grant.route,
      provider: grant.provider ?? target.provider,
      model: grant.model ?? target.model,
      baseURL: grant.baseURL ?? target.baseURL,
      ...grant.billing === undefined ? {} : { billing: grant.billing },
      ...grant.paidApproved === undefined ? {} : { paidApproved: grant.paidApproved },
      admit: () => {
        this.admits.push(endpointId)
        return grant.admit?.() ?? true
      },
      finish: (result) => {
        this.finished.push({ endpointId, route: grant.route, result })
      },
    }
    return Promise.resolve(lease)
  }
}

// ---------------------------------------------------------------- hosts

export interface Observed {
  /** Logical requests as the Flash listener received them. */
  readonly logical: GenerateOptions[]
  /** Physical requests minted by the adapter, as the `llm/stream` waterfall saw them. */
  readonly physical: GenerateOptions[]
  /** pi-ai header contexts the gate saw (provider, model, baseURL, sessionId, purpose). */
  readonly headerContexts: Record<string, unknown>[]
}

async function base(ctx: Context, home: string) {
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (!CREDENTIALS.includes(name)) throw Error('F02 fixture: unexpected credential reference')
      return { value: 'f02-offline-placeholder-not-a-key' }
    },
  })
}

function observe(ctx: Context): Observed {
  const observed: Observed = { logical: [], physical: [], headerContexts: [] }
  ctx.on('llm/stream', (options, next) => {
    if (options.provider === LIVE_PROVIDER) observed.logical.push(options)
    else observed.physical.push(options)
    return next()
  })
  // Inner to the gate (which is prepended): it sees a Flash send only after the gate's endpoint and
  // session checks, and before admit(); native sends pass straight through to it.
  ctx.on('llm-pi-ai/request-headers', (request, _headers, next) => {
    observed.headerContexts.push({ ...request })
    return next()
  })
  return observed
}

async function install(ctx: Context, router: LiveRouting) {
  await ctx.plugin({ name: 'f02-live-adapter', inject: ['llm'], apply: (scoped: Context) => installLiveAdapter(scoped, router) })
}

/** Dispose the host; then fail the test if anything other than the two approved chat URLs was fetched. */
async function closer(ctx: Context, home: string, refused: readonly string[]) {
  try { await ctx.fiber.dispose() } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
  if (refused.length > 0) throw new Error('F02 fixture: unexpected fetches ' + refused.join(', '))
}

/** Adapter-level host: LlmRuntime + pi-ai + the live adapter, driven by direct logical streams. */
export async function adapterHost(reply: WireReply, router = new FakeRouter()) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-f02-'))
  const ctx = new Context()
  const wire = offlineFetch(reply)
  const close = () => closer(ctx, home, wire.refused)
  try {
    await base(ctx, home)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: PROVIDERS })
    const observed = observe(ctx)
    await install(ctx, router)
    /** Run one logical request to its end, as the agent loop would consume it. */
    const run = async (options: Partial<GenerateOptions> & { messages: RequestMessage[] }): Promise<StreamChunk[]> => {
      const chunks: StreamChunk[] = []
      const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('f02-session'), ...options } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    return { ctx, router, wire, observed, run, close }
  } catch (error) {
    await close()
    throw error
  }
}

interface ToolRegistry {
  register(tool: ToolSchema & {
    host: 'independent'
    output: { schema: { type: 'string' }; render(args: unknown, value: string): ContentBlock[] }
    execute(args: unknown): Promise<string>
  }): () => void
}

/** Agent-loop host: the production AgentLoop over the same adapter, with optional runtime context. */
export async function agentHost(reply: WireReply, router = new FakeRouter(), options: { runtimeContext?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-f02-'))
  const ctx = new Context()
  const wire = offlineFetch(reply)
  const close = () => closer(ctx, home, wire.refused)
  try {
    await base(ctx, home)
    await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: options.runtimeContext ?? false, persona: '' },
    })
    provideWorkingDirectoryFixture(ctx, home)
    await ctx.plugin(PiAi, { providers: PROVIDERS })
    const observed = observe(ctx)
    await install(ctx, router)
    const loop = await mountAgentLoopTestHarness(ctx)
    const tool = (name: string, execute: (args: unknown) => Promise<string>) => (ctx.get('tools') as ToolRegistry).register({
      name, description: `F02 fixture tool ${name}`,
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      host: 'independent',
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute,
    })
    /** A fresh session on the logical model, or on a native route to switch from. */
    const create = (id: string, selection: { provider: string; model: string } = { provider: LIVE_PROVIDER, model: LIVE_MODEL }) =>
      loop.create(SessionId(id), selection, { cwd: home })
    return { ctx, router, wire, observed, tool, create, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function prompt(agent: Agent, value: string) {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] }))
  await agent.whenIdle()
}

/** Role/content transcript without identities, for order and content comparisons. */
export const transcript = (messages: readonly { role: string; content: unknown }[]) => messages.map(({ role, content }) => ({ role, content }))
