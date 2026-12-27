/** Shared offline rigs for the paid-once black-box exams (E1–E14).
 * Each rig is copied from an existing test helper and adapted here; no spec file is imported.
 * Everything is offline: real Cordis + LlmRuntime + PiAi, in-memory fetch bookkeeping only. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate,
} from '../../../subscription/account-line.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import {
  adapterHost, broken, FakeRouter, GO, status, text, WIRE,
  type Plan, type WireReply,
} from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from '../official-balance/messages-double.ts'

export { makeAccountHost } from '../atk032/c/_rig.ts'
export { broken, FakeRouter, GO, sse, status, text, WIRE } from '../history/fixture.ts'
export { messagesError, messagesText } from '../official-balance/messages-double.ts'
export type { Plan, WireReply, WireCallRecord, WireCounter }

export const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
export const GO_WIRE = `${GO.baseURL}/chat/completions`
const GO_KEY_ENV = 'TEST_ONLY_PAID_ONCE_GO_KEY'
const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'

export const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}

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
  throw new Error(`paid-once timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

export const prompt = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text: value }],
})
export const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
export const kindOf = (chunks: readonly StreamChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.kind : undefined
}
export const failure = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted')
    ? last.reason.failure
    : undefined
}
export const messagesFetches = (wire: WireCounter): number => wire.fetches.filter(url => url === MESSAGES_URL).length
/** pi-ai official route (provider deepseek) wire count: host.wire.calls filtered to deepseek-api. */
export const officialPiFetches = (wire: { calls: readonly { url: string }[] }): number =>
  wire.calls.filter(c => c.url === WIRE['deepseek-api']).length

/** Official Messages lease, same shape as messages-billing.spec.ts. */
export function official(endpointId = 'official-1') {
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

/** A router that obeys the step: auxiliary purposes and subscription-only requests get GO, the rest official. */
export const obeying: Plan = call =>
  call.purpose !== undefined || call.options?.subscriptionOnly === true ? { route: 'go' } : official()

/** 200 SSE Messages body that emits `half`, then an in-band error (ends as SMART_FLASH_LIVE_BROKEN). */
export function textThenInBandError(textValue: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_paid_once', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: textValue } },
    { type: 'error', error: { type, message: errorMessage } },
  ]
  const body = events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Official answered halfway then broke (billing spec's brokenMidway). */
export const brokenMidway = (): Response => textThenInBandError('half', 'overloaded_error', 'Overloaded')
/** Official 500 (billing spec's TEST_ONLY error). */
export const official500 = (): Response => messagesError(500, 'TEST_ONLY')
/** GO answered completely. */
export const goText = (call: WireCallRecord): Response =>
  text(String(call.body['model'] ?? GO.model), 'FROM-GO')
/** GO answered halfway then broke. */
export const goBroken = (): Response =>
  broken(GO.model, [{ delta: { role: 'assistant', content: 'half ' } }])
/** GO 500. */
export const go500 = (): Response => status(500)

export interface MessagesHostOptions {
  plan: Plan
  reply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  goReply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  withAttachments?: boolean
}

/** Messages official + GO host, copied from tests/r6/official-balance/messages-billing.spec.ts makeHost.
 * `run` takes sessionId / purpose / signal; `goReply` may return a promise settled later; `emit` is ctx.emit. */
export async function messagesHost(options: MessagesHostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'paid-once-billing-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('paid-once fixture: unexpected credential reference ' + name)
    },
  })
  const wire = wireCounter({
    reply: options.reply,
    allow: {
      [GO_WIRE]: options.goReply ?? ((call: WireCallRecord) => goText(call)),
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
    if (wire.refused.length > 0) throw new Error('paid-once fixture: unexpected fetches ' + wire.refused.join(', '))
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
      name: 'paid-once-live-adapter',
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
        sessionId: extra.sessionId ?? SessionId('paid-once-billing-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    const emit = (name: string, arg?: unknown): unknown =>
      (ctx as unknown as { emit(name: string, arg?: unknown): unknown }).emit(name, arg)
    return { ctx, router, wire, double, gate, brokenCalls, run, emit, close }
  } catch (error) {
    await close()
    throw error
  }
}

/** pi-ai host (tests/r6/history/fixture.ts adapterHost): official goes through provider `deepseek` (pi-ai). */
export async function piHost(router: FakeRouter, reply: WireReply) {
  return adapterHost(reply, router)
}
