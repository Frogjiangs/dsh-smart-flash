/** E15 · random invariants (CARD-R): many sessions, many steps, auxiliary requests in between, a router that
 * sometimes misbehaves, subscriptions sometimes full/empty, official line on Messages or pi-ai. Each seed is
 * self-contained: host code copied from tests/r6/official-balance/messages-billing.spec.ts (`makeHost`) and
 * tests/r6/history/fixture.ts (read-only), never importing CARD-A's rig.ts. No product file is touched.
 *
 * Invariants checked after every event:
 *   I1  a step never fetches the official line more than once;
 *   I2a a redo with subscriptions free, router well-behaved and GO ok ends with `stop`;
 *   I2b a new step with subscriptions full, router well-behaved and official ok ends with `stop`, official diff 1;
 *   I3  an auxiliary request never fetches the official line.
 * With PAID_ONCE_TRACE=<absolute path> each event appends one deterministic JSON line (no timestamps/endpoint ids). */
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, vi } from 'vitest'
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
import { DEEPSEEK, FakeRouter, GO, broken, status, text, WIRE, type Plan } from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText, wireCounter,
  type WireCallRecord,
} from '../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = WIRE.go
const DEEPSEEK_WIRE = WIRE['deepseek-api']
const GO_KEY_ENV = 'R_E15_GO_KEY'
const DEEPSEEK_KEY_ENV = 'R_E15_DEEPSEEK_KEY'

const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`E15: ${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  }
  return value
}
const SEED0 = envInt('PAID_ONCE_SEED0', 1)
const SEED_COUNT = envInt('PAID_ONCE_SEEDS', 30)
const EVENTS = envInt('PAID_ONCE_EVENTS', 25)
const SEEDS = Array.from({ length: SEED_COUNT }, (_, k) => SEED0 + k)
const TRACE = process.env.PAID_ONCE_TRACE

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
const prompt = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text: value }],
})

function textThenInBandError(text: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_e15', type: 'message', role: 'assistant', model: 'deepseek-flash',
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

type OfficialKind = 'messages' | 'pi'
type OfficialMode = 'ok' | 'break' | 'e500'
type GoMode = 'ok' | 'break'
interface World { subsFree: boolean; misbehave: boolean; officialMode: OfficialMode; goMode: GoMode }
interface WorldSnapshot { subsFree: boolean; misbehave: boolean; officialMode: OfficialMode; goMode: GoMode }

interface RunResult {
  end: { kind: string | null; code: string | null }
  official: number
  go: number
  opts: { subscriptionOnly: boolean; noQuotaWait: boolean }
}
interface RunOptions {
  sessionId: string
  messages: readonly RequestMessage[]
  purpose?: string
}

async function makeHost(world: World, officialKind: OfficialKind) {
  const home = await mkdtemp(join(tmpdir(), 'r-e15-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: 'TEST_ONLY_placeholder_go_value_not_a_key' }
      if (name === DEEPSEEK_KEY_ENV) return { value: 'TEST_ONLY_placeholder_official_value_not_a_key' }
      throw Error('E15 fixture: unexpected credential reference ' + name)
    },
  })
  const officialFetches = () => wire.fetches.filter(url => url === MESSAGES_URL || url === DEEPSEEK_WIRE).length
  const goFetches = () => wire.fetches.filter(url => url === GO_WIRE).length
  const messagesReply = (): Response => {
    if (world.officialMode === 'ok') return messagesText('FROM-OFFICIAL')
    if (world.officialMode === 'break') return textThenInBandError('half', 'overloaded_error', 'Overloaded')
    return messagesError(500, 'TEST_ONLY official 500')
  }
  const goReply = (call: WireCallRecord): Response => {
    const model = String(call.body['model'] ?? GO.model)
    return world.goMode === 'ok'
      ? text(model, 'FROM-GO')
      : broken(model, [{ delta: { role: 'assistant', content: 'half go' } }])
  }
  const piOfficialReply = (call: WireCallRecord): Response => {
    const model = String(call.body['model'] ?? DEEPSEEK.model)
    if (world.officialMode === 'ok') return text(model, 'FROM-OFFICIAL')
    if (world.officialMode === 'break') return broken(model, [{ delta: { role: 'assistant', content: 'half official' } }])
    return status(500)
  }
  const wire = wireCounter({
    reply: () => messagesReply(),
    allow: {
      [GO_WIRE]: (call: WireCallRecord) => goReply(call),
      [DEEPSEEK_WIRE]: (call: WireCallRecord) => piOfficialReply(call),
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
    if (wire.refused.length > 0) throw new Error('E15 fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: {
        [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] },
        [DEEPSEEK.provider]: {
          apiKeyEnv: DEEPSEEK_KEY_ENV, api: 'openai-completions', baseURL: DEEPSEEK.baseURL,
          models: [{ id: DEEPSEEK.model, contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
    })
    const extFiber = ctx.plugin(FakeExtensionRegistry)
    await extFiber
    let offered = false
    const officialGrant = () => officialKind === 'messages'
      ? {
          route: 'deepseek-api' as const,
          provider: ACCOUNT_PROVIDER,
          model: ACCOUNT_MODEL,
          baseURL: ACCOUNT_URL,
          billing: 'payg' as const,
          paidApproved: true as const,
          admit: () => true,
        }
      : {
          route: 'deepseek-api' as const,
          provider: DEEPSEEK.provider,
          model: DEEPSEEK.model,
          baseURL: DEEPSEEK.baseURL,
          billing: 'payg' as const,
          paidApproved: true as const,
          admit: () => true,
        }
    const plan: Plan = (call) => {
      if (call.purpose !== undefined) return { route: 'go' }
      if (world.misbehave && !offered) {
        offered = true
        return officialGrant()
      }
      if (call.options?.subscriptionOnly === true) {
        if (world.subsFree) return { route: 'go' }
        return new Error('订阅线路都接不了')
      }
      if (world.subsFree) return { route: 'go' }
      return officialGrant()
    }
    const router = new FakeRouter(plan)
    const double = new MessagesDouble({ ctx })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    await ctx.plugin({
      name: 'r-e15-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: gate }),
    })
    await settle()
    const emit = (name: string, arg: unknown) => {
      (ctx as unknown as { emit(event: string, value: unknown): void }).emit(name, arg)
    }
    const run = async (options: RunOptions): Promise<RunResult> => {
      offered = false
      const callsBefore = router.calls.length
      const officialBefore = officialFetches()
      const goBefore = goFetches()
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        sessionId: SessionId(options.sessionId),
        messages: options.messages,
        ...options.purpose === undefined ? {} : { purpose: options.purpose as never },
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      const official = officialFetches() - officialBefore
      const go = goFetches() - goBefore
      const lastOptions = router.calls.slice(callsBefore).at(-1)?.options
      const finish = chunks.findLast(chunk => chunk.type === 'finish')
      const end = finish?.type === 'finish'
        ? {
            kind: finish.reason.kind as string,
            code: finish.reason.kind === 'error' ? finish.reason.failure.code as string : null,
          }
        : { kind: null, code: null }
      return {
        end,
        official,
        go,
        opts: {
          subscriptionOnly: lastOptions?.subscriptionOnly === true,
          noQuotaWait: lastOptions?.noQuotaWait === true,
        },
      }
    }
    return { router, wire, double, gate, emit, run, close }
  } catch (error) {
    await close()
    throw error
  }
}

interface TraceLine {
  seed: number
  i: number
  ev: string
  sid: string | null
  step: number | null
  redo: boolean | null
  world: WorldSnapshot
  end: { kind: string | null; code: string | null }
  official: number
  go: number
  opts: { subscriptionOnly: boolean; noQuotaWait: boolean } | null
}

interface Slot {
  base: string
  generation: number
  id: string
  step: number
  redos: number
  pending: boolean
  messages: RequestMessage[] | undefined
}
const newSlot = (base: string): Slot => ({
  base, generation: 0, id: base, step: 0, redos: 0, pending: false, messages: undefined,
})

const AUX_PURPOSES = ['session-title', 'timeline-report', 'compaction', 'auto-review'] as const
const OFFICIAL_MODES: readonly OfficialMode[] = ['ok', 'break', 'e500']

async function runSeed(seed: number) {
  const rand = mulberry32(seed)
  const officialKind: OfficialKind = rand() < 0.5 ? 'messages' : 'pi'
  const world: World = { subsFree: true, misbehave: false, officialMode: 'ok', goMode: 'ok' }
  const host = await makeHost(world, officialKind)
  const sessions: Slot[] = [newSlot('s1'), newSlot('s2')]
  const paid = new Map<string, number>()
  const log: TraceLine[] = []
  const worldNow = (): WorldSnapshot => ({
    subsFree: world.subsFree, misbehave: world.misbehave, officialMode: world.officialMode, goMode: world.goMode,
  })
  const record = (line: TraceLine) => {
    log.push(line)
    if (TRACE !== undefined && TRACE !== '') appendFileSync(TRACE, JSON.stringify(line) + '\n')
  }
  const fail = (invariant: string, detail: string): never => {
    const report = `E15 seed ${seed} violated ${invariant}: ${detail}\nevents:\n${log.map(line => JSON.stringify(line)).join('\n')}`
    console.error(report)
    throw new Error(`E15 seed ${seed} violated ${invariant}: ${detail}`)
  }
  const checkPaidOnce = (i: number) => {
    for (const [key, count] of paid) {
      if (count > 1) fail('I1', `step ${key} has ${count} official fetches after event ${i}`)
    }
  }
  try {
    for (let i = 0; i < EVENTS; i++) {
      const roll = rand() * 100
      if (roll < 40) {
        const slot = sessions[Math.floor(rand() * sessions.length)]!
        const redo = slot.pending
        if (!redo) {
          slot.step += 1
          slot.redos = 0
          slot.pending = false
          slot.messages = [prompt(`${slot.id}-step-${slot.step}`)]
        }
        const w = worldNow()
        const result = await host.run({ sessionId: slot.id, messages: slot.messages! })
        const key = `${slot.id}#${slot.step}`
        paid.set(key, (paid.get(key) ?? 0) + result.official)
        record({
          seed, i, ev: 'MAIN', sid: slot.id, step: slot.step, redo, world: w,
          end: result.end, official: result.official, go: result.go, opts: result.opts,
        })
        checkPaidOnce(i)
        if (redo && w.subsFree && !w.misbehave && w.goMode === 'ok' && result.end.kind !== 'stop') {
          fail('I2a', `redo of ${key} with subsFree/go-ok/well-behaved router ended ${JSON.stringify(result.end)} at event ${i}`)
        }
        if (!redo && !w.subsFree && !w.misbehave && w.officialMode === 'ok'
          && (result.end.kind !== 'stop' || result.official !== 1)) {
          fail('I2b', `new step ${key} with subs full/well-behaved router/official ok ended ${JSON.stringify(result.end)} official=${result.official} at event ${i}`)
        }
        if (result.end.code === 'SMART_FLASH_LIVE_BROKEN' && slot.redos < 2) {
          slot.pending = true
          slot.redos += 1
        } else {
          slot.pending = false
        }
      } else if (roll < 60) {
        const slot = sessions[Math.floor(rand() * sessions.length)]!
        const purpose = AUX_PURPOSES[Math.floor(rand() * AUX_PURPOSES.length)]!
        const step = slot.step
        const w = worldNow()
        const result = await host.run({
          sessionId: slot.id,
          messages: [prompt(`${slot.id}-aux-${purpose}-${i}`)],
          purpose,
        })
        const key = `${slot.id}#${step}`
        paid.set(key, (paid.get(key) ?? 0) + result.official)
        record({
          seed, i, ev: 'AUX', sid: slot.id, step, redo: false, world: w,
          end: result.end, official: result.official, go: result.go, opts: result.opts,
        })
        if (result.official !== 0) {
          fail('I3', `auxiliary ${purpose} of ${slot.id} fetched official ${result.official} times at event ${i}`)
        }
        checkPaidOnce(i)
      } else if (roll < 70) {
        world.subsFree = !world.subsFree
        record({
          seed, i, ev: 'FLIP_SUBS', sid: null, step: null, redo: null, world: worldNow(),
          end: { kind: null, code: null }, official: 0, go: 0, opts: null,
        })
      } else if (roll < 80) {
        world.misbehave = !world.misbehave
        record({
          seed, i, ev: 'FLIP_MISBEHAVE', sid: null, step: null, redo: null, world: worldNow(),
          end: { kind: null, code: null }, official: 0, go: 0, opts: null,
        })
      } else if (roll < 90) {
        world.officialMode = OFFICIAL_MODES[Math.floor(rand() * OFFICIAL_MODES.length)]!
        record({
          seed, i, ev: 'SET_OFFICIAL', sid: null, step: null, redo: null, world: worldNow(),
          end: { kind: null, code: null }, official: 0, go: 0, opts: null,
        })
      } else if (roll < 95) {
        world.goMode = rand() < 0.5 ? 'ok' : 'break'
        record({
          seed, i, ev: 'SET_GO', sid: null, step: null, redo: null, world: worldNow(),
          end: { kind: null, code: null }, official: 0, go: 0, opts: null,
        })
      } else {
        const eligible = sessions
          .map((slot, index) => ({ slot, index }))
          .filter(({ slot }) => !slot.pending)
        if (eligible.length === 0) {
          // Both sessions are waiting for a redo: no session with pending=false to retire; recorded as a no-op.
          record({
            seed, i, ev: 'RETIRE', sid: null, step: null, redo: null, world: worldNow(),
            end: { kind: null, code: null }, official: 0, go: 0, opts: null,
          })
        } else {
          const picked = eligible[Math.floor(rand() * eligible.length)]!
          const old = picked.slot
          host.emit('session/disposed', { id: old.id })
          const generation = old.generation + 1
          const id = `${old.base}-r${generation}`
          sessions[picked.index] = { base: old.base, generation, id, step: 0, redos: 0, pending: false, messages: undefined }
          record({
            seed, i, ev: 'RETIRE', sid: old.id, step: old.step, redo: null, world: worldNow(),
            end: { kind: null, code: null }, official: 0, go: 0, opts: null,
          })
        }
      }
      checkPaidOnce(i)
    }
  } finally {
    await host.close()
  }
}

describe('E15 random invariants (one seed per it)', () => {
  it.each(SEEDS)('E15 seed %i', async (seed) => {
    await runSeed(seed)
  }, 60_000)
})
