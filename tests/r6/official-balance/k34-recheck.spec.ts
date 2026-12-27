/** K3/K4 recheck (school lead, 12-19 07:xx): same root cause as M1, probed on the merged stage tree. Fixture copied from messages-billing.spec.ts.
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
import { broken as goBroken, FakeRouter, GO, text, type Plan } from '../history/fixture.ts'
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

const auxToGo: Plan = call =>
  call.purpose !== undefined || call.options?.subscriptionOnly === true ? { route: 'go' } : official()
const brokenMidway = () => textThenInBandError('half', 'overloaded_error', 'Overloaded')

describe('RC1 same root as M1: any auxiliary answered between the break and the redo keeps the step off the official line', () => {
  it.each(['compaction', 'auto-review', 'session-title'])('%s', async purpose => {
    const host = await makeHost({ plan: auxToGo, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(await host.run({ messages: [prompt('TEST_ONLY aux')], purpose: purpose as never }))).toBe('FROM-GO')
      expect(textOf(await host.run({ messages }))).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })
})

describe('RC2 the redo is handed an official lease anyway (router ignores subscriptionOnly)', () => {
  it('the header gate refuses it before fetch, GO answers, one official send in all', async () => {
    const plan: Plan = (call, index) => call.purpose !== undefined ? { route: 'go' } : index <= 1 ? official() : { route: 'go' }
    const host = await makeHost({ plan, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await host.run({ messages })
      expect(textOf(redo)).toBe('FROM-GO')
      expect(kindOf(redo)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(1)
      // A header refusal before fetch: the lease is told `refused` (the line rests, DESIGN §3.5), never `billing`, so the
      // official switch is not touched by a refusal that sent nothing.
      expect(host.router.finished[1]).toMatchObject({ endpointId: 'official-1', result: { state: 'refused' } })
      expect((host.router.finished[1] as { result: { reason?: string } }).result.reason).not.toBe('billing')
      console.log('RC2 finished[1] =', JSON.stringify(host.router.finished[1]))
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })
  it('with a title answered in between as well', async () => {
    let mains = 0
    const plan: Plan = call => call.purpose !== undefined ? { route: 'go' } : mains++ <= 1 ? official() : { route: 'go' }
    const host = await makeHost({ plan, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(await host.run({ messages: [prompt('TEST_ONLY title')], purpose: 'session-title' as never }))).toBe('FROM-GO')
      expect(textOf(await host.run({ messages }))).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })
})

describe('RC3 sticky: the redo breaks again on a subscription, the second redo still never pays', () => {
  it('official breaks, GO redo breaks, a disobedient router offers official for the second redo: refused, GO answers', async () => {
    let mains = 0
    let goCalls = 0
    const plan: Plan = () => {
      const i = mains++
      return i === 0 || i === 2 ? official() : { route: 'go' }
    }
    const host = await makeHost({
      plan,
      reply: brokenMidway,
      goReply: call => goCalls++ === 0
        ? goBroken(String(call.body['model'] ?? GO.model), [{ delta: { role: 'assistant', content: 'half' } }])
        : text(String(call.body['model'] ?? GO.model), 'FROM-GO'),
    })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(await host.run({ messages }))).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })
})
