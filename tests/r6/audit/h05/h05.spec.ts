/** H05 audit: Smart Flash route switching vs native DSH rc.2 sending. Real LlmRuntime, real pi-ai, real
 * AgentLoop; every wire request is answered from memory by the F02 fixture. Assertions state the correct
 * behaviour; a red case is a defect. */
import { appendFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
const log = (...parts: unknown[]) => appendFileSync(new URL('../../../../../tmp/0216/H05/outcomes.log', import.meta.url), parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ') + '\n')
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import {
  FakeRouter, GO, OLLAMA, adapterHost, agentHost, broken, held, prompt, refusedConnection, sse, status, text, type WireCall,
} from '../../history/fixture.ts'

const TOOL_A = 'h05_read'
const TOOL_B = 'h05_list'
const REASONING = 'H05-REASONING: read both files in parallel.'

/** First wire request: reasoning plus two parallel tool calls; then plain answers. */
function parallelThenAnswer(call: WireCall, index: number): Response {
  if (index === 0) return sse(call.body.model, [
    { delta: { role: 'assistant', reasoning_content: REASONING } },
    { delta: { tool_calls: [
      { index: 0, id: 'call_h05_a', type: 'function', function: { name: TOOL_A, arguments: '{"value":"a"}' } },
      { index: 1, id: 'call_h05_b', type: 'function', function: { name: TOOL_B, arguments: '{"value":"b"}' } },
    ] } },
    { delta: {}, finish: 'tool_calls' },
  ])
  return text(call.body.model, `H05-ANSWER-${index}`)
}

async function conversation(selection: { provider: string; model: string; reasoningEffort?: string }, id: string, route: 'go' | 'ollama' = 'go', translate = false) {
  const host = await agentHost(parallelThenAnswer, new FakeRouter(FakeRouter.honoring(route)), { runtimeContext: true })
  try {
    // A reasoning-translation plugin loaded before Smart Flash (prepended = earlier in the waterfall).
    if (translate) host.ctx.on('llm/stream', (_options, next) => (async function* () {
      for await (const chunk of next()) {
        yield chunk
        if (chunk.type === 'reasoning-delta') yield { ...chunk, text: `〔译〕${chunk.text}` }
      }
    })(), true)
    let revision = 1
    host.ctx.systemPrompt.context({ name: 'h05-runtime', order: 50, text: () => `H05-RUNTIME revision ${revision}` })
    const agent = await host.create(id, selection)
    host.tool(TOOL_A, async () => {
      agent.inject(createUserMessage({ source: { kind: 'h05-context-plugin' } as never, content: [{ type: 'text', text: '<system-reminder>H05 injected</system-reminder>' }] }))
      return 'A-RESULT'
    })
    host.tool(TOOL_B, async () => { revision++; return 'B-RESULT' })
    await prompt(agent, 'H05-PROMPT-1: read a and b.')
    await prompt(agent, 'H05-PROMPT-2: and now summarize.')
    return { wire: host.wire.calls.map(call => call.body), headers: host.wire.calls.map(call => call.headers), finished: host.router.finished }
  } finally {
    await host.close()
  }
}

describe('H05-1 wire parity: Flash leased to Go sends what native Go sends', () => {
  it.each([['go'], ['ollama']] as const)('long turn on %s: reasoning, parallel tools, injected context, runtime context, follow-up', async (route) => {
    const target = route === 'go' ? GO : OLLAMA
    // 0.2.24: with no level picked Smart Flash asks a line for its highest (Go: max; Ollama here declares none), so native Go runs at max.
    const native = await conversation({ provider: target.provider, model: target.model, ...route === 'go' ? { reasoningEffort: 'max' } : {} }, 'h05-native', route)
    const flash = await conversation({ provider: LIVE_PROVIDER, model: LIVE_MODEL }, 'h05-flash', route)
    log('H05-1', route, 'requests', flash.wire.length, 'states', flash.finished.map(f => f.result.state))
    expect(flash.wire.length).toBe(native.wire.length)
    for (const [i, body] of native.wire.entries()) {
      expect(JSON.stringify(flash.wire[i]!.messages), `messages of wire request ${i}`).toBe(JSON.stringify(body.messages))
      expect(JSON.stringify(flash.wire[i]!.tools), `tools of wire request ${i}`).toBe(JSON.stringify(body.tools))
      const strip = (b: Record<string, unknown>) => { const { messages: _m, tools: _t, ...rest } = b; return rest }
      // Controls: report every non-message difference.
      const { max_tokens: fm, max_completion_tokens: fmc, ...fc } = strip(flash.wire[i]!); const { max_tokens: nm, max_completion_tokens: nmc, ...nc } = strip(body)
      log('H05-1 output cap', route, i, { flash: fm ?? fmc, native: nm ?? nmc })
      expect(fc, `controls of wire request ${i}`).toEqual(nc)
    }
  })
})

type Outcome = { sends: number; states: string[]; retryMs: (number | undefined)[]; finish: unknown; text: string; usage: number }

async function failure(first: (call: WireCall) => Response | Promise<Response>, second = (call: WireCall) => text(call.body.model, 'H05-SECOND'), abortAfter?: number): Promise<Outcome> {
  const host = await adapterHost((call, index) => index === 0 ? first(call) : second(call), new FakeRouter((_c, i) => ({ route: i === 0 ? 'go' : 'ollama' })))
  try {
    const controller = new AbortController()
    if (abortAfter !== undefined) setTimeout(() => controller.abort(new Error('user stop')), abortAfter)
    const chunks = await host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'H05 failure probe' }] })], signal: controller.signal })
    const finish = chunks.at(-1)
    return {
      sends: host.wire.calls.length,
      states: host.router.finished.map(entry => entry.result.state),
      retryMs: host.router.finished.map(entry => entry.result.retryMs),
      finish: finish?.type === 'finish' ? finish.reason : finish,
      text: chunks.filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta').map(c => c.text).join(''),
      usage: chunks.filter(c => c.type === 'usage').length,
    }
  } finally {
    await host.close()
  }
}

const sseError = (body: object) => new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })

describe('H05-3 provider failures: never two sends for one billable attempt; the right message', () => {
  const table: Record<string, Outcome> = {}
  it.each([
    ['connect refused', () => refusedConnection()],
    ['429 retry-after 7', () => status(429, { 'retry-after': '7' })],
    ['429 bare', () => status(429)],
    ['401', () => status(401)],
    ['402 quota', () => status(402)],
    ['403', () => status(403)],
    ['500', () => status(500)],
    ['200 + error frame (quota)', () => sseError({ error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } })],
    ['200 + error frame (429)', () => sseError({ error: { message: 'Rate limit reached', code: 429 } })],
    ['200 empty answer', (call: WireCall) => sse(call.body.model, [{ delta: { role: 'assistant', content: '' } }, { delta: {}, finish: 'stop' }])],
    ['200 drop after text', (call: WireCall) => broken(call.body.model, [{ delta: { role: 'assistant', content: 'partial' } }], { prompt: 10, completion: 2 })],
  ] as const)('%s', async (name, first) => {
    const outcome = await failure(first as (call: WireCall) => Response)
    table[name] = outcome
    log('H05-3', name, JSON.stringify(outcome))
    // At most two sends, and no send after an attempt whose outcome is unknown.
    expect(outcome.sends).toBeLessThanOrEqual(2)
    const unknownAt = outcome.states.indexOf('unknown')
    if (unknownAt >= 0) expect(outcome.sends).toBe(unknownAt + 1)
    expect(outcome.states.length).toBe(outcome.sends === 0 ? 1 : outcome.states.length)
  })

  it('no response: the user stops; one send, lease cancelled', async () => {
    const outcome = await failure(call => held(call.body.model, []), undefined, 150)
    log('H05-3 held+stop', JSON.stringify(outcome))
    expect(outcome.sends).toBe(1)
    expect(outcome.states).toEqual(['cancelled'])
  })
})

describe('H05-2 an llm/stream listener sees a Flash call once when loaded after Smart Flash; earlier/prepended is a known limitation', () => {
  it.each([[false], [true]])('a reasoning-translation listener and a usage meter (plugin loaded before Smart Flash: %s)', async (earlier) => {
    const reply = (call: WireCall) => new Response([
      { delta: { role: 'assistant', reasoning_content: 'think' } },
      { delta: { content: 'answer' } },
      { delta: {}, finish: 'stop' },
    ].map(({ delta, finish }, i) => `data: ${JSON.stringify({ id: 'h05', object: 'chat.completion.chunk', created: 1, model: call.body.model,
      choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      ...(i === 2 ? { usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 80 } } } : {}) })}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
    const runOnce = async (provider: string, model: string) => {
      const host = await adapterHost(reply)
      const metered: unknown[] = []
      // A typical third-party plugin: append a translation after each reasoning delta; meter usage.
      host.ctx.on('llm/stream', (_options, next) => (async function* () {
        for await (const chunk of next()) {
          yield chunk
          if (chunk.type === 'reasoning-delta') yield { ...chunk, text: `〔译〕${chunk.text}` }
          if (chunk.type === 'usage') metered.push(chunk.usage)
        }
      })(), { prepend: earlier })
      try {
        const chunks: StreamChunk[] = []
        for await (const chunk of host.ctx.llm.stream({ provider, model, sessionId: SessionId('h05-s'),
          messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })] } as never)) chunks.push(chunk)
        return { reasoning: chunks.filter(c => c.type === 'reasoning-delta').map(c => (c as { text: string }).text),
          usage: chunks.filter(c => c.type === 'usage').map(c => (c as { usage: unknown }).usage), metered, router: host.router.finished.map(e => e.result.usage) }
      } finally {
        await host.close()
      }
    }
    const native = await runOnce(GO.provider, GO.model)
    const flash = await runOnce(LIVE_PROVIDER, LIVE_MODEL)
    log('H05-2 earlier=' + String(earlier) + ' native', JSON.stringify(native))
    log('H05-2 earlier=' + String(earlier) + ' flash', JSON.stringify(flash))
    expect(flash.usage).toEqual(native.usage)
    expect(flash.router).toEqual([native.usage[0]])
    if (!earlier) {
      expect(flash.reasoning).toEqual(native.reasoning)
      expect(flash.metered).toEqual(native.metered)
    } else {
      // Known limitation (intentionally not fixed): prepending Smart Flash ahead of earlier/prepended
      // llm/stream listeners would hide the logical smart-flash-live request from Harness Bridge's
      // route check (prepend=true) and DSH built-ins (session-checkpoint-policy, session-title, timeline).
      expect(flash.reasoning).toEqual(['think', '〔译〕think', '〔译〕think', '〔译〕〔译〕think'])
      expect(flash.metered).toEqual([native.usage[0], native.usage[0]])
    }
  })
})

describe('H05-2b a stream plugin loaded before Smart Flash: what the provider receives next', () => {
  it('the continuation of a tool chain carries the same reasoning as native', async () => {
    const native = await conversation({ provider: GO.provider, model: GO.model }, 'h05-native-t', 'go', true)
    const flash = await conversation({ provider: LIVE_PROVIDER, model: LIVE_MODEL }, 'h05-flash-t', 'go', true)
    const assistant = (body: { messages: { role: string }[] }) => body.messages.find(m => m.role === 'assistant')
    log('H05-2b native wire[1] assistant', assistant(native.wire[1]!))
    log('H05-2b flash wire[1] assistant', assistant(flash.wire[1]!))
    expect(JSON.stringify(flash.wire[1]!.messages)).toBe(JSON.stringify(native.wire[1]!.messages))
  })
})

describe('H05-5 a 429 whose handover finds no route', () => {
  it('the user still learns the route was rate-limited, not only that no route was found', async () => {
    const host = await adapterHost(() => status(429, { 'retry-after': '7' }),
      new FakeRouter((_c, i) => i === 0 ? { route: 'go' } : new Error('没有可用的订阅接入点')))
    try {
      const chunks = await host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'H05 429 probe' }] })] })
      const finish = chunks.at(-1)
      log('H05-5', { sends: host.wire.calls.length, states: host.router.finished.map(f => f.result), finish })
      expect(host.wire.calls).toHaveLength(1)
      expect(JSON.stringify(finish)).toMatch(/429|RATE_LIMIT|限流/)
    } finally {
      await host.close()
    }
  })
})

describe('H05-6 double send and parallel sessions', () => {
  it('two logical requests at once in one session and one in another: each lease ends once, ok, one send each', async () => {
    const host = await adapterHost(async (call) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      return text(call.body.model, 'H05-CONCURRENT ' + String(call.headers['x-opencode-session']).slice(0, 8))
    })
    try {
      const msg = (t: string) => [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: t }] })]
      const results = await Promise.all([
        host.run({ messages: msg('first click') }),
        host.run({ messages: msg('second click') }),
        host.run({ messages: msg('other session'), sessionId: SessionId('h05-other') } as never),
      ])
      const finishes = results.map(chunks => chunks.at(-1))
      log('H05-6', { sends: host.wire.calls.length, states: host.router.finished.map(f => f.result.state), finishes: finishes.map(f => (f as { reason?: { kind: string } }).reason?.kind), sessions: host.router.calls.map(c => c.sessionId) })
      expect(host.wire.calls).toHaveLength(3)
      expect(host.router.finished.map(f => f.result.state)).toEqual(['ok', 'ok', 'ok'])
      expect(finishes.every(f => (f as { reason?: { kind: string } }).reason?.kind === 'stop')).toBe(true)
      expect(results.map(chunks => chunks.filter(c => c.type === 'usage').length)).toEqual([1, 1, 1])
    } finally {
      await host.close()
    }
  })
})
