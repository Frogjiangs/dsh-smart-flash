/** K3 · Messages-line send gate and "send only once" (with LEAD-DECISIONS 1 applied to the thinking level).
 * Offline only: real Cordis Context + LlmRuntime + PiAi, K2's FakeExtensionRegistry / MessagesDouble / wireCounter,
 * a real MessagesGate passed through installLiveAdapter's hooks, and fixture's scripted FakeRouter. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, GATE_HEADER, MessagesGate,
} from '../../../subscription/account-line.ts'
import { OFFICIAL_PROVIDERS } from '../../../subscription/send.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { FakeRouter, GO, text, type Plan } from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from './messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = `${GO.baseURL}/chat/completions`
const GO_KEY_ENV = 'TEST_ONLY_K34_GO_KEY'
const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
const prompt = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text: value }],
})
const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const kindOf = (chunks: readonly StreamChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.kind : undefined
}
const failure = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted')
    ? last.reason.failure
    : undefined
}
const messagesFetches = (wire: WireCounter): number => wire.fetches.filter(url => url === MESSAGES_URL).length

class FakeSessionLog extends Service {
  exclusions: (() => boolean)[] = []
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion(fn: () => boolean): void { this.exclusions.push(fn) }
}

function official(endpointId = 'official-1', admit: () => boolean = () => true) {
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

interface HostOptions {
  plan: Plan
  reply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  goReply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  noHooks?: boolean
  withLog?: boolean
}

async function makeHost(options: HostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'k34-gate-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('K3 fixture: unexpected credential reference ' + name)
    },
  })
  const wire = wireCounter({
    reply: options.reply,
    allow: {
      [GO_WIRE]: options.goReply ?? ((call: WireCallRecord) => text(String(call.body['model'] ?? GO.model), 'FROM-GO')),
    },
  })
  wire.install()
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
    if (wire.refused.length > 0) throw new Error('K3 fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } },
    })
    if (options.withLog === true) await ctx.plugin(FakeSessionLog)
    if (options.noHooks !== true) await ctx.plugin(FakeExtensionRegistry)
    const router = new FakeRouter(options.plan)
    const double = new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    const brokenCalls: string[] = []
    const originalBroken = gate.broken.bind(gate)
    gate.broken = (why: string) => { brokenCalls.push(why); originalBroken(why) }
    await ctx.plugin({
      name: 'k34-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: gate }),
    })
    await settle()
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...extra,
        sessionId: extra.sessionId ?? SessionId('k34-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    return { ctx, router, wire, double, gate, brokenCalls, run, close }
  } catch (error) {
    await close()
    throw error
  }
}

describe('K3 Messages send gate', () => {
  it('1 normal send: one fetch, lease ok, text finishes, body carries an explicit thinking level', async () => {
    const host = await makeHost({ plan: () => official() })
    try {
      expect(host.gate.armed()).toBe(true)
      expect(OFFICIAL_PROVIDERS.has(ACCOUNT_PROVIDER)).toBe(true)
      const chunks = await host.run()
      expect(textOf(chunks)).toBe('double answer')
      expect(kindOf(chunks)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      const body = host.wire.messages[0]!.body
      expect(body['model']).toBe(ACCOUNT_MODEL)
      expect(body['thinking']).toEqual({ type: 'enabled' })
      // LEAD-DECISIONS 1: the user's own level is passed through; a main request with none defaults to Max (not high).
      expect(body['output_config']).toEqual({ effort: 'max' })
      expect(host.router.finished.map(entry => [entry.route, entry.result.state])).toEqual([['deepseek-api', 'ok']])
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('2 admit false between prepare and header: 0 fetches, lease unsent, GO answers, outcome is not aborted', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official('official-1', () => false) : { route: 'go' },
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(0)
      expect(host.wire.messages).toHaveLength(0)
      expect(host.wire.others).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
      expect(host.router.finished[1]).toMatchObject({ route: 'go', result: { state: 'ok' } })
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('3 fileRetryOnce: the retry is refused by hook A before fetch; official fetch count stays 1', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      double: { fileRetryOnce: true },
      reply: () => messagesError(500, 'TEST_ONLY upstream 500'),
    })
    try {
      const chunks = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.requests).toHaveLength(1)
      const fact = failure(chunks)
      expect(fact?.code).toBe('REQUEST_EXTENSION')
      expect(fact?.message).toContain('collides with the base request')
    } finally { await host.close() }
  })

  it('4 gate not armed (a DSH without the request hooks): 0 fetches, prepareCall never called, refusal is SMART_FLASH_LIVE_ENDPOINT', async () => {
    const host = await makeHost({ plan: () => official(), noHooks: true })
    try {
      expect(host.gate.armed()).toBe(false)
      const chunks = await host.run()
      expect(host.wire.fetches).toEqual([])
      expect(host.double.prepareCalls).toBe(0)
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
      expect(host.router.finished[0]!.result.state).toBe('unsent')
    } finally { await host.close() }
  })

  it('4b gate disarmed during prepareCall: the second armed() check refuses before stream, 0 fetches', async () => {
    const host = await makeHost({ plan: () => official() })
    try {
      const original = host.double.prepareCall.bind(host.double)
      host.double.prepareCall = async (provider: string, model: string, signal?: AbortSignal) => {
        host.gate.broken('TEST_ONLY gate unloaded during prepareCall')
        return original(provider, model, signal)
      }
      const chunks = await host.run()
      expect(host.wire.fetches).toEqual([])
      expect(host.wire.messages).toHaveLength(0)
      expect(host.double.prepareCalls).toBe(1)
      expect(host.double.requests).toEqual([])
      expect(host.gate.armed()).toBe(false)
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
      expect(host.router.finished[0]!.result.state).toBe('unsent')
      expect(host.brokenCalls).toContain('TEST_ONLY gate unloaded during prepareCall')
    } finally { await host.close() }
  })

  it('4c an already-approved step finishes after the switch turns off (LEAD-DECISIONS 4)', async () => {
    const release = Promise.withResolvers<void>()
    const encoder = new TextEncoder()
    const frame = (event: Record<string, unknown>): Uint8Array =>
      encoder.encode(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`)
    const initial = [
      {
        type: 'message_start',
        message: {
          id: 'msg_test_only_inflight', type: 'message', role: 'assistant', model: 'deepseek-flash',
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'INFLIGHT' } },
    ].map(frame)
    const rest = [
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ].map(frame)
    let i = 0
    let j = 0
    let waited = false
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i < initial.length) { controller.enqueue(initial[i++]!); return }
        if (!waited) { waited = true; await release.promise }
        if (j < rest.length) { controller.enqueue(rest[j++]!); return }
        controller.close()
      },
    }, { highWaterMark: 0 })
    const reply = () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    let adminOk = true
    const host = await makeHost({
      plan: () => official('official-1', () => adminOk),
      reply,
    })
    try {
      const request = {
        provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('k34-inflight-session'),
        messages: [prompt('TEST_ONLY in-flight question')],
      } as GenerateOptions
      const iterator = host.ctx.llm.stream(request)[Symbol.asyncIterator]()
      const chunks: StreamChunk[] = []
      let got = ''
      while (got !== 'INFLIGHT') {
        const step = await iterator.next()
        if (step.done === true) break
        chunks.push(step.value)
        if (step.value.type === 'text-delta') got += step.value.text
      }
      expect(got).toBe('INFLIGHT')
      adminOk = false // the user turns the official switch off while the answer is still coming
      release.resolve()
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        chunks.push(step.value)
      }
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('INFLIGHT')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', result: { state: 'ok' } })
    } finally { await host.close() }
  })

  it('5 wrong host: hook A refuses before fetch; 0 fetches', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      double: { baseURL: 'https://evil.example/anthropic' },
    })
    try {
      const chunks = await host.run()
      expect(host.wire.fetches).toEqual([])
      expect(messagesFetches(host.wire)).toBe(0)
      expect(host.double.requests).toEqual([])
      const fact = failure(chunks)
      expect(fact?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
      expect(fact?.message).toContain('another host')
    } finally { await host.close() }
  })

  it('6 body tampering: max_tokens changed, stream removed, or thinking changed from approved off, is refused by hook A with 0 fetches', async () => {
    const maxHost = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      double: { mutateBody: body => { body['max_tokens'] = 999_999 } },
    })
    try {
      const chunks = await maxHost.run()
      expect(maxHost.wire.fetches).toEqual([])
      expect(maxHost.double.requests).toEqual([])
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_CAPABILITY')
      expect(failure(chunks)?.message).toContain('differs from the approved one')
    } finally { await maxHost.close() }

    const streamHost = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      double: { mutateBody: body => { delete body['stream'] } },
    })
    try {
      const chunks = await streamHost.run()
      expect(streamHost.wire.fetches).toEqual([])
      expect(streamHost.double.requests).toEqual([])
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_CAPABILITY')
      expect(failure(chunks)?.message).toContain('differs from the approved one')
    } finally { await streamHost.close() }

    let seenThinking: unknown
    const thinkHost = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      double: {
        mutateBody: body => {
          seenThinking = (body['thinking'] as { type?: unknown } | undefined)?.type
          body['thinking'] = { type: 'enabled' }
        },
      },
    })
    try {
      const chunks = await thinkHost.run({ reasoningEffort: 'off' as never })
      expect(thinkHost.wire.fetches).toEqual([])
      expect(thinkHost.double.requests).toEqual([])
      expect(seenThinking).toBe('disabled')
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_CAPABILITY')
      expect(failure(chunks)?.message).toContain('thinking level differs')
    } finally { await thinkHost.close() }
  })

  it('7 the user\'s own DeepSeek Account conversation is untouched: 1 fetch, no gate header, original model', async () => {
    const host = await makeHost({ plan: () => ({ route: 'go' }) })
    try {
      const call = await host.ctx.llm.prepareCall({ provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL })
      const chunks: StreamChunk[] = []
      for await (const chunk of call.stream({
        ...call.config,
        sessionId: SessionId('user-own-session'),
        messages: [prompt('TEST_ONLY user own chat')],
      })) chunks.push(chunk)
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.wire.messages[0]!.headers[GATE_HEADER]).toBeUndefined()
      expect(host.wire.messages[0]!.body['model']).toBe(ACCOUNT_MODEL)
      expect(textOf(chunks)).toBe('double answer')
      expect(kindOf(chunks)).toBe('stop')
      expect(host.router.calls).toEqual([])
    } finally { await host.close() }
  })

  it('8 user stop before sending: 0 fetches, aborted outcome, no handover', async () => {
    const ac = new AbortController()
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : { route: 'go' },
      double: { mutateBody: () => { ac.abort(new Error('TEST_ONLY user stop')) } },
    })
    try {
      const chunks = await host.run({ signal: ac.signal })
      expect(host.wire.fetches).toEqual([])
      expect(messagesFetches(host.wire)).toBe(0)
      expect(kindOf(chunks)).toBe('aborted')
      expect(host.router.calls).toHaveLength(1)
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]!.result.state).toBe('unsent')
    } finally { await host.close() }
  })

  it('9 skipExtensions: first send leaks once, is cut and marked UNVERIFIED, gate disarms; second official lease sends 0', async () => {
    const host = await makeHost({
      plan: () => official(),
      double: { skipExtensions: true },
    })
    try {
      expect(host.gate.armed()).toBe(true)
      const first = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_UNVERIFIED')
      expect(host.gate.armed()).toBe(false)
      expect(host.brokenCalls.length).toBeGreaterThanOrEqual(1)
      const second = await host.run()
      expect(failure(second)?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.prepareCalls).toBe(1)
      expect(host.router.finished.map(entry => entry.result.state)).toEqual(['unknown', 'unsent'])
    } finally { await host.close() }
  })

  it('10 session-log exclusion: registered once, true inside our attempt context, false outside', async () => {
    const host = await makeHost({ plan: () => official(), withLog: true })
    try {
      const log = host.ctx.get('sessionLogDeepSeek') as FakeSessionLog
      const registry = host.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
      expect(log.exclusions).toHaveLength(1)
      expect(log.exclusions[0]!()).toBe(false)
      const probeSeen: boolean[] = []
      registry.register('test_only_exclusion_probe', {
        prepare: () => {
          probeSeen.push(log.exclusions[0]!())
          return undefined
        },
      })
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(host.wire.messages).toHaveLength(1)
      expect(probeSeen.length).toBeGreaterThan(0)
      expect(probeSeen.every(value => value === true)).toBe(true)
    } finally { await host.close() }
  })

  it('11 a refusal in case 2 really reaches the request: MessagesGate.broken is called 0 times', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official('official-1', () => false) : { route: 'go' },
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(0)
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('12 paidSent insurance: after an official 500, a misbehaving second official lease sends 0 and GO answers', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official('official-1')
        : index === 1 ? official('official-2') : { route: 'go' },
      reply: () => messagesError(500, 'TEST_ONLY upstream 500'),
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.wire.others).toHaveLength(1)
      expect(host.router.calls).toHaveLength(3)
      expect(host.router.finished.map(entry => [entry.endpointId, entry.result.state])).toEqual([
        ['official-1', 'refused'],
        ['official-2', 'refused'],
        ['go-3', 'ok'],
      ])
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })
})
