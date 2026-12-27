/** K4 · official-balance billing judgment and no images on the Messages line (with LEAD-DECISIONS 1 applied).
 * Same offline assembly as messages-gate.spec.ts: real Cordis Context + LlmRuntime + PiAi, K2 doubles, real MessagesGate. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate,
} from '../../../subscription/account-line.ts'
import { lineEffort } from '../../../subscription/flash-model.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { FakeRouter, GO, text, type Plan } from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesInBandError, messagesText, wireCounter,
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

function official(endpointId = 'official-1') {
  return {
    route: 'deepseek-api' as const,
    endpointId,
    provider: ACCOUNT_PROVIDER,
    model: ACCOUNT_MODEL,
    baseURL: ACCOUNT_URL,
    billing: 'payg' as const,
    paidApproved: true as const,
    admit: () => true,
  }
}

const officialThenGo: Plan = (_call, index) => index === 0 ? official() : { route: 'go' }

function textThenInBandError(text: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_billing', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'error', error: { type, message: errorMessage } },
  ]
  const body = events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

interface HostOptions {
  plan: Plan
  reply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  goReply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  withAttachments?: boolean
}

async function makeHost(options: HostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'k34-billing-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('K4 fixture: unexpected credential reference ' + name)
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
    if (wire.refused.length > 0) throw new Error('K4 fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } },
    })
    const extFiber = ctx.plugin(FakeExtensionRegistry)
    await extFiber
    const router = new FakeRouter(options.plan)
    const double = new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    if (options.withAttachments === true) ctx.provide('attachments', {})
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
        sessionId: extra.sessionId ?? SessionId('k34-billing-session'),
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

describe('K4 official Messages billing and images', () => {
  it('1 HTTP 402: official lease refused/billing, this step hands over to GO, official fetch 1', async () => {
    const host = await makeHost({
      plan: officialThenGo,
      reply: () => messagesError(402, 'Insufficient Balance'),
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', result: { state: 'refused', reason: 'billing' } })
      expect(host.router.finished[1]).toMatchObject({ route: 'go', result: { state: 'ok' } })
    } finally { await host.close() }
  })

  it('2 in-band ACCOUNT_QUOTA without status: billing, hands over to GO', async () => {
    for (const message of ['Insufficient Balance', 'Quota exhausted']) {
      const host = await makeHost({
        plan: officialThenGo,
        reply: () => messagesInBandError('invalid_request_error', message),
      })
      try {
        const chunks = await host.run()
        expect(kindOf(chunks)).toBe('stop')
        expect(textOf(chunks)).toBe('FROM-GO')
        expect(messagesFetches(host.wire)).toBe(1)
        expect(host.router.finished[0]).toMatchObject({
          endpointId: 'official-1', result: { state: 'refused', reason: 'billing' },
        })
        expect(host.router.finished[1]).toMatchObject({ route: 'go', result: { state: 'ok' } })
      } finally { await host.close() }
    }
  })

  it('3 ACCOUNT_QUOTA with status 429: billing, hands over to GO', async () => {
    const host = await makeHost({
      plan: officialThenGo,
      reply: () => messagesError(429, 'Quota exhausted'),
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.router.finished[0]).toMatchObject({
        endpointId: 'official-1', result: { state: 'refused', reason: 'billing' },
      })
      expect(host.router.finished[1]).toMatchObject({ route: 'go', result: { state: 'ok' } })
    } finally { await host.close() }
  })

  it('4 in-band balance error after output began: refused/billing, step ends with error, no second official fetch', async () => {
    const host = await makeHost({
      plan: officialThenGo,
      reply: () => textThenInBandError('partial answer', 'invalid_request_error', 'Insufficient Balance'),
    })
    try {
      const chunks = await host.run()
      expect(textOf(chunks)).toBe('partial answer')
      expect(kindOf(chunks)).toBe('error')
      expect(failure(chunks)).toBeDefined()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.wire.fetches).toHaveLength(1)
      expect(host.router.calls).toHaveLength(1)
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({
        endpointId: 'official-1', result: { state: 'refused', reason: 'billing' },
      })
    } finally { await host.close() }
  })

  it('5 subscription GO 429 quota: reason stays quota (unchanged)', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? { route: 'go' } : new Error('TEST_ONLY_no_more_leases'),
      goReply: () => Response.json(
        { error: { type: 'quota_exceeded', message: 'Quota exhausted for this month' } },
        { status: 429 },
      ),
    })
    try {
      await host.run()
      expect(messagesFetches(host.wire)).toBe(0)
      expect(host.wire.others).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ route: 'go', result: { state: 'refused', reason: 'quota' } })
    } finally { await host.close() }
  })

  it('6 thinking levels on official Messages: explicit user choice passed through, default Max, auxiliary off (LEAD-DECISIONS 1)', async () => {
    const host = await makeHost({
      plan: () => official(),
      reply: () => messagesText('THINK-OK'),
    })
    try {
      const cases: { label: string; extra: Partial<GenerateOptions>; enabled: boolean; effort?: string }[] = [
        { label: 'default', extra: {}, enabled: true, effort: 'max' },
        { label: 'low', extra: { reasoningEffort: 'low' as never }, enabled: true, effort: 'low' },
        { label: 'high', extra: { reasoningEffort: 'high' as never }, enabled: true, effort: 'high' },
        { label: 'max', extra: { reasoningEffort: 'max' as never }, enabled: true, effort: 'max' },
        { label: 'off', extra: { reasoningEffort: 'off' as never }, enabled: false },
      ]
      for (const one of cases) {
        const chunks = await host.run(one.extra)
        expect(kindOf(chunks), one.label).toBe('stop')
        const request = host.wire.messages.at(-1)!
        expect(request.body['thinking'], one.label).toEqual({ type: one.enabled ? 'enabled' : 'disabled' })
        if (one.effort === undefined) expect(request.body['output_config'], one.label).toBeUndefined()
        else expect(request.body['output_config'], one.label).toEqual({ effort: one.effort })
      }
      expect(host.wire.messages).toHaveLength(cases.length)
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('7 unseen image in history: official Messages body has 0 image blocks and uses a text placeholder', async () => {
    const host = await makeHost({
      plan: () => official(),
      reply: () => messagesText('IMAGE-NOTE-ONLY'),
      withAttachments: true,
    })
    try {
      const imageBlock = {
        type: 'image',
        attachment: {
          attachmentId: 'sha256:TEST_ONLY_image', mediaType: 'image/png', bytes: 64,
          width: 10, height: 10, name: 'TEST_ONLY.png',
        },
      }
      const message = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'TEST_ONLY describe' }, imageBlock as never],
      })
      const chunks = await host.run({ messages: [message] })
      expect(kindOf(chunks)).toBe('stop')
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.imagesSent).toBe(0)
      const content = (host.wire.messages[0]!.body['messages'] as { content: { type: string; text?: string }[] }[])
        .flatMap(entry => entry.content)
      expect(content.some(block => block.type === 'image')).toBe(false)
      expect(content.some(block => block.type === 'text' && (block.text ?? '').length > 0)).toBe(true)
    } finally { await host.close() }
  })

  it('8 pi-ai official line lineEffort: unchanged (no level or note only)', () => {
    expect(lineEffort(undefined, ['off', 'low', 'high', 'max'], false, true)).toEqual({})
    expect(lineEffort('max', ['off', 'low', 'high', 'max'], false, true))
      .toEqual({ note: '思考：不指定强度（这条线路按用量扣费，免得多扣钱）' })
  })
})

/** A router that obeys the step: the official line, unless the step says subscriptions only (titles never pay: lines.ts). */
const obeying: Plan = call =>
  call.purpose === 'session-title' || call.options?.subscriptionOnly === true ? { route: 'go' } : official()
const brokenMidway = () => textThenInBandError('half', 'overloaded_error', 'Overloaded')

describe('M1 one step never pays twice (S2-c)', () => {
  it('control: the official answer breaks midway, DSH redoes the step: the redo stays on subscriptions', async () => {
    const host = await makeHost({ plan: obeying, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(await host.run({ messages }))).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })
  it('a title of the same conversation answered between the break and the redo does not bring the official line back', async () => {
    const host = await makeHost({ plan: obeying, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(await host.run({ messages: [prompt('TEST_ONLY title')], purpose: 'session-title' as never }))).toBe('FROM-GO')
      await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })
})

describe('M2 LEAD-DECISIONS 7, second line of defence (index.ts keeps compaction on subscriptions)', () => {
  it('a compaction handed an official lease all the same sends nothing', async () => {
    const host = await makeHost({ plan: () => official() })
    try {
      await host.run({ purpose: 'compaction' as never })
      expect(messagesFetches(host.wire)).toBe(0)
    } finally { await host.close() }
  })
})

describe('M3 LEAD-DECISIONS 8: a level Messages does not have goes to the nearest one above', () => {
  it.each([['minimal', 'low'], ['medium', 'high'], ['xhigh', 'max']])('%s becomes %s', async (asked, want) => {
    const host = await makeHost({ plan: () => official(), reply: () => messagesText('THINK-OK') })
    try {
      const chunks = await host.run({ reasoningEffort: asked as never })
      expect(kindOf(chunks)).toBe('stop')
      expect(host.wire.messages[0]!.body['output_config']).toEqual({ effort: want })
    } finally { await host.close() }
  })
})
