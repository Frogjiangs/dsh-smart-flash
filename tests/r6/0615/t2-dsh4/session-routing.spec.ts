import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type GenerateOptions, type LlmCallConfig, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveAcquireHandover, type LiveLease, type LiveRouting } from '../../../../subscription/contracts.ts'
import { DEFAULT_REGISTRY } from '../../../../subscription/channels.ts'
import { isEphemeralAuxSessionId } from '../../../../subscription/dsh-compat.mjs'
import { LIVE_CODES } from '../../../../subscription/failures.ts'
import type { LinesState } from '../../../../subscription/lines-state.ts'
import { resolveSessionRouting } from '../../../../subscription/session-routing.ts'
import { SessionWarmer } from '../../../../subscription/session-warmer.ts'
import { isBackgroundAuxiliary, peekSess, sessOf, setPick } from '../../../../subscription/sessions.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'

const go = { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
const paid = { route: 'deepseek-api', provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
const prompt = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY' }] })
type Stream = (input: GenerateOptions<string>, next?: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>
type HeadersHook = (input: GenerateOptions<string> & { baseURL: string }, headers: Headers, next: () => Headers) => Headers

/** Run the actual step, send and header listeners. Only the host and the physical provider are doubles. */
function adapter(mode: 'subscription' | 'payg' | 'mismatch' | 'busy' | 'hang' = 'subscription') {
  const calls: { id: string; purpose?: string; opts?: LiveAcquireHandover & { allowOfficialFallback?: boolean } }[] = []
  const prepared: LlmCallConfig[] = [], dispatched: GenerateOptions<string>[] = [], sent: string[] = []
  const finished: string[] = [], sessionHooks: string[] = [], ledger: string[] = []
  const listeners = new Map<string, unknown>()
  const stream: Stream = (input, next) => (listeners.get('llm/stream') as Stream)(input, next)
  const ctx = {
    llm: {
      registerAdapter() {},
      async prepareCall(config: LlmCallConfig) {
        prepared.push(config)
        if (mode === 'hang') return new Promise<never>(() => {})
        return {
          config, adapterDefaults: {}, context: { contextWindow: 128_000 },
          stream(input: GenerateOptions<string>) {
            dispatched.push(input)
            return stream(input, async function* (): AsyncGenerator<StreamChunk> {
              const request = { ...input, baseURL: go.baseURL }
              if (mode === 'mismatch') request.sessionId = 'other' as GenerateOptions['sessionId']
              const headers = new Headers()
              const check = listeners.get('llm-pi-ai/request-headers') as HeadersHook
              check(request, headers, () => headers)
              sent.push(String(request.sessionId))
              yield { type: 'text-delta', index: 0, text: 'ok' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })
          },
        }
      },
    },
    logger: { warn() {} },
    get() {}, effect() {},
    on(event: string, handler: unknown) { listeners.set(event, handler) },
  }
  const router: LiveRouting = {
    async acquire(id, _signal, _required, purpose, opts): Promise<LiveLease> {
      calls.push({ id, purpose, opts })
      if (mode === 'busy') throw Error('busy')
      return {
        ...mode === 'payg' ? paid : go, endpointId: 'one',
        billing: mode === 'payg' ? 'payg' : 'subscription', paidApproved: mode === 'payg',
        admit: () => true, finish: result => { finished.push(result.state) },
      }
    },
  }
  installLiveAdapter(ctx as unknown as Context, router, DEFAULT_REGISTRY, {
    copiedFrom(id) { sessionHooks.push(id); return undefined },
    onRequestStart(id) { sessionHooks.push(id) },
    onRequestSuccess(info) { sessionHooks.push(info.sessionId) },
    onFailure(id) { sessionHooks.push(id) },
    paidSteps: { has(id) { ledger.push(id); return false }, add(id) { ledger.push(id) } },
  })
  async function run(options: { purpose?: string; sessionId?: string; signal?: AbortSignal; allowOfficialFallback?: boolean; subscriptionOnly?: boolean; droppable?: boolean }) {
    const outer = Object.freeze({ provider: LIVE_PROVIDER, model: LIVE_MODEL, messages: [prompt()], ...options })
    let last: StreamChunk | undefined
    for await (const chunk of stream(outer as GenerateOptions<string>)) last = chunk
    assert.ok(last?.type === 'finish')
    return last.reason.kind === 'error' ? last.reason.failure.code : last.reason.kind
  }
  return { calls, prepared, dispatched, sent, finished, sessionHooks, ledger, run }
}

for (const purpose of ['translation', 'timeline-report', 'session-title', 'title-gen']) {
  test(purpose + ' uses one fresh subscription-only ID through dispatch without waiting or warming', async () => {
    const host = adapter()
    const before = Date.now()
    assert.equal(await host.run({ purpose }), 'stop')
    const { id, opts } = host.calls[0]
    assert.equal(isEphemeralAuxSessionId(id), true)
    assert.equal(host.calls[0].purpose, purpose)
    assert.equal(opts?.subscriptionOnly, true)
    assert.equal(opts?.allowOfficialFallback, false)
    assert.ok(opts?.until !== undefined && opts.until >= before && opts.until <= Date.now())
    assert.equal(host.dispatched[0].sessionId, id)
    assert.equal(host.dispatched[0].purpose, purpose)
    assert.equal(Reflect.get(host.dispatched[0], 'allowOfficialFallback'), false)
    assert.deepEqual(host.sent, [id])
    assert.deepEqual(host.finished, ['ok'])
    assert.equal(await host.run({ purpose }), 'stop')
    assert.notEqual(host.calls[1].id, id)
    assert.deepEqual(host.sessionHooks, [])
    assert.deepEqual(host.ledger, [])
  })
}

test('a real timeline and a blocking review keep their real ID and their distinct deadlines', async () => {
  const host = adapter()
  for (const purpose of ['timeline-report', 'auto-review']) {
    assert.equal(await host.run({ sessionId: 'real', purpose }), 'stop')
    const { id, opts } = host.calls.at(-1)!
    assert.equal(id, 'real')
    assert.equal(opts?.subscriptionOnly, true)
    assert.equal(opts?.allowOfficialFallback, false)
    assert.equal(opts!.until! > Date.now(), purpose === 'auto-review')
  }
  assert.deepEqual(host.sent, ['real', 'real'])
  assert.equal(isBackgroundAuxiliary('compaction'), false)
  const real = resolveSessionRouting({ sessionId: 'real', purpose: 'auto-review', untilOffsetMs: 0 })
  assert.ok(real.ok)
  assert.equal(real.untilOffsetMs, 0)
})

test('missing sessions fail closed for main, blocking, unknown, warming and paid-eligible requests', async () => {
  const host = adapter()
  for (const opts of [
    {}, { sessionId: '   ' }, { purpose: 'chat' }, { purpose: 'compaction' }, { purpose: 'auto-review' },
    { purpose: 'cache-warm' }, { purpose: 'another' }, { purpose: 'translation', allowOfficialFallback: true },
    { purpose: 'translation', subscriptionOnly: false }, { purpose: 'title-gen', droppable: false },
    { sessionId: 'ephemeral-aux:translation:1' }, { sessionId: 'ephemeral-aux:bad', purpose: 'translation' },
    { sessionId: 'ephemeral-aux:translation:1', purpose: 'auto-review' },
  ]) assert.equal(await host.run(opts), LIVE_CODES.NO_SESSION)
  assert.deepEqual(host.calls, [])
  assert.deepEqual(host.sent, [])
})

test('a re-entering ephemeral session keeps zero wait and cannot obtain a paid dispatch', async () => {
  const host = adapter('payg')
  const id = 'ephemeral-aux:translation:27'
  assert.equal(await host.run({ sessionId: ' ' + id, purpose: 'translation' }), LIVE_CODES.ENDPOINT)
  assert.equal(host.calls[0].id, id)
  assert.ok(host.calls[0].opts!.until! <= Date.now())
  assert.deepEqual(host.prepared, [])
  assert.deepEqual(host.sent, [])
  assert.deepEqual(host.finished, ['unsent'])
  assert.deepEqual(host.ledger, [])
})

test('a changed session ID still trips the physical header gate before dispatch', async () => {
  const host = adapter('mismatch')
  assert.equal(await host.run({ purpose: 'translation' }), LIVE_CODES.UNLICENSED)
  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.sent, [])
  assert.deepEqual(host.finished, ['unsent'])
})

test('a busy line is tried once and cancellation before acquisition tries none', async () => {
  const host = adapter('busy')
  assert.equal(await host.run({ purpose: 'translation' }), LIVE_CODES.NO_ROUTE)
  assert.equal(await host.run({ purpose: 'translation', signal: AbortSignal.abort() }), 'aborted')
  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.sent, [])
})

test('a stalled preparation is bounded even with no outer signal and returns its unused seat', async () => {
  const host = adapter('hang')
  const saved = AbortSignal.timeout
  const deadline = new AbortController()
  let limit: number | undefined
  try {
    AbortSignal.timeout = ms => { limit = ms; return deadline.signal }
    const pending = host.run({ purpose: 'timeline-report' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(host.prepared.length, 1)
    assert.ok(limit !== undefined && limit > 0 && limit <= 90_000)
    deadline.abort()
    assert.equal(await pending, 'aborted')
    assert.deepEqual(host.finished, ['unsent'])
    assert.deepEqual(host.sent, [])
  } finally { deadline.abort(); AbortSignal.timeout = saved }
})

test('ephemeral receipts, picks and warm targets stay out of session state', () => {
  const id = 'ephemeral-aux:translation:200'
  const state = { sessions: new Map(), picks: new Map(), memPicks: new Map() } as unknown as LinesState
  sessOf(state, id).last = 'ephemeral-receipt'
  assert.equal(peekSess(state, id).last, undefined)
  setPick(state, id, 'go', 'user')
  assert.equal(state.sessions.size + state.picks.size + state.memPicks.size, 0)
  const warmer = new SessionWarmer({
    ctx: {} as Context, registry: DEFAULT_REGISTRY, acquire: async () => { throw Error('unexpected warm-up') },
  })
  try {
    warmer.touch({ ...go, sessionId: id, endpointId: 'one', billing: 'subscription', messages: [prompt()], inputTokens: 10_000 })
    assert.equal(warmer.status().sessions, 0)
  } finally { warmer.dispose() }
})
