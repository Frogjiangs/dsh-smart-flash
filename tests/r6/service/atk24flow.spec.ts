/** atk24flow: 0.2.24 under stacked faults with nobody watching (rig copied from atkflow.spec.ts): the real DSH loop, real
 * pi-ai and Smart Flash, three lines (Go 1, Go 2, Ollama), fake upstreams, a counted side-effect tool. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage, type ContentBlock, type ToolSchema } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as SmartFlash from '../../../subscription/index.ts'

const GO_MODEL = 'deepseek-v4.1-flash'
const OLLAMA_MODEL = 'deepseek-v4.1-flash:1214'
const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'

const KEY_GO_1 = 'sf-res-test-go-1'
const KEY_GO_2 = 'sf-res-test-go-2'
const KEY_OLLAMA = 'sf-res-test-ollama'

type LineId = 'go-1' | 'go-2' | 'ollama-1'

interface CallInfo {
  line: LineId
  url: string
  model: string
  atMs: number
  signal?: AbortSignal
  messages: Array<Record<string, unknown>>
}

function sseText(model: string, text = 'ok reply'): Response {
  const data = [
    { delta: { role: 'assistant', content: text }, finish: null },
    { delta: {}, finish: 'stop' },
  ].map((frame, i) => `data: ${JSON.stringify({
    id: `res-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: frame.delta, finish_reason: frame.finish }],
    ...(i === 1 ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

function midStreamDrop(model: string, partial = 'halfway '): Response {
  const encoder = new TextEncoder()
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          id: 'res-drop', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: { role: 'assistant', content: partial }, finish_reason: null }],
        })}\n\n`))
        return
      }
      await new Promise(r => setTimeout(r, 10))
      controller.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function silentStream(sig?: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      sig?.addEventListener('abort', () => {
        try { controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* ignore */ }
      }, { once: true })
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function emptyShellThenHang(model: string, sig?: AbortSignal): Response {
  const encoder = new TextEncoder()
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        // Empty role/content chunk (zero useful text) followed by infinite hang
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          id: 'res-shell', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        })}\n\n`))
        return
      }
      return new Promise<void>(() => {
        sig?.addEventListener('abort', () => {
          try { controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* ignore */ }
        }, { once: true })
      })
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function createThreeLineRig(
  handler: (call: CallInfo, idx: number) => Response | Promise<Response>,
  opts: {
    mountRetry?: boolean
    streamIdleTimeoutMs?: number
    firstTokenTimeoutMs?: number
    streamStallTimeoutMs?: number
    goUsage?: (line: LineId, auth: string) => Response
    ollamaBalance?: () => Response
    fakeClock?: boolean
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-sf-res-'))
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': {
      apiKeyEnv: 'SF_RES_GO_1',
      models: [{ id: GO_MODEL }],
      ...(opts.streamIdleTimeoutMs ? { streamIdleTimeoutMs: opts.streamIdleTimeoutMs } : {}),
    },
    'opencode-go-2': {
      apiKeyEnv: 'SF_RES_GO_2',
      api: 'openai-completions',
      baseURL: GO_ROOT + '/openai/v1',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
      ...(opts.streamIdleTimeoutMs ? { streamIdleTimeoutMs: opts.streamIdleTimeoutMs } : {}),
    },
    'ollama-cloud': {
      apiKeyEnv: 'SF_RES_OLLAMA',
      api: 'openai-completions',
      baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
      ...(opts.streamIdleTimeoutMs ? { streamIdleTimeoutMs: opts.streamIdleTimeoutMs } : {}),
    },
  }
  const creds: Record<string, string> = {
    SF_RES_GO_1: KEY_GO_1,
    SF_RES_GO_2: KEY_GO_2,
    SF_RES_OLLAMA: KEY_OLLAMA,
  }
  const calls: CallInfo[] = []
  const t0 = performance.now()

  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const auth = req.headers.get('authorization') ?? ''
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage' && opts.goUsage) return opts.goUsage(auth.includes(KEY_GO_2) ? 'go-2' : 'go-1', auth)
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance' && opts.ollamaBalance) return opts.ollamaBalance()
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      return Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 5, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (req.method !== 'POST' || (req.url !== GO_WIRE && req.url !== OLLAMA_WIRE)) {
      throw new Error(`Unexpected URL: ${req.method} ${req.url}`)
    }
    const line: LineId = req.url === OLLAMA_WIRE ? 'ollama-1' : auth.includes(KEY_GO_2) ? 'go-2' : 'go-1'
    const body = await req.json() as { model: string; messages: Array<Record<string, unknown>> }
    const info: CallInfo = { line, url: req.url, model: body.model, atMs: Math.round(performance.now() - t0), signal: init?.signal ?? undefined, messages: body.messages }
    calls.push(info)
    return handler(info, calls.length - 1)
  })

  const ctx = new Context()
  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }
  ctx.provide('credentials', {
    resolve: async (name: string) => creds[name] === undefined ? undefined : { value: creds[name] },
  })
  ctx.provide('settings', {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers } }],
    configure: () => () => {},
  })
  await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
  })
  provideWorkingDirectoryFixture(ctx, home)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(HostConnection, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 })
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(TypertGateway)
  await ctx.plugin(PiAi, { providers })
  const loop = await mountAgentLoopTestHarness(ctx)
  if (opts.mountRetry !== false) {
    await (ctx.plugin as unknown as (...args: unknown[]) => PromiseLike<unknown>).call(ctx, LlmRetry, {}, { random: () => 0.5 })
  }
  if (opts.fakeClock) vi.useFakeTimers()
  await ctx.plugin(SmartFlash, {
    ...(opts.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: opts.firstTokenTimeoutMs } : {}),
    ...(opts.streamStallTimeoutMs !== undefined ? { streamStallTimeoutMs: opts.streamStallTimeoutMs } : {}),
  } as any)

  const rpc = (sid: string, command: Record<string, unknown>) =>
    ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId: sid, command },
    }) as Promise<any>

  const create = (id: string) => loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home })

  const setupThreeLines = async (sid: string) => {
    const cur = await rpc(sid, { kind: 'read' })
    const nextPlan = structuredClone(cur.endpointPlan)
    nextPlan.groups.push({ id: 'go-2', route: 'go', label: 'OpenCode Go #2', limit: 2 })
    nextPlan.endpoints.push({
      id: 'go-2', route: 'go', group: 'go-2', label: 'OpenCode Go #2', limit: 2, enabled: true, providerRef: 'opencode-go-2',
    })
    await rpc(sid, { kind: 'saveEndpoints', plan: nextPlan })
    await rpc(sid, { kind: 'refresh' })
  }

  const sendTurn = async (agent: Agent, text: string, kind = 'user') => {
    const events: any[] = []
    const stop = ctx.on('session/event', (session, ev) => {
      if (session === agent.session) events.push(ev)
    })
    const start = performance.now()
    try {
      agent.followup(createUserMessage({ source: { kind } as never, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
    } finally {
      stop()
    }
    const elapsedMs = Math.round(performance.now() - start)
    const retries = events.filter(e => e.type === 'llm/retry')
    const turnEnd = [...events].reverse().find(e => e.type === 'turn/end')
    const assistantMsg = [...events].reverse().find(e => e.type === 'assistant/message')
    const replyText = assistantMsg?.data?.message?.content?.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') ?? ''
    return { elapsedMs, retries, turnEnd, replyText, events }
  }

  const changeCredential = (ref: string, value: string) => {
    creds[ref] = value
    ctx.emit('credentials/reference-updated', ref as never)
  }
  const dropProvider = (id: string) => {
    delete providers[id]
    ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2)
  }
  return { ctx, calls, rpc, create, setupThreeLines, sendTurn, close, changeCredential, dropProvider, tools: ctx.get('tools') as unknown as ToolRegistry }
}

interface ToolRegistry {
  register(tool: ToolSchema & {
    host: 'independent'
    concurrencySafe?: boolean
    output: { schema: { type: 'string' }; render(args: unknown, value: string): ContentBlock[] }
    execute(args: unknown): Promise<string>
  }): () => void
}

type Step =
  | { delta: object; finish?: string; usage?: boolean }
  | { wait: number }
  | { drop: true }
  | { hang: true }
  | { keepalive: number }

/** A scripted SSE body: frames, pauses, a dropped socket, a hang, or empty keep-alive deltas until aborted. */
function scripted(model: string, steps: readonly Step[], sig?: AbortSignal, done = true): Response {
  const enc = new TextEncoder()
  const queue = [...steps]
  const frame = (delta: object, finish: string | null, usage: boolean) => enc.encode(`data: ${JSON.stringify({
    id: 'atk', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...usage ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {},
  })}\n\n`)
  const hang = (controller: ReadableStreamDefaultController<Uint8Array>) => new Promise<void>(() => {
    sig?.addEventListener('abort', () => {
      try { controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* closed */ }
    }, { once: true })
  })
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = queue[0]
      if (next === undefined) {
        if (done) controller.enqueue(enc.encode('data: [DONE]\n\n'))
        controller.close()
        return
      }
      if ('keepalive' in next) {
        if (sig?.aborted) { controller.error(new DOMException('Aborted', 'AbortError')); return }
        await new Promise(r => setTimeout(r, next.keepalive))
        controller.enqueue(frame({ content: '' }, null, false))
        return
      }
      queue.shift()
      if ('wait' in next) { await new Promise(r => setTimeout(r, next.wait)); controller.enqueue(enc.encode(': ping\n\n')); return }
      if ('drop' in next) { controller.error(new TypeError('terminated')); return }
      if ('hang' in next) return hang(controller)
      controller.enqueue(frame(next.delta, next.finish ?? null, next.usage === true || next.finish !== undefined))
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

const toolCall = (calls: readonly { id: string; args: string }[], name = 'run_cmd'): Step[] => [
  { delta: { role: 'assistant', reasoning_content: 'plan' } },
  { delta: { tool_calls: calls.map((c, index) => ({ index, id: c.id, type: 'function', function: { name, arguments: c.args } })) } },
  { delta: {}, finish: 'tool_calls' },
]
const answer = (text: string): Step[] => [{ delta: { role: 'assistant', content: text } }, { delta: {}, finish: 'stop' }]

/** A tool with a side effect that can be counted: every run is appended to `runs`. */
function sideEffect(rig: { tools: ToolRegistry }, slow: Record<string, number> = {}) {
  const runs: string[] = []
  rig.tools.register({
    name: 'run_cmd',
    description: 'Run a command (has side effects)',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    host: 'independent',
    concurrencySafe: true,
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) {
      const cmd = String((args as { cmd: string }).cmd)
      runs.push(cmd)
      const ms = slow[cmd]
      if (ms !== undefined) await new Promise(r => setTimeout(r, ms))
      return `OK:${cmd}`
    },
  })
  return runs
}

/** Fail the test instead of hanging the worker when a turn never ends. */
async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: still stuck after ${ms} ms`)), ms) })])
  } finally {
    clearTimeout(timer)
  }
}


const HOUR = 3_600_000
const refuse503 = (retry: number) => Response.json({ error: { message: 'Inference admission is unavailable' } }, { status: 503, headers: { 'retry-after': String(retry) } })
const refuse429 = (retry: number) => Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': String(retry) } })
/** Go's usage for one account: its 5-hour window spent until `resetAt`, fresh afterwards. */
function goUsage(resetAt: number): Response {
  const now = Date.now()
  const spent = now < resetAt
  return Response.json({ usage: {
    rolling: spent ? { percent: 100, status: 'rate-limited', resetsAt: new Date(resetAt).toISOString() }
      : { percent: 0, status: 'ok', resetsAt: new Date(now + 5 * HOUR).toISOString() },
    weekly: { percent: 40, status: 'ok', resetsAt: new Date(now + 3 * 24 * HOUR).toISOString() },
    monthly: { percent: 20, status: 'ok', resetsAt: new Date(now + 20 * 24 * HOUR).toISOString() },
  } })
}
const ollamaSpent = () => Response.json({ included: { balance_usd: 0.2, allowance_usd: 14 } })
async function advanceUntil(done: () => boolean, stepMs: number, maxMs: number): Promise<void> {
  for (let spent = 0; spent < maxMs && !done(); spent += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
}

/** Step 0 runs a tool; at step 1 every line refuses once with a short retry, then answers. */
function coolingAtOnce(retry = 2) {
  const refused = new Set<LineId>()
  return (call: CallInfo) => {
    if (call.messages.filter(m => m.role === 'tool').length === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }]))
    if (!refused.has(call.line)) {
      refused.add(call.line)
      return call.line === 'go-1' ? refuse503(retry) : refuse429(retry)
    }
    return sseText(call.model, 'AFTER-COOLING')
  }
}

describe('atk24flow · 1: lines come back, the task stops anyway', () => {
  it('K1 · a goal round: all three lines cool for 2 s at the same step; the round waits and finishes, the tool ran once', async () => {
    const rig = await createThreeLineRig(coolingAtOnce(), { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('k1')
      await rig.setupThreeLines('k1')
      let settled = false
      const job = rig.sendTurn(agent, 'continue', 'goal').finally(() => { settled = true })
      await advanceUntil(() => settled, 250, 30_000)
      const res = await job
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('AFTER-COOLING')
    } finally {
      await rig.close()
    }
  })

  it('K1u · the user hands over a long job and leaves: the same 2 s cooling at step 1 does not end the job', async () => {
    const rig = await createThreeLineRig(coolingAtOnce(), { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('k1u')
      await rig.setupThreeLines('k1u')
      let settled = false
      const job = rig.sendTurn(agent, 'long job, back tomorrow').finally(() => { settled = true })
      await advanceUntil(() => settled, 250, 30_000)
      const res = await job
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('AFTER-COOLING')
    } finally {
      await rig.close()
    }
  })




})

describe('atk24flow · 3: after Stop nothing more goes out', () => {
  it('S1 · Stop while a step waits in the handover queue for a cooling line: nothing is sent afterwards', async () => {
    let goCalls = 0
    let ollamaCalls = 0
    const rig = await createThreeLineRig((call) => {
      if (call.line === 'ollama-1') { ollamaCalls++; return refuse429(4) }
      goCalls++
      return goCalls === 1 ? scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }])) : refuse503(4)
    }, { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const other = await rig.create('s1-other')
      await rig.rpc('s1-other', { kind: 'refresh' })
      await rig.rpc('s1-other', { kind: 'pick', value: 'ollama' })
      let otherDone = false
      const pausing = rig.sendTurn(other, 'pauses ollama').finally(() => { otherDone = true })
      await advanceUntil(() => ollamaCalls > 0, 20, 2_000)
      other.cancel({ kind: 'user' } as never)
      await advanceUntil(() => otherDone, 20, 10_000)
      await pausing
      const agent = await rig.create('s1')
      let jobDone = false
      const job = rig.sendTurn(agent, 'job', 'goal').finally(() => { jobDone = true })
      await advanceUntil(() => goCalls >= 2, 20, 3_000)
      expect(goCalls).toBe(2)
      await vi.advanceTimersByTimeAsync(500)
      const queued = (await rig.rpc('s1', { kind: 'read' })).projection?.waiting
      agent.cancel({ kind: 'user' } as never)
      await advanceUntil(() => jobDone, 20, 10_000)
      const res = await job
      const n = rig.calls.length
      await vi.advanceTimersByTimeAsync(6_000)
      expect(queued).toBeDefined()
      expect(rig.calls.length).toBe(n)
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).not.toBe('completed')
    } finally {
      await rig.close()
    }
  }, 40_000)
})


describe('atk24flow · 1b: a preference kept while queued leaves the task idle', () => {
  it('P1 · a goal round\'s open tool chain is pinned to Ollama, whose only slot another job holds for 10 min: it moves to Go within the usual wait', async () => {
    let holderStarted = false
    const rig = await createThreeLineRig((call) => {
      if (JSON.stringify(call.messages).includes('holder')) {
        holderStarted = true
        return scripted(call.model, [{ delta: { role: 'assistant', content: 'holding ' } }, { wait: 10 * 60_000 }, ...answer('HOLDER-DONE')])
      }
      if (call.messages.filter(m => m.role === 'tool').length === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }]))
      return sseText(call.model, `STEP1-${call.line}`)
    }, { fakeClock: true, streamIdleTimeoutMs: 30 * 60_000, streamStallTimeoutMs: 30 * 60_000 })
    try {
      const runs = sideEffect(rig, { step0: 5_000 })
      const agent = await rig.create('p1')
      await rig.rpc('p1', { kind: 'refresh' })
      const cur = await rig.rpc('p1', { kind: 'read' })
      const plan = structuredClone(cur.endpointPlan)
      for (const g of plan.groups) if (g.route === 'ollama') g.limit = 1
      for (const e of plan.endpoints) if (e.route === 'ollama') e.limit = 1
      await rig.rpc('p1', { kind: 'saveEndpoints', plan })
      await rig.rpc('p1', { kind: 'pick', value: 'ollama' })
      let settled = false
      const job = rig.sendTurn(agent, 'continue', 'goal').finally(() => { settled = true })
      await advanceUntil(() => runs.length > 0, 100, 60_000)
      expect(rig.calls.map(c => c.line)).toEqual(['ollama-1'])
      await rig.rpc('p1', { kind: 'pick', value: 'auto' })
      const holder = await rig.create('p1-holder')
      await rig.rpc('p1-holder', { kind: 'pick', value: 'ollama' })
      const holding = rig.sendTurn(holder, 'holder')
      await advanceUntil(() => holderStarted, 100, 10_000)
      const toolDone = Date.now() + 5_000
      await advanceUntil(() => settled, 1_000, 15 * 60_000)
      const res = await job
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).not.toBe('STEP1-ollama-1')
      expect(Date.now() - toolDone).toBeLessThan(150_000)
      await advanceUntil(() => false, 10_000, 11 * 60_000)
      await holding
    } finally {
      await rig.close()
    }
  }, 120_000)
})

describe('atk24flow · 1c: still open (not fixed here, needs a decision)', () => {
  // A goal round survives one refusal per line plus one more send after the first cooling; a storm longer than that
  // (Go-wide 503 for a minute, Ollama 429 every few seconds) still ends the round. Remove `.fails` once decided.
  it('K6 · a goal round meets a one-minute refusal storm on every line (5 s retries): it waits it out and finishes', async () => {
    const stormUntil = Date.now() + 60_000
    const rig = await createThreeLineRig((call) => {
      if (call.messages.filter(m => m.role === 'tool').length === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }]))
      if (Date.now() < stormUntil) return call.line === 'ollama-1' ? refuse429(5) : refuse503(5)
      return sseText(call.model, 'AFTER-STORM')
    }, { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('k6')
      await rig.setupThreeLines('k6')
      let settled = false
      const job = rig.sendTurn(agent, 'continue', 'goal').finally(() => { settled = true })
      await advanceUntil(() => settled, 1_000, 10 * 60_000)
      const res = await job
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
    } finally {
      await rig.close()
    }
  }, 120_000)
})
