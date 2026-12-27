/**
 * Real-DSH user cancellation & mind-change end-to-end tests:
 * exercises real DSH ReactLoopAgent + ToolsService + PiAiAdapter + real HTTP/SSE + Smart Flash.
 *
 * Covers:
 * 1. Bug fix: user abort racing with non-HTTP error finish (EMPTY_RESPONSE / mid-stream STREAM_CLOSED)
 *    must settle as `cancelled` without triggering a 30 s endpoint cooldown or polluting `lastFailureCode`.
 * 2. Bug fix: user abort during 429 handover (between attempt 1 and attempt 2) must yield `aborted`
 *    without leaking `RATE_LIMITED` to `lastFailureCode` / `onFailure`, while keeping Go's real 429 refusal.
 * 3. Bug fix: real DSH non-Error abort reason (`{ kind: 'user' }`) thrown by prepareCall/stream must
 *    produce `{ code: 'ABORTED', message: '...' }`, never `{ code: 'UNKNOWN', message: '[object Object]' }`.
 * 4. End-to-end cancel flows: mid-stream, mid-tool, queued, rapid 3-message + steer + withdraw, rapid stop-resend.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import * as Flash from '../../../subscription/index.ts'
import type { SmartFlashSubscriptions } from '../../../subscription/bridge-port.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { GO_MODEL, OLLAMA_MODEL } from './host-fixture.ts'

interface RecordedWire {
  readonly index: number
  readonly origUrl: string
  readonly body: Record<string, unknown>
  abortedByClient: boolean
}

type ServerHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  info: RecordedWire,
) => void | Promise<void>

function writeOpenAICompletionsSSE(
  res: ServerResponse,
  model: string,
  chunks: Array<{
    delta: Record<string, unknown>
    finish?: string | null
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
  }>,
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const c of chunks) {
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${model}`,
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: c.delta, finish_reason: c.finish ?? null }],
      ...(c.usage ? { usage: c.usage } : {}),
    })}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

function userMsg(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function userTextsOf(body: Record<string, unknown>): string[] {
  const msgs = (body.messages ?? []) as Array<{ role: string; content: unknown }>
  return msgs
    .filter(m => m.role === 'user')
    .map(m => typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map(p => (p as { text?: string }).text ?? '').join('')
        : String(m.content))
}

type RegisteredTool = Parameters<Context['tools']['register']>[0]

function makeTool(
  name: string,
  exec: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>,
): RegisteredTool {
  return {
    name,
    description: `Test tool ${name}`,
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    output: {
      schema: { type: 'string' },
      render: (value: unknown) => [{ type: 'text', text: String(value) }],
    },
    execute: (args: unknown, ctx: { signal: AbortSignal }) => exec((args ?? {}) as Record<string, unknown>, ctx.signal),
  } as unknown as RegisteredTool
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

async function createCancelHarness(handler: ServerHandler) {
  const recorded: RecordedWire[] = []
  let reqSeq = 0

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
      const origUrl = String(req.headers['x-orig-url'] ?? req.url ?? '')
      const info: RecordedWire = { index: reqSeq++, origUrl, body, abortedByClient: false }
      recorded.push(info)
      req.on('close', () => {
        if (!res.writableEnded) info.abortedByClient = true
      })
      void Promise.resolve(handler(req, res, info)).catch(() => {
        if (!res.writableEnded) res.destroy()
      })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  const localOrigin = `http://127.0.0.1:${port}`

  const home = await mkdtemp(join(tmpdir(), 'sf-cancel-real-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))

  const GO_ROOT = 'https://opencode.ai/inference/go'
  const OLLAMA_ROOT = 'https://ollama.com'
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Promise.resolve(Response.json({
        data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }],
      }))
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      return Promise.resolve(Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 0, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      }))
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Promise.resolve(Response.json({ included: { balance_usd: 12, allowance_usd: 14 } }))
    }
    if (req.url.startsWith('https://opencode.ai/') || req.url.startsWith('https://ollama.com/')) {
      const parsed = new URL(req.url)
      const headers = new Headers(init?.headers ?? req.headers)
      headers.set('x-orig-url', req.url)
      return realFetch(`${localOrigin}${parsed.pathname}${parsed.search}`, {
        method: req.method,
        headers,
        body: init?.body,
        signal: init?.signal ?? req.signal,
      })
    }
    return Promise.reject(new Error(`Unexpected network URL: ${req.method} ${req.url}`))
  })

  const ctx = new Context()
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': { apiKeyEnv: 'CANCEL_FIXTURE_GO', models: [{ id: GO_MODEL }] },
    'ollama-cloud': {
      apiKeyEnv: 'CANCEL_FIXTURE_OLLAMA',
      api: 'openai-completions',
      baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
  }
  const credentials = new Map<string, string>([
    ['CANCEL_FIXTURE_GO', 'sk-' + 'test-go-cancel-key'],
    ['CANCEL_FIXTURE_OLLAMA', 'sk-' + 'test-ollama-cancel-key'],
  ])

  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      fetchSpy.mockRestore()
      vi.unstubAllEnvs()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(home, { recursive: true, force: true })
    }
  }

  try {
    ctx.provide('credentials', {
      resolve: async (name: string) => {
        const value = credentials.get(name)
        return value === undefined ? undefined : { value }
      },
    } as never)
    ctx.provide('settings', {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers } }],
      configure: () => () => {},
    } as never)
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
    await ctx.plugin(Flash)
    const service = ctx.get('smartFlashSubscriptions') as SmartFlashSubscriptions
    return {
      ctx,
      service,
      recorded,
      createAgent: (id: string) => loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home }),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Real-DSH user cancellation & mind-change flows', () => {
  it('Bug 1a: Stop racing with empty SSE [DONE] (EMPTY_RESPONSE) settles cancelled without 30s cooldown so Turn 2 starts immediately', async () => {
    let hit = 0
    const h = await createCancelHarness((_req, res, info) => {
      const idx = hit++
      if (idx === 0) {
        // Real upstream sends empty completion right as user stops -> pi-ai case 'done' emits EMPTY_RESPONSE error
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({
          id: 'c0', object: 'chat.completion.chunk', created: 1, model: String(info.body.model),
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'Turn 2 immediate answer' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      ])
    })

    try {
      const sid = 'bug1a-empty-done-abort'
      const agent = await h.createAgent(sid)
      h.service.pick(sid, 'go')
      const failures: (string | undefined)[] = []
      const stopObs = h.service.observeDispatch!(sid, () => {}, { onFailure: c => failures.push(c) })

      let abortedFirst = false
      h.ctx.on('llm/stream', (opts, next) => {
        if (opts.provider !== 'opencode-go' || abortedFirst) return next()
        const src = next()
        return (async function* () {
          for await (const ch of src) {
            if (ch.type === 'finish' && !abortedFirst) {
              abortedFirst = true
              agent.cancel({ kind: 'user' }, { keepInbox: true })
            }
            yield ch
          }
        })()
      })

      agent.followup(userMsg('Turn 1 cancelled right as empty finish arrives'))
      await agent.whenIdle()

      const goAfterT1 = h.service.view(sid).endpoints.find(e => e.route === 'go')!
      expect(goAfterT1.state).toBe('ready')
      expect(goAfterT1.checkState).toBe('ok')
      expect(goAfterT1.retryAtMs).toBeUndefined()
      expect(h.service.view(sid).receipts.at(-1)?.state).toBe('cancelled')
      expect(h.service.project!(sid).lastFailureCode).toBeUndefined()

      // User immediately sends Turn 2 on Go — must NOT stall in a fake 30s cooldown!
      const took = stopwatch()
      agent.followup(userMsg('Turn 2 corrected prompt'))
      await agent.whenIdle()
      const t2Ms = took()
      stopObs()

      expect(t2Ms).toBeLessThan(1_000)
      expect(h.recorded).toHaveLength(2)
      expect(failures.every(f => f === undefined)).toBe(true)
      const turnEnds = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data)
      expect(turnEnds).toMatchObject([
        { turn: 1, reason: { kind: 'aborted' } },
        { turn: 2, reason: { kind: 'completed' } },
      ])
    } finally {
      await h.close()
    }
  })

  it('Bug 1b: Stop mid-stream when physical stream yields error finish (STREAM_CLOSED) settles cancelled without 30s cooldown or lastFailureCode pollution', async () => {
    const h = await createCancelHarness((_req, res, info) => {
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'partial output' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })

    try {
      const sid = 'bug1b-midstream-error-abort'
      await h.createAgent(sid)
      h.service.pick(sid, 'go')
      const ac = new AbortController()
      const failures: (string | undefined)[] = []
      const stopObs = h.service.observeDispatch!(sid, () => {}, { onFailure: c => failures.push(c) })

      h.ctx.on('llm/stream', (opts, next) => {
        if (opts.provider !== 'opencode-go') return next()
        const src = next()
        return (async function* () {
          for await (const ch of src) {
            if (ch.type === 'finish') {
              // Simulate user clicking Stop right as transport/middleware turns dropped stream into STREAM_CLOSED error
              ac.abort({ kind: 'user' })
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'terminated' } } } as StreamChunk
              return
            }
            yield ch
          }
        })()
      })

      const call = await h.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 128 })
      const chunks: StreamChunk[] = []
      for await (const ch of call.stream({
        ...call.config,
        sessionId: SessionId(sid),
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'mid-stream abort' }] }],
      })) chunks.push(ch)
      stopObs()

      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } })
      const goEp = h.service.view(sid).endpoints.find(e => e.route === 'go')!
      expect(goEp.state).toBe('ready')
      expect(goEp.checkState).toBe('ok')
      expect(goEp.retryAtMs).toBeUndefined()
      expect(h.service.view(sid).receipts.at(-1)?.state).toBe('cancelled')
      expect(h.service.project!(sid).lastFailureCode).toBeUndefined()
      expect(failures.every(f => f === undefined)).toBe(true)
    } finally {
      await h.close()
    }
  })

  it('Bug 2: Stop right as attempt 1 (Go) returns 429 during handover yields aborted and never leaks RATE_LIMITED', async () => {
    let warmDone = false
    const h = await createCancelHarness((_req, res, info) => {
      if (!warmDone) {
        warmDone = true
        writeOpenAICompletionsSSE(res, String(info.body.model), [
          { delta: { role: 'assistant', content: 'warm' } },
          { delta: {}, finish: 'stop', usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
        ])
        return
      }
      if (info.origUrl.includes('opencode.ai')) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }))
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'Ollama should not be called' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })

    try {
      const sid = 'bug2-handover-429-abort'
      await h.createAgent(sid)
      h.service.pick(sid, 'go')
      const call0 = await h.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 128 })
      for await (const _c of call0.stream({
        ...call0.config,
        sessionId: SessionId(sid),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'warm go' }] }],
      })) {}
      h.service.pick(sid, 'auto')

      const ac = new AbortController()
      const failures: (string | undefined)[] = []
      const stopObs = h.service.observeDispatch!(sid, () => {}, { onFailure: c => failures.push(c) })

      h.ctx.on('llm/stream', (opts, next) => {
        if (opts.provider !== 'opencode-go') return next()
        const src = next()
        return (async function* () {
          for await (const ch of src) {
            if (ch.type === 'finish') ac.abort({ kind: 'user' })
            yield ch
          }
        })()
      })

      const call = await h.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 128 })
      const chunks: StreamChunk[] = []
      for await (const chunk of call.stream({
        ...call.config,
        sessionId: SessionId(sid),
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'handover cancel' }] }],
      })) chunks.push(chunk)
      stopObs()

      // Logical call must report user cancellation, NOT HTTP 429 error, and must not dispatch Ollama
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } })
      expect(h.recorded.filter(r => r.origUrl.includes('ollama.com'))).toHaveLength(0)
      expect(h.service.project!(sid).lastFailureCode).toBeUndefined()
      expect(failures.every(f => f === undefined)).toBe(true)
      // Go's genuine HTTP 429 is still recorded accurately by the router
      expect(h.service.view(sid).receipts.at(-1)?.state).toBe('refused')
    } finally {
      await h.close()
    }
  })

  it('Bug 3: real DSH non-Error abort reason ({ kind: "user" }) thrown by prepareCall or stream formats as ABORTED, never "[object Object]"', async () => {
    const h = await createCancelHarness((_req, res, info) => {
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })

    try {
      const sid = 'bug3-non-error-abort-reason'
      await h.createAgent(sid)
      h.service.pick(sid, 'go')
      const ac = new AbortController()
      const origPrepare = h.ctx.llm.prepareCall.bind(h.ctx.llm)
      ;(h.ctx.llm as unknown as { prepareCall: typeof origPrepare }).prepareCall = async (cfg, sig) => {
        if (cfg.provider === 'opencode-go') {
          ac.abort({ kind: 'user' })
          sig?.throwIfAborted()
        }
        return origPrepare(cfg, sig)
      }

      const chunks: StreamChunk[] = []
      for await (const ch of h.ctx.llm.stream({
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        maxTokens: 128,
        sessionId: SessionId(sid),
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'prepare abort' }] }],
      })) chunks.push(ch)

      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: { code: 'ABORTED', message: 'Flash 1214 · 智能订阅 call aborted' },
        },
      })
      expect(JSON.stringify(chunks.at(-1))).not.toContain('[object Object]')
      expect(h.service.view(sid).endpoints.find(e => e.route === 'go')!.inFlight).toBe(0)
    } finally {
      await h.close()
    }
  })


  it('Real DSH flow: mid-stream cancel (reasoning + text) + immediate Turn 2 + rapid stop-send loop', async () => {
    let hitCount = 0
    const hitResolvers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const h = await createCancelHarness((_req, res, info) => {
      const idx = hitCount++
      if (idx < 2) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({
          id: `c${idx}`, object: 'chat.completion.chunk', created: 1, model: String(info.body.model),
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: `thinking-${idx}`, content: `partial-${idx}` }, finish_reason: null }],
        })}\n\n`)
        hitResolvers[idx]!.resolve()
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'final ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
      ])
    })

    try {
      const sid = 'flow-midstream-loop'
      const agent = await h.createAgent(sid)
      h.service.pick(sid, 'go')

      for (let i = 0; i < 2; i++) {
        agent.followup(userMsg(`msg-${i}`))
        await hitResolvers[i]!.promise
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
      agent.followup(userMsg('final-msg'))
      await agent.whenIdle()

      const view = h.service.view(sid)
      const goEp = view.endpoints.find(e => e.route === 'go')!
      expect(goEp.inFlight).toBe(0)
      expect(goEp.checkState).toBe('ok')
      expect(goEp.retryAtMs).toBeUndefined()
      expect(view.receipts.map(r => r.state)).toEqual(['cancelled', 'cancelled', 'ok'])
      const turnEnds = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data)
      expect(turnEnds).toMatchObject([
        { turn: 1, reason: { kind: 'aborted' } },
        { turn: 2, reason: { kind: 'aborted' } },
        { turn: 3, reason: { kind: 'completed' } },
      ])
    } finally {
      await h.close()
    }
  })

  it('Real DSH flow: cancel mid-tool, switch route to ollama, and continue cleanly', async () => {
    const toolStarted = Promise.withResolvers<void>()
    let toolAborted = false
    const h = await createCancelHarness((_req, res, info) => {
      if (info.index === 0) {
        writeOpenAICompletionsSSE(res, String(info.body.model), [
          { delta: { role: 'assistant', reasoning_content: 'calling slow_cmd' } },
          { delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'slow_cmd', arguments: '{"value":"hi"}' } }] } },
          { delta: {}, finish: 'tool_calls', usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } },
        ])
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'Switched to ollama' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } },
      ])
    })

    try {
      h.ctx.tools.register(makeTool('slow_cmd', (_args, sig) => new Promise((_resolve, reject) => {
        toolStarted.resolve()
        sig.addEventListener('abort', () => { toolAborted = true; reject(sig.reason) }, { once: true })
      })))
      const sid = 'flow-midtool'
      const agent = await h.createAgent(sid)
      h.service.pick(sid, 'go')
      agent.followup(userMsg('Run tool'))
      await toolStarted.promise

      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await agent.whenIdle()
      expect(toolAborted).toBe(true)

      h.service.pick(sid, 'ollama')
      agent.followup(userMsg('Answer on ollama instead'))
      await agent.whenIdle()

      expect(h.recorded[1]!.origUrl).toContain('ollama.com')
      expect(agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data)).toMatchObject([
        { turn: 1, reason: { kind: 'aborted' } },
        { turn: 2, reason: { kind: 'completed' } },
      ])
    } finally {
      await h.close()
    }
  })

  it('Real DSH flow: rapid 3 messages + withdraw queued + mid-stream steer keeps exact order without drops or duplicates', async () => {
    const req0Streaming = Promise.withResolvers<void>()
    const finishReq0 = Promise.withResolvers<void>()
    const seenUserTexts: string[][] = []
    const h = await createCancelHarness(async (_req, res, info) => {
      seenUserTexts.push(userTextsOf(info.body))
      if (info.index === 0) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({
          id: 'c0', object: 'chat.completion.chunk', created: 1, model: String(info.body.model),
          choices: [{ index: 0, delta: { role: 'assistant', content: 'part1' }, finish_reason: null }],
        })}\n\n`)
        req0Streaming.resolve()
        await finishReq0.promise
        res.write(`data: ${JSON.stringify({
          id: 'c0', object: 'chat.completion.chunk', created: 1, model: String(info.body.model),
          choices: [{ index: 0, delta: { content: '-part2' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: `reply-${info.index}` } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
      ])
    })

    try {
      const sid = 'flow-steer-withdraw'
      const agent = await h.createAgent(sid)
      h.service.pick(sid, 'go')
      const m1 = userMsg('msg-1')
      const m2 = userMsg('msg-2')
      const m3 = userMsg('msg-3')
      const mSteer = userMsg('msg-steer')

      agent.followup(m1)
      agent.followup(m2)
      agent.followup(m3)
      await req0Streaming.promise

      expect(agent.inbox.remove(m2.id)).toBe(true)
      agent.steer(mSteer)
      finishReq0.resolve()
      await agent.whenIdle()

      expect(seenUserTexts).toEqual([
        ['msg-1'],
        ['msg-1', 'msg-steer'],
        ['msg-1', 'msg-steer', 'msg-3'],
      ])
    } finally {
      finishReq0.resolve()
      await h.close()
    }
  })

  it('Real DSH flow: cancel while queued on full Go line frees wait immediately, and cancelling in-flight hands slot to next waiter', async () => {
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let count = 0
    const h = await createCancelHarness(async (_req, res, info) => {
      const idx = count++
      if (idx < 2) await holds[idx]!.promise
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: `done-${idx}` } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })

    try {
      const [a1, a2, a3, a4] = await Promise.all(['q1', 'q2', 'q3', 'q4'].map(id => h.createAgent(id)))
      for (const s of ['q1', 'q2', 'q3', 'q4']) h.service.pick(s, 'go')

      a1!.followup(userMsg('hold-1'))
      a2!.followup(userMsg('hold-2'))
      await waitUntil(() => h.recorded.length === 2, 3_000, '2 in flight')

      a3!.followup(userMsg('queued-3'))
      a4!.followup(userMsg('queued-4'))
      await waitUntil(() => h.service.project!('q3').waiting?.reason === 'capacity', 2_000, 'q3 waiting')
      await waitUntil(() => h.service.project!('q4').waiting?.reason === 'capacity', 2_000, 'q4 waiting')

      const q3Took = stopwatch()
      a3!.cancel({ kind: 'user' }, { keepInbox: true })
      await a3!.whenIdle()
      expect(q3Took()).toBeLessThan(300)
      expect(h.service.project!('q3').waiting).toBeUndefined()

      // Cancel in-flight q1 -> q4 must take the freed slot promptly
      const q1Took = stopwatch()
      a1!.cancel({ kind: 'user' }, { keepInbox: true })
      await waitUntil(() => h.recorded.length === 3, 2_000, 'q4 dispatched')
      expect(q1Took()).toBeLessThan(500)

      holds[1]!.resolve()
      await Promise.all([a1!.whenIdle(), a2!.whenIdle(), a4!.whenIdle()])

      const goEp = h.service.view('q1').endpoints.find(e => e.route === 'go')!
      expect(goEp.inFlight).toBe(0)
      expect(goEp.checkState).toBe('ok')
      expect(h.recorded).toHaveLength(3)
    } finally {
      holds[0]!.resolve()
      holds[1]!.resolve()
      await h.close()
    }
  })
})
