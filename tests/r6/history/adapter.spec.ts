/** F02 · adapter.ts over the real LlmRuntime and pi-ai adapter: purpose, continuation, handover,
 * unknown results and the physical send gate. Every wire request is answered from memory. */
import { describe, expect, it } from 'vitest'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { SESSION_HEADER, sessionToken } from '../../../subscription/send-gate.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import {
  FakeRouter, GO, adapterHost, broken, held, refusedConnection, sse, status, text, transcript, type WireMessage,
} from './fixture.ts'
import { call, injected, live, native, prompt, reasoning, result, runtimeContext, switchNotice, system, words } from './messages.ts'

const finishOf = (chunks: StreamChunk[]) => chunks.at(-1)
const failureOf = (chunks: StreamChunk[]) => {
  const last = finishOf(chunks)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted') ? last.reason.failure : undefined
}
const textOf = (chunks: StreamChunk[]) => chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const states = (router: FakeRouter) => router.finished.map(entry => [entry.route, entry.result.state])
const assistantOf = (messages: WireMessage[]) => messages.find(message => message.role === 'assistant')
/** The text an OpenAI-compatible message carries, whether as a string or as text parts. */
const wireText = (message: WireMessage) => typeof message.content === 'string'
  ? message.content
  : Array.isArray(message.content) ? message.content.map(part => (part as { text?: string }).text ?? '').join('') : ''

/** An open Go tool chain: prompt, Go reasoning + tool call (with its pi-ai replay state), tool result. */
const SECRET = 'resp-go-private-f02'
/** The account the Go answers in this history name. */
const GO_ACCOUNT = { endpointId: 'go-endpoint', provider: GO.provider, model: GO.model }
const chain = () => [
  system('F02-SYSTEM: keep me once.'),
  prompt('F02-PROMPT: record a value.'),
  live('go', [reasoning('F02-GO-THINKING'), call('call_f02_go', 'f02_tool', '{"value":"one"}')], { responseId: SECRET }),
  result('call_f02_go', 'F02-RESULT'),
]

describe('purpose reaches the router and the wire metadata unchanged', () => {
  it('an ordinary request acquires with three arguments and no purpose anywhere', async () => {
    const host = await adapterHost(c => text(c.body.model))
    try {
      await host.run({ messages: [system('S'), prompt('P')] })
      expect(host.router.calls).toEqual([{ sessionId: 'f02-session', argc: 3 }])
      expect(host.observed.headerContexts.map(context => 'purpose' in context)).toEqual([false])
      expect(host.observed.physical.map(options => options.purpose)).toEqual([undefined])
    } finally {
      await host.close()
    }
  })

  it('an auxiliary request passes its purpose as the fourth argument and keeps it on the physical call', async () => {
    const host = await adapterHost(c => text(c.body.model, 'TITLE'))
    try {
      const messages = [system('F02-SYSTEM'), prompt('F02-USER: name this session'), runtimeContext('<system-reminder>ctx</system-reminder>')]
      const chunks = await host.run({ messages, purpose: 'title' as never })
      expect(textOf(chunks)).toBe('TITLE')
      expect(host.router.calls).toEqual([{ sessionId: 'f02-session', argc: 5, purpose: 'title', options: { subscriptionOnly: true } }])
      expect(host.observed.physical.map(options => options.purpose)).toEqual(['title'])
      expect(host.observed.headerContexts).toEqual([expect.objectContaining({ provider: GO.provider, purpose: 'title' })])
      // The context sequence is the caller's: same roles, same content, same order, on the minted call and on the wire.
      expect(transcript(host.observed.physical[0]!.messages)).toEqual(transcript(messages))
      expect(host.wire.calls[0]!.body.messages.map(message => [message.role, wireText(message)])).toEqual([
        ['system', 'F02-SYSTEM'],
        ['user', 'F02-USER: name this session'],
        ['user', '<system-reminder>ctx</system-reminder>'],
      ])
      // Nothing of the adapter's own (Chinese labels included) enters the model input.
      expect(JSON.stringify(host.wire.calls[0]!.body.messages)).not.toMatch(/[一-鿿]/)
    } finally {
      await host.close()
    }
  })
})

describe('continuation: an open tool chain stays on the route that produced it', () => {
  it.each([
    ['nothing after the tool result', []],
    ['an injected context plugin message', [injected('f02-context-plugin', '<system-reminder>F02-INJECTED</system-reminder>')]],
    ['a runtime-context snapshot and a model switch notice', [switchNotice('[model changed]'), runtimeContext('<system-reminder>F02-RUNTIME</system-reminder>')]],
  ])('%s: the router is asked for Go and the wire echoes Go reasoning and tool ids', async (_name, tail) => {
    // This router would move unpinned work to Ollama.
    const host = await adapterHost(c => text(c.body.model, 'CONTINUED'), new FakeRouter(FakeRouter.honoring('ollama')))
    try {
      const messages = [...chain(), ...tail]
      const chunks = await host.run({ messages })
      expect(textOf(chunks)).toBe('CONTINUED')
      expect(host.router.calls).toEqual([{ sessionId: 'f02-session', argc: 5, required: GO.provider, options: { unattended: true, answered: GO_ACCOUNT } }])
      expect(host.wire.calls.map(c => c.route)).toEqual(['go'])
      const body = host.wire.calls[0]!.body
      expect(assistantOf(body.messages)).toMatchObject({
        reasoning_content: 'F02-GO-THINKING',
        tool_calls: [{ id: 'call_f02_go', function: { name: 'f02_tool' } }],
      })
      expect(body.messages.find(message => message.role === 'tool')).toMatchObject({ tool_call_id: 'call_f02_go' })
      // Injected context is forwarded verbatim, in place; nothing is added.
      expect(transcript(host.observed.physical[0]!.messages)).toEqual(transcript(messages))
      expect(body.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', ...tail.map(() => 'user')])
    } finally {
      await host.close()
    }
  })


  it('after a new prompt the chain is history: another route may answer, without Go private state', async () => {
    const host = await adapterHost(c => text(c.body.model, 'OLLAMA-ANSWER'), new FakeRouter(FakeRouter.honoring('ollama')))
    try {
      const chunks = await host.run({ messages: [...chain(), live('go', [reasoning('r'), { type: 'text', text: 'DONE' }]), prompt('NEXT')] })
      expect(textOf(chunks)).toBe('OLLAMA-ANSWER')
      expect(host.router.calls).toEqual([{ sessionId: 'f02-session', argc: 5, options: { answered: GO_ACCOUNT } }])
      expect(host.wire.calls.map(c => c.route)).toEqual(['ollama'])
      expect(JSON.stringify(host.observed.physical)).not.toContain(SECRET)
      expect(JSON.stringify(host.wire.calls[0]!.body)).not.toContain('F02-GO-THINKING')
      // The Go tool call and its result stay as provider-neutral history.
      expect(assistantOf(host.wire.calls[0]!.body.messages)).toMatchObject({ tool_calls: [{ id: 'call_f02_go' }] })
    } finally {
      await host.close()
    }
  })

  it('simulated history is refused before any lease is taken; mixed routes after failover continue on the latest route without leaking foreign state', async () => {
    const host = await adapterHost(c => text(c.body.model, 'MIXED-OK'), new FakeRouter(FakeRouter.honoring('ollama')))
    try {
      const simulated = [prompt('P'), native('sf-mock-go', 'deepseek-v4.1-flash', [words('sim')]), prompt('Q')]
      expect(failureOf(await host.run({ messages: simulated }))).toMatchObject({ code: LIVE_CODES.HISTORY })
      expect(host.router.calls).toEqual([])
      expect(host.wire.calls).toEqual([])

      const mixed = [prompt('P'), live('ollama', [reasoning('OL-PRIVATE'), call('c1')], { responseId: 'resp-ol-private' }), result('c1', 'R1'),
        live('go', [reasoning('GO-LATEST'), call('c2')]), result('c2', 'R2')]
      expect(textOf(await host.run({ messages: mixed }))).toBe('MIXED-OK')
      expect(host.router.calls.map(entry => entry.required)).toEqual([GO.provider])
      expect(host.wire.calls.map(c => c.route)).toEqual(['go'])
      expect(JSON.stringify(host.observed.physical)).not.toContain('resp-ol-private')
      expect(JSON.stringify(host.wire.calls[0]!.body)).not.toContain('OL-PRIVATE')
      expect(JSON.stringify(host.wire.calls[0]!.body)).toContain('GO-LATEST')
    } finally {
      await host.close()
    }
  })
})

describe('handover only before output; an unknown result is never sent again', () => {
  const twoRoutes = () => new FakeRouter((_call, index) => ({ route: index === 0 ? 'go' : 'ollama' }))

  it('429 before any output hands over once; the refused lease reports its retry delay', async () => {
    const host = await adapterHost((c, i) => i === 0 ? status(429, { 'retry-after': '3' }) : text(c.body.model, 'FROM-OLLAMA'), twoRoutes())
    try {
      const chunks = await host.run({ messages: [system('S'), prompt('P')] })
      expect(textOf(chunks)).toBe('FROM-OLLAMA')
      expect(host.wire.calls.map(c => c.route)).toEqual(['go', 'ollama'])
      expect(host.router.finished.map(entry => [entry.route, entry.result.state, entry.result.retryMs])).toEqual([
        ['go', 'refused', 3000], ['ollama', 'ok', undefined],
      ])
      // Only the answering route's usage reaches the consumer, once, right before the finish.
      expect(chunks.filter(chunk => chunk.type === 'usage')).toHaveLength(1)
      expect(chunks.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } })
    } finally {
      await host.close()
    }
  })

  it('a connection that never opened hands over', async () => {
    const host = await adapterHost((c, i) => i === 0 ? refusedConnection() : text(c.body.model, 'FROM-OLLAMA'), twoRoutes())
    try {
      expect(textOf(await host.run({ messages: [prompt('P')] }))).toBe('FROM-OLLAMA')
      expect(states(host.router)).toEqual([['go', 'refused'], ['ollama', 'ok']])
    } finally {
      await host.close()
    }
  })

  // 0.2.24: the two-send bound now holds whenever a send was not to a known subscription line (these leases name no
  // billing). Subscription-only chains try every line (next two cases): one failed step stops an unattended task.



  // lite/a: a 5xx, a 408 or a drop before any delta now go to another line (rule 2); only a committed send stays unknown.
  it.each([
    ['usage without output, then a drop', (model: string) => broken(model, [{ delta: {} }], { prompt: 40, completion: 0 })],
  ])('%s: unknown, never handed over or resent', async (_name, first) => {
    const host = await adapterHost((c, i) => i === 0 ? first(c.body.model) : text(c.body.model, 'MUST-NOT-HAPPEN'), twoRoutes())
    try {
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(finishOf(chunks)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
      expect(host.wire.calls).toHaveLength(1)
      expect(states(host.router)).toEqual([['go', 'unknown']])
    } finally {
      await host.close()
    }
  })

  it('output followed by a drop keeps the output, ends unknown and sends nothing more', async () => {
    const host = await adapterHost((c, i) => i === 0
      ? broken(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }])
      : text(c.body.model, 'MUST-NOT-HAPPEN'), twoRoutes())
    try {
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(textOf(chunks)).toBe('PARTIAL')
      expect(failureOf(chunks)).toMatchObject({ code: LIVE_CODES.BROKEN })
      expect(host.wire.calls).toHaveLength(1)
      expect(states(host.router)).toEqual([['go', 'unknown']])
    } finally {
      await host.close()
    }
  })

  it.each([
    ['subscription', 'go', 'subscription' as const, LIVE_CODES.BROKEN],
    // lite/a: the official line's broken answer is redone too (on another line: the redo excludes it).
    ['official balance', 'deepseek-api', 'payg' as const, LIVE_CODES.BROKEN],
  ])('a %s answer that breaks off: marked for the host to redo', async (_name, route, billing, code) => {
    const router = new FakeRouter(() => ({
      route, billing,
      ...billing === 'payg' ? { endpointId: 'ds-1', provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1', paidApproved: true } : {},
    }))
    const host = await adapterHost(c => broken(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }]), router)
    try {
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(textOf(chunks)).toBe('PARTIAL')
      expect(failureOf(chunks)).toMatchObject({ code })
      expect(host.wire.calls).toHaveLength(1)
    } finally {
      await host.close()
    }
  })

  it('a handover projects the history again for the new route: Go private state reaches Go only', async () => {
    const host = await adapterHost((c, i) => i === 0 ? status(429) : text(c.body.model, 'FROM-OLLAMA'), twoRoutes())
    try {
      const history = [...chain(), live('go', [reasoning('F02-GO-DONE'), { type: 'text', text: 'DONE' }], { responseId: SECRET }), prompt('NEXT')]
      expect(textOf(await host.run({ messages: history }))).toBe('FROM-OLLAMA')
      const [goCall, ollamaCall] = host.observed.physical
      expect(JSON.stringify(goCall!.messages)).toContain(SECRET)
      expect(JSON.stringify(ollamaCall!.messages)).not.toContain(SECRET)
      expect(JSON.stringify(host.wire.calls[1]!.body)).not.toMatch(/F02-GO-THINKING|F02-GO-DONE/)
      expect(transcript(ollamaCall!.messages)).toEqual(transcript(history))
    } finally {
      await host.close()
    }
  })

  it('a completion without content was still processed: unknown, never resent', async () => {
    const host = await adapterHost((c, i) => i === 0 ? sse(c.body.model, [{ delta: {}, finish: 'stop' }]) : text(c.body.model, 'MUST-NOT-HAPPEN'), twoRoutes())
    try {
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(failureOf(chunks)).toMatchObject({ code: LIVE_CODES.BROKEN })
      expect(host.wire.calls).toHaveLength(1)
      expect(states(host.router)).toEqual([['go', 'unknown']])
    } finally {
      await host.close()
    }
  })

  it('cancelling mid-stream returns the lease cancelled and sends nothing more', async () => {
    const host = await adapterHost((c, i) => i === 0
      ? held(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }])
      : text(c.body.model, 'MUST-NOT-HAPPEN'), twoRoutes())
    try {
      const controller = new AbortController()
      const chunks: StreamChunk[] = []
      const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('f02-session'), messages: [prompt('P')], signal: controller.signal }
      for await (const chunk of host.ctx.llm.stream(request)) {
        chunks.push(chunk)
        if (chunk.type === 'text-delta') controller.abort(new Error('F02 cancel'))
      }
      expect(textOf(chunks)).toBe('PARTIAL')
      expect(finishOf(chunks)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
      expect(host.wire.calls).toHaveLength(1)
      expect(states(host.router)).toEqual([['go', 'cancelled']])
    } finally {
      await host.close()
    }
  })

  it('a 429 on a pinned chain drops the pin on handover so another healthy route can continue with tool calls intact', async () => {
    const router = new FakeRouter(FakeRouter.honoring('ollama'))
    const host = await adapterHost((c, i) => i === 0 ? status(429) : text(c.body.model, 'HANDED-OVER'), router)
    try {
      const chunks = await host.run({ messages: [...chain(), runtimeContext('ctx')] })
      expect(textOf(chunks)).toBe('HANDED-OVER')
      expect(router.calls.map(entry => entry.required)).toEqual([GO.provider, undefined])
      expect(host.wire.calls.map(c => c.route)).toEqual(['go', 'ollama'])
      expect(assistantOf(host.wire.calls[0]!.body.messages)).toMatchObject({ reasoning_content: 'F02-GO-THINKING' })
      // Handover route keeps tool_calls and tool_call_id verbatim, never receives Go private replay state or reasoning
      expect(assistantOf(host.wire.calls[1]!.body.messages)).toMatchObject({ tool_calls: [{ id: 'call_f02_go' }] })
      expect(JSON.stringify(host.observed.physical[1]!.messages)).not.toContain(SECRET)
      expect(JSON.stringify(host.wire.calls[1]!.body)).not.toContain('F02-GO-THINKING')
    } finally {
      await host.close()
    }
  })
})

describe('the physical send gate', () => {
  it('Go gets the opaque session token; Ollama gets no session header', async () => {
    const router = new FakeRouter((_c, index) => ({ route: index === 0 ? 'go' : 'ollama' }))
    const host = await adapterHost(c => text(c.body.model), router)
    try {
      await host.run({ messages: [prompt('P')] })
      await host.run({ messages: [prompt('Q')] })
      expect(host.wire.calls.map(c => [c.route, c.headers[SESSION_HEADER]])).toEqual([
        ['go', sessionToken('f02-session')], ['ollama', undefined],
      ])
      expect(JSON.stringify(host.wire.calls.map(c => c.headers))).not.toContain('f02-session')
    } finally {
      await host.close()
    }
  })

  it('a withdrawn lease (admit false) is returned unsent and handed over without any wire request', async () => {
    const router = new FakeRouter((_c, index) => index === 0 ? { route: 'go', admit: () => false } : { route: 'ollama' })
    const host = await adapterHost(c => text(c.body.model, 'FROM-OLLAMA'), router)
    try {
      expect(textOf(await host.run({ messages: [prompt('P')] }))).toBe('FROM-OLLAMA')
      expect(host.wire.calls.map(c => c.route)).toEqual(['ollama'])
      expect(states(router)).toEqual([['go', 'unsent'], ['ollama', 'ok']])
    } finally {
      await host.close()
    }
  })

  it.each([
    ['an unapproved lease endpoint', { route: 'go' as const, baseURL: 'https://opencode.ai/zen/v1' }],
    // lite/a: a gate refusal of a misconfigured line now rests that line and the step tries another (rule 5), so that row left.
    ['the official pay-as-you-go route', { route: 'go' as const, provider: 'deepseek' }],
  ])('%s: refused, returned unsent, nothing on the wire', async (_name, grant) => {
    const host = await adapterHost(c => text(c.body.model), new FakeRouter(() => grant))
    try {
      expect(failureOf(await host.run({ messages: [prompt('P')] }))?.code).toMatch(/SMART_FLASH_LIVE_ENDPOINT|REQUEST_HEADERS/)
      expect(host.wire.calls).toEqual([])
      expect(states(host.router).every(([, state]) => state === 'unsent')).toBe(true)
    } finally {
      await host.close()
    }
  })

  it('a middleware that re-dispatches a failed physical request cannot send it twice, and the first send stays unknown', async () => {
    const host = await adapterHost(() => status(500), new FakeRouter(() => ({ route: 'go' })))
    try {
      // A naive retry layer below the logical route: on an error finish it dispatches the same request once more.
      const retried = new WeakSet<GenerateOptions>()
      host.ctx.on('llm/stream', (options, next) => {
        if (options.provider !== GO.provider || retried.has(options)) return next()
        return (async function* () {
          for await (const chunk of next()) {
            if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
              retried.add(options)
              yield* host.ctx.llm.stream(options)
              return
            }
            yield chunk
          }
        })()
      })
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(host.wire.calls).toHaveLength(1)
      expect(failureOf(chunks)).toMatchObject({ code: LIVE_CODES.UNVERIFIED })
      expect(states(host.router)).toEqual([['go', 'unknown']])
    } finally {
      await host.close()
    }
  })
})

describe('a resend after the attempt ended never reaches the wire', () => {
  /** Drain one stream, returning its last chunk. */
  const drain = async (stream: AsyncIterable<StreamChunk>) => {
    let last: StreamChunk | undefined
    for await (const chunk of stream) last = chunk
    return last
  }
  // The minted request carries the attempt's signal, which dies with the logical call: resending it as is
  // ends aborted before any byte. A copy with a fresh signal must be stopped by the gate itself.
  const variants: [string, (options: GenerateOptions) => GenerateOptions, boolean][] = [
    ['the same request, later, in the attempt context', options => options, true],
    ['a copy of the request, later, in the attempt context', options => ({ ...options }), true],
    ['the same request, later, from a timer outside the attempt context', options => options, false],
    ['a copy with a fresh signal, later, in the attempt context', options => ({ ...options, signal: new AbortController().signal }), true],
  ]
  it.each(variants)('%s', async (_name, resend, inContext) => {
    // lite/a: a 400 (the request's own fault) ends the step with no legitimate resend; a 5xx now goes to another line.
    const host = await adapterHost(() => status(400), new FakeRouter(() => ({ route: 'go' })))
    try {
      const late: Promise<StreamChunk | undefined>[] = []
      const outside: (() => void)[] = []
      // A deferred retry layer below the logical route: passes the failure on, then sends again later.
      host.ctx.on('llm/stream', (options, next) => {
        if (options.provider !== GO.provider) return next()
        return (async function* () {
          for await (const chunk of next()) {
            if (chunk.type === 'finish' && chunk.reason.kind === 'error' && late.length === 0) {
              const again = () => { late.push(drain(host.ctx.llm.stream(resend(options)))) }
              if (inContext) setTimeout(again, 0)
              else outside.push(again)
            }
            yield chunk
          }
        })()
      })
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(failureOf(chunks)).toMatchObject({ status: 400 })
      expect(states(host.router)).toEqual([['go', 'refused']])
      // The attempt is over; now the retry layer fires.
      await new Promise(resolve => setTimeout(resolve, 10))
      for (const fire of outside) await new Promise<void>(resolve => setTimeout(() => { fire(); resolve() }, 0))
      const [lateFinish] = await Promise.all(late)
      expect(late).toHaveLength(1)
      expect(lateFinish).toMatchObject({ type: 'finish', reason: { kind: expect.stringMatching(/^(error|aborted)$/) } })
      expect(host.wire.calls).toHaveLength(1)
      expect(host.router.calls).toHaveLength(1)
    } finally {
      await host.close()
    }
  })
})

/** A route served by an adapter that never runs pi-ai's header waterfall: it bypasses the gate. */
class BypassAdapter extends LlmAdapter {
  constructor(private readonly reply: () => StreamChunk[]) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 200_000 } })
  }
  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.reply()
  }
}

describe('a route that answers without passing the gate', () => {
  const ALIAS = 'f02-alias-go'
  const cases: [string, StreamChunk[]][] = [
    ['with output', [
      { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'LEAK' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]],
    ['with a completed answer and nothing streamed', [{ type: 'finish', reason: { kind: 'stop' } }]],
    ['with an HTTP refusal', [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429', status: 429 } } }]],
    ['with an HTTP server error', [{ type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '500', status: 500 } } }]],
  ]
  it.each(cases)('%s: flagged unverified, settled unknown, nothing forwarded, never handed over', async (_name, reply) => {
    const router = new FakeRouter((_c, index) => index === 0 ? { route: 'go', provider: ALIAS } : { route: 'ollama' })
    const host = await adapterHost(c => text(c.body.model, 'MUST-NOT-HAPPEN'), router)
    try {
      host.ctx.llm.registerAdapter([ALIAS], new BypassAdapter(() => reply))
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(failureOf(chunks)).toMatchObject({ code: LIVE_CODES.UNVERIFIED })
      expect(chunks).toHaveLength(1)
      expect(states(router)).toEqual([['go', 'unknown']])
      expect(router.calls).toHaveLength(1)
      expect(host.wire.calls).toEqual([])
    } finally {
      await host.close()
    }
  })
})

// 0.2.24: the host may redo a step twice, but only for BROKEN (a subscription answer that broke off). Every other failure
// still reaches the user at once: handover before output stays with the adapter, and nothing is billed twice.
it('the logical route itself never reaches a transport; the host redoes only a broken subscription answer', async () => {
  const host = await adapterHost(c => text(c.body.model))
  try {
    const policy = { mode: 'normal', maxRetries: 2, retryableCodes: [LIVE_CODES.BROKEN] }
    expect(host.ctx.llm.providerRetryPolicy(LIVE_PROVIDER)).toMatchObject(policy)
    const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    expect(prepared.retryPolicy).toMatchObject(policy)
  } finally {
    await host.close()
  }
})
