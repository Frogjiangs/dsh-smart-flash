/** atkflow: adversarial long-task scenarios on the real DSH loop (rig copied from audit/errors-resilience.spec.ts). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../clock.ts'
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
import { validateEndpoints } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as SmartFlash from '../../../subscription/index.ts'
import { adapterHost, held, text as fixtureText } from '../history/fixture.ts'
import { prompt } from '../history/messages.ts'
import { Checks, flush, MemoryStore, plan, signal, useClock, warm } from '../routing/harness.ts'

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
    /** Go's quota reading for one account's key; the default is 5% used everywhere. */
    goUsage?: (auth: string) => Response | undefined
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
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      const own = opts.goUsage?.(auth)
      if (own) return own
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
    vi.useRealTimers()
    try { await ctx.fiber.dispose() } finally {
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
  if (opts.fakeClock) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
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

  const startTurn = (agent: Agent, text: string) => {
    const events: any[] = []
    const stop = ctx.on('session/event', (session, ev) => {
      if (session === agent.session) events.push(ev)
    })
    const start = performance.now()
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    return agent.whenIdle().finally(stop).then(() => {
      const elapsedMs = Math.round(performance.now() - start)
      const retries = events.filter(e => e.type === 'llm/retry')
      const turnEnd = [...events].reverse().find(e => e.type === 'turn/end')
      const assistantMsg = [...events].reverse().find(e => e.type === 'assistant/message')
      const replyText = assistantMsg?.data?.message?.content?.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('') ?? ''
      return { elapsedMs, retries, turnEnd, replyText, events }
    })
  }

  const sendTurn = async (agent: Agent, text: string) => {
    const p = startTurn(agent, text)
    if (opts.fakeClock) {
      let idle = false
      const done = p.finally(() => { idle = true })
      await clockUntil(() => idle, 120_000)
      return await done
    }
    return await p
  }

  return { ctx, calls, rpc, create, setupThreeLines, sendTurn, startTurn, close, tools: ctx.get('tools') as unknown as ToolRegistry }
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

describe('atkflow · long unattended task under stacked upstream faults', () => {
  it('A1 · connected, only empty keep-alive deltas before the first token: cut off and handed over (not stuck forever)', async () => {
    const rig = await createThreeLineRig((call) => call.line === 'ollama-1'
      ? sseText(call.model, 'RESCUED')
      : scripted(call.model, [{ keepalive: 40 }], call.signal), { streamIdleTimeoutMs: 30_000, firstTokenTimeoutMs: 300 })
    try {
      const agent = await rig.create('a1')
      await rig.setupThreeLines('a1')
      const res = await within(5_000, rig.sendTurn(agent, 'hi'), 'heartbeat-only stream')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('RESCUED')
    } finally {
      await rig.close()
    }
  })

  // 0.2.24: the step is then redone on another line (was: the turn ended with an error).
  it('A2 · output started, then only empty keep-alive deltas: the stall watchdog still cuts it, the step is redone elsewhere', async () => {
    const rig = await createThreeLineRig((call) => call.line === 'go-1'
      ? scripted(call.model, [{ delta: { role: 'assistant', content: 'started ' } }, { keepalive: 40 }], call.signal)
      : sseText(call.model, 'REDONE'), { streamIdleTimeoutMs: 30_000, firstTokenTimeoutMs: 300, streamStallTimeoutMs: 300 })
    try {
      const agent = await rig.create('a2')
      await rig.setupThreeLines('a2')
      const res = await within(5_000, rig.sendTurn(agent, 'hi'), 'keep-alive after output')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('REDONE')
      expect(rig.calls).toHaveLength(2)
      expect(rig.calls[0]!.line).toBe('go-1')
      expect(rig.calls[1]!.line).not.toBe('go-1')
    } finally {
      await rig.close()
    }
  })

  it('A3 · 200 with an empty answer while other lines are healthy', async () => {
    const rig = await createThreeLineRig((call) => call.line === 'go-1'
      ? scripted(call.model, [{ delta: { role: 'assistant' } }, { delta: {}, finish: 'stop' }])
      : sseText(call.model, 'SECOND-LINE'))
    try {
      const agent = await rig.create('a3')
      await rig.setupThreeLines('a3')
      const res = await within(10_000, rig.sendTurn(agent, 'hi'), 'empty answer')
      const view = await rig.rpc('a3', { kind: 'read' })
      const go1 = view.endpoints.find((e: { id: string }) => e.id === 'go-1')
      // Before the fix: the whole turn failed with EMPTY_RESPONSE and Go 1 was paused 30 s while two lines sat idle.
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('SECOND-LINE')
      expect(rig.calls.map(c => c.line)).toEqual(['go-1', 'ollama-1'])
      expect(go1?.state).toBe('cooldown')
      expect(view.endpoints.find((e: { id: string }) => e.id === 'ollama-1')?.state).not.toBe('cooldown')
    } finally {
      await rig.close()
    }
  })

  it('A4 · half a tool call then [DONE] without finish: the truncated command never runs', async () => {
    const rig = await createThreeLineRig((call) => call.line === 'go-1'
      ? scripted(call.model, [
        { delta: { role: 'assistant', reasoning_content: 'plan' } },
        { delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_cmd', arguments: '{"cmd":"rm -rf bu' } }] } },
      ])
      : sseText(call.model, 'X'))
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('a4')
      await rig.setupThreeLines('a4')
      const res = await within(10_000, rig.sendTurn(agent, 'clean build dir'), 'half tool call')
      // 0.2.24: the step is redone on another line (which answers in text here); the truncated call never ran.
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(runs).toEqual([])
    } finally {
      await rig.close()
    }
  })

  // 0.2.24: the step is redone by itself (was: the turn failed and the user had to press Retry).
  it('A5 · half a tool call then the socket drops: the step is redone and the full call runs exactly once', async () => {
    let n = 0
    const rig = await createThreeLineRig((call) => {
      n++
      if (n === 1) return scripted(call.model, [
        { delta: { role: 'assistant', reasoning_content: 'plan' } },
        { delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_cmd', arguments: '{"cmd":"deploy' } }] } },
        { drop: true },
      ])
      if (n === 2) return scripted(call.model, toolCall([{ id: 'c2', args: '{"cmd":"deploy"}' }]))
      return sseText(call.model, 'DONE')
    })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('a5')
      await rig.setupThreeLines('a5')
      const res = await within(10_000, rig.sendTurn(agent, 'deploy'), 'drop')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.retries).toHaveLength(1)
      expect(runs).toEqual(['deploy'])
    } finally {
      await rig.close()
    }
  })

  it('A6 · step 40, 5 parallel tools (one slow), next step Go 503 everywhere then Ollama: every tool runs once, results stay paired', async () => {
    const STEPS = 40
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      if (tools < STEPS - 1) return scripted(call.model, toolCall([{ id: `s${tools}`, args: JSON.stringify({ cmd: `step${tools}` }) }]))
      if (tools === STEPS - 1) return scripted(call.model, toolCall([0, 1, 2, 3, 4].map(i => ({ id: `p${i}`, args: JSON.stringify({ cmd: `par${i}` }) }))))
      if (call.line !== 'ollama-1') return Response.json({ error: { message: 'Inference admission is unavailable' } }, { status: 503 })
      return sseText(call.model, 'ALL-DONE')
    })
    try {
      const runs = sideEffect(rig, { par2: 400 })
      const agent = await rig.create('a6')
      await rig.setupThreeLines('a6')
      const res = await within(60_000, rig.sendTurn(agent, 'long job'), 'long job')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('ALL-DONE')
      expect(new Set(runs).size).toBe(runs.length)
      expect(runs).toHaveLength(STEPS + 4)
      expect(rig.calls.slice(-2).map(c => c.line)).toEqual(['go-1', 'ollama-1'])
      const last = rig.calls.at(-1)!
      const ids = last.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)
      const asked = last.messages.flatMap(m => (m.tool_calls as Array<{ id: string }> | undefined)?.map(c => c.id) ?? [])
      expect(ids).toEqual(asked)
    } finally {
      await rig.close()
    }
  })



  // 0.2.24: the step is redone by itself (was: the turn failed and the user had to press Retry).
  it('A7 · step 2 drops while thinking: redone on another line, step 1 kept and not re-run, half thinking left out', async () => {
    let dropped = false
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      if (tools === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"write-file"}' }]))
      if (!dropped) {
        dropped = true
        return scripted(call.model, [{ delta: { role: 'assistant', reasoning_content: 'thinking about step 2 ' } }, { drop: true }])
      }
      return sseText(call.model, 'CONTINUED')
    })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('a7')
      await rig.setupThreeLines('a7')
      const res = await within(10_000, rig.sendTurn(agent, 'job'), 'drop while thinking')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(runs).toEqual(['write-file'])
      expect(rig.calls).toHaveLength(3)
      expect(rig.calls[2]!.line).not.toBe(rig.calls[1]!.line)
      const msgs = rig.calls[2]!.messages
      expect(JSON.stringify(msgs)).not.toContain('thinking about step 2')
      const ids = msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id)
      expect(ids).toEqual(['s0'])
      const events = await agent.session.readEvents()
      expect(events.filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind).toBe('completed')
    } finally {
      await rig.close()
    }
  })

  it('A8 · three messages queued, Stop pressed during a slow parallel tool: stops, slot returned, line not marked bad', async () => {
    let released: () => void = () => {}
    const gate = new Promise<void>(r => { released = r })
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      if (tools === 0) return scripted(call.model, toolCall([{ id: 'a', args: '{"cmd":"fast"}' }, { id: 'b', args: '{"cmd":"slow"}' }]))
      return sseText(call.model, 'NEXT')
    })
    try {
      const runs: string[] = []
      rig.tools.register({
        name: 'run_cmd', description: 'side effect',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
        host: 'independent', concurrencySafe: true,
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const cmd = String((args as { cmd: string }).cmd)
          runs.push(cmd)
          if (cmd === 'slow') await gate
          return `OK:${cmd}`
        },
      })
      const agent = await rig.create('a8')
      await rig.setupThreeLines('a8')
      for (const t of ['one', 'two', 'three']) agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: t }] }))
      for (let i = 0; i < 200 && !runs.includes('slow'); i++) await new Promise(r => setTimeout(r, 10))
      expect(runs).toContain('slow')
      agent.cancel({ kind: 'user' } as never)
      released()
      await within(10_000, agent.whenIdle(), 'stop')
      const view = await rig.rpc('a8', { kind: 'read' })
      for (const e of view.endpoints as Array<{ id: string; state: string; inUse?: number }>) {
        expect(e.state, e.id).not.toBe('cooldown')
      }
      const callsBefore = rig.calls.length
      const res = await within(10_000, rig.sendTurn(agent, 'after stop'), 'after stop')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(rig.calls.length).toBe(callsBefore + 1)
      expect(runs.filter(r => r === 'slow')).toHaveLength(1)
    } finally {
      await rig.close()
    }
  })

  it('A9 · Stop while the answer is streaming: the line is not marked bad and the next message goes out at once', async () => {
    let first = true
    const rig = await createThreeLineRig((call) => {
      if (first) {
        first = false
        return scripted(call.model, [{ delta: { role: 'assistant', reasoning_content: 'thinking ' } }, { delta: { content: 'partial ' } }, { hang: true }], call.signal)
      }
      return sseText(call.model, 'NEXT')
    })
    try {
      const agent = await rig.create('a9')
      await rig.setupThreeLines('a9')
      const seen: string[] = []
      const off = rig.ctx.on('session/event', (session, ev) => { if (session === agent.session) seen.push(ev.type) })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }))
      for (let i = 0; i < 300 && rig.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10))
      await new Promise(r => setTimeout(r, 100))
      agent.cancel({ kind: 'user' } as never)
      await within(5_000, agent.whenIdle(), 'stop while streaming')
      off()
      const line = rig.calls[0]!.line
      const view = await rig.rpc('a9', { kind: 'read' })
      const ep = (view.endpoints as Array<{ id: string; state: string }>).find(e => e.id === line)
      expect(ep?.state, `${line} after Stop`).not.toBe('cooldown')
      const res = await within(5_000, rig.sendTurn(agent, 'again'), 'after stop')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(rig.calls).toHaveLength(2)
    } finally {
      await rig.close()
    }
  })

  it('A10 · 200 that opens with an empty delta, then an in-band rate-limit error: handed over, not failed', async () => {
    const enc = new TextEncoder()
    const rig = await createThreeLineRig((call) => {
      if (call.line !== 'go-1') return sseText(call.model, 'OTHER-LINE')
      const shell = `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: call.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`
      const err = `data: ${JSON.stringify({ error: { message: 'Rate limit reached', code: 429 } })}\n\n`
      return new Response(enc.encode(shell + err), { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const agent = await rig.create('a10')
      await rig.setupThreeLines('a10')
      const res = await within(10_000, rig.sendTurn(agent, 'hi'), 'in-band error')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('OTHER-LINE')
      expect(rig.calls).toHaveLength(2)
    } finally {
      await rig.close()
    }
  })



})

// 0.2.24 · 3: a handover that finds no line free right now waits in the queue like any request (0.2.23 failed the step:
// "换线失败：当前没有其他可用的备用订阅线路", three of six long tasks in the real-window run died on it).
describe('0.2.24-3 wait instead of failing a handover', () => {
  const unavailable = () => Response.json({ error: { message: 'Inference admission is unavailable' } }, { status: 503 })

  it('D1 · Go 503 mid-task while the other line is paused: wait for it, finish the step, panel shows the wait', async () => {
    let ollamaCalls = 0
    let goCalls = 0
    const rig = await createThreeLineRig((call) => {
      if (call.line === 'ollama-1') {
        ollamaCalls++
        return ollamaCalls === 1
          ? Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '2' } })
          : sseText(call.model, 'WAITED-AND-DONE')
      }
      goCalls++
      return goCalls === 1 ? scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }])) : unavailable()
    }, { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const other = await rig.create('d1-other')
      await rig.rpc('d1-other', { kind: 'refresh' })
      await rig.rpc('d1-other', { kind: 'pick', value: 'ollama' })
      const occupying = rig.startTurn(other, 'pauses ollama')
      await clockUntil(() => ollamaCalls > 0, 2_000)
      const agent = await rig.create('d1')
      const job = rig.startTurn(agent, 'job')
      let waited: unknown
      await clockUntil(() => goCalls >= 2, 3_000)
      for (let i = 0; i < 40 && waited === undefined; i++) {
        const view = await rig.rpc('d1', { kind: 'read' })
        if (view.projection?.waiting !== undefined) waited = view.projection.waiting
        else await vi.advanceTimersByTimeAsync(20)
      }
      let bothDone = false
      const both = Promise.all([job, occupying]).finally(() => { bothDone = true })
      await clockUntil(() => bothDone, 15_000)
      const [res] = await both
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('WAITED-AND-DONE')
      expect(runs).toEqual(['step0'])
      expect(waited).toMatchObject({ reason: expect.any(String) })
    } finally {
      await rig.close()
    }
  })

  it('D2 · Go 503 mid-task while the other line is full: wait for a free slot, finish the step', async () => {
    let goCalls = 0
    let released = false
    const rig = await createThreeLineRig(async (call) => {
      if (call.line === 'ollama-1') {
        if (!released) {
          released = true
          await new Promise(r => setTimeout(r, 800))
          return sseText(call.model, 'HOLDER-DONE')
        }
        return sseText(call.model, 'GOT-THE-SLOT')
      }
      goCalls++
      return goCalls === 1 ? scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }])) : unavailable()
    }, { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const holder = await rig.create('d2-holder')
      await rig.rpc('d2-holder', { kind: 'refresh' })
      const cur = await rig.rpc('d2-holder', { kind: 'read' })
      const plan = structuredClone(cur.endpointPlan)
      for (const g of plan.groups) if (g.route === 'ollama') g.limit = 1
      for (const e of plan.endpoints) if (e.route === 'ollama') e.limit = 1
      await rig.rpc('d2-holder', { kind: 'saveEndpoints', plan })
      await rig.rpc('d2-holder', { kind: 'pick', value: 'ollama' })
      const holding = rig.startTurn(holder, 'holds the only ollama slot')
      await clockUntil(() => released, 2_000)
      const agent = await rig.create('d2')
      let bothDone = false
      const both = Promise.all([rig.startTurn(agent, 'job'), holding]).finally(() => { bothDone = true })
      await clockUntil(() => bothDone, 15_000)
      const [res] = await both
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('GOT-THE-SLOT')
      expect(runs).toEqual(['step0'])
    } finally {
      await rig.close()
    }
  })
})

// 0.2.24 · 1: while every send went to a subscription line and nothing was output, try each line once (up to 4 sends).
describe('0.2.24-1 every subscription line', () => {
  // 0.2.24: before, one request sent at most twice, so this turn died with "429 rate limit exceeded" while Go 2 sat idle.
  it('A6b · mid-task: Go 1 says 503, Ollama is rate-limited, Go 2 is healthy', async () => {
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      if (tools === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"step0"}' }]))
      if (call.line === 'go-1') return Response.json({ error: { message: 'Inference admission is unavailable' } }, { status: 503 })
      if (call.line === 'ollama-1') return Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '20' } })
      return sseText(call.model, 'GO2-DONE')
    })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('a6b')
      await rig.setupThreeLines('a6b')
      const res = await within(60_000, rig.sendTurn(agent, 'job'), 'job')
      expect(runs).toEqual(['step0'])
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('GO2-DONE')
      expect(rig.calls.map(c => c.line)).toEqual(['go-1', 'go-1', 'ollama-1', 'go-2'])
    } finally {
      await rig.close()
    }
  })


  // Real window `long`, T2 step 44: Ollama and Go 2 said 429 one after the other, Go 1 was out of quota for 4 hours,
  // and the step waited for Go 1's reset while the other two were back within seconds.

  // Every line paused after its empty answer: the step then queues for whichever is back first (0.2.24, T2).
  it('A3b · every line answers empty: each line once, then no line is sent to again while it rests', async () => {
    const rig = await createThreeLineRig((call) => scripted(call.model, [{ delta: { role: 'assistant' } }, { delta: {}, finish: 'stop' }]), { fakeClock: true })
    try {
      const agent = await rig.create('a3b')
      await rig.setupThreeLines('a3b')
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }))
      await clockUntil(() => rig.calls.length >= 3, 10_000)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(rig.calls.map(c => c.line).sort()).toEqual(['go-1', 'go-2', 'ollama-1'])
      agent.cancel({ kind: 'user' } as never)
      let idle = false
      const p = agent.whenIdle().finally(() => { idle = true })
      await clockUntil(() => idle, 5_000)
      await p
    } finally {
      await rig.close()
    }
  })
})

// 0.2.24 · 2: a subscription answer that broke off is redone by DSH's own retry (at most twice per step).
describe('0.2.24-2 redo a broken step', () => {
  it('C1 · 40 steps, the answer breaks at steps 10, 20, 30 and 35: each step is redone on another line, every tool runs once', async () => {
    const STEPS = 40
    const broke = new Set<number>()
    const enc = new TextEncoder()
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      const step = tools + 1
      if (!broke.has(step) && [10, 20, 30, 35].includes(step)) {
        broke.add(step)
        if (step === 10) return scripted(call.model, [{ delta: { role: 'assistant', content: 'half an answer ' } }, { drop: true }])
        if (step === 20) {
          const think = `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: call.model, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking' }, finish_reason: null }] })}\n\n`
          const err = `data: ${JSON.stringify({ error: { message: 'upstream overloaded', code: 500 } })}\n\n`
          return new Response(enc.encode(think + err), { headers: { 'content-type': 'text/event-stream' } })
        }
        if (step === 30) return scripted(call.model, [
          { delta: { role: 'assistant', reasoning_content: 'plan' } },
          { delta: { tool_calls: [{ index: 0, id: 'half', type: 'function', function: { name: 'run_cmd', arguments: '{"cmd":"step' } }] } },
          { hang: true },
        ], call.signal)
        return scripted(call.model, [{ delta: { role: 'assistant', content: 'no end marker' } }], call.signal, false)
      }
      if (tools < STEPS - 1) return scripted(call.model, toolCall([{ id: `s${tools}`, args: JSON.stringify({ cmd: `step${tools}` }) }]))
      return sseText(call.model, 'ALL-DONE')
    }, { streamStallTimeoutMs: 300, fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('c1')
      await rig.setupThreeLines('c1')
      const res = await rig.sendTurn(agent, 'long unattended job')
      expect(res.turnEnd?.data.reason.kind).toBe('completed')
      expect(res.replyText).toBe('ALL-DONE')
      expect(runs).toHaveLength(STEPS - 1)
      expect(new Set(runs).size).toBe(STEPS - 1)
      expect(res.retries).toHaveLength(4)
      for (const r of res.retries) expect(r.data.failure.message).toMatch(/^回答到一半断开了/)
      // Each broken step went to another line, and the half answer stayed out of the model's history.
      expect(res.events.filter(e => e.type === 'assistant/attempt').length).toBeGreaterThanOrEqual(4)
      const lines = rig.calls.map(c => c.line)
      for (let i = 1; i < rig.calls.length; i++) {
        const prevTools = rig.calls[i - 1]!.messages.filter(m => m.role === 'tool').length
        const tools = rig.calls[i]!.messages.filter(m => m.role === 'tool').length
        if (tools === prevTools) expect(lines[i], `redo of step ${tools + 1}`).not.toBe(lines[i - 1])
      }
      expect(JSON.stringify(rig.calls.at(-1)!.messages)).not.toContain('half an answer')
    } finally {
      await rig.close()
    }
  })

  it('C2 · the same step breaks three times: two redos, then one clear error; that step never runs its tool', async () => {
    const rig = await createThreeLineRig((call) => {
      const tools = call.messages.filter(m => m.role === 'tool').length
      if (tools === 0) return scripted(call.model, toolCall([{ id: 's0', args: '{"cmd":"first"}' }]))
      return scripted(call.model, [
        { delta: { role: 'assistant', reasoning_content: 'plan' } },
        { delta: { tool_calls: [{ index: 0, id: 'x', type: 'function', function: { name: 'run_cmd', arguments: '{"cmd":"second"}' } }] } },
        { drop: true },
      ])
    }, { fakeClock: true })
    try {
      const runs = sideEffect(rig)
      const agent = await rig.create('c2')
      await rig.setupThreeLines('c2')
      const res = await rig.sendTurn(agent, 'job')
      expect(res.turnEnd?.data.reason.kind).toBe('error')
      expect(res.turnEnd?.data.reason.error.message).toContain(`自动重来 2 次还是断开`)
      expect(res.retries).toHaveLength(2)
      expect(runs).toEqual(['first'])
      expect(rig.calls).toHaveLength(4)
    } finally {
      await rig.close()
    }
  })

  it('C3 · Stop while a broken step waits to be redone: nothing more is sent', async () => {
    const rig = await createThreeLineRig((call) => scripted(call.model, [{ delta: { role: 'assistant', content: 'half ' } }, { drop: true }]), { fakeClock: true })
    try {
      const agent = await rig.create('c3')
      await rig.setupThreeLines('c3')
      const off = rig.ctx.on('session/event', (session, ev) => {
        if (session === agent.session && ev.type === 'llm/retry') agent.cancel({ kind: 'user' } as never)
      })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }))
      let idle = false
      const p = agent.whenIdle().finally(() => { idle = true })
      await clockUntil(() => idle, 10_000)
      await p
      off()
      await vi.advanceTimersByTimeAsync(1_500)
      expect(rig.calls).toHaveLength(1)
    } finally {
      await rig.close()
    }
  })
})
