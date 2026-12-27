/** atk032/sb · S7 (思考档位 / DSH 默认档位) and S8 (max_tokens / stream 篡改) on the Messages gate.
 * Offline: real Cordis + LlmRuntime + PiAi, FakeExtensionRegistry / MessagesDouble / wireCounter, real MessagesGate,
 * scripted FakeRouter. Rule source for S7: LEAD-DECISIONS 1/8/9 (user level passed through; default Max; unsupported levels
 * rounded up to the nearest supported level; auxiliary requests never go official). DSH default `high` must never sneak in. */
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
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate,
} from '../../../../subscription/account-line.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { FakeRouter, GO, text, type Plan } from '../../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from '../../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = `${GO.baseURL}/chat/completions`
const GO_KEY_ENV = 'TEST_ONLY_ATK032_SB_GO_KEY'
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
  createDouble?: (ctx: Context, options: Omit<Partial<MessagesDoubleOptions>, 'ctx'>) => MessagesDouble
  supportsImages?: boolean
  withAttachments?: boolean
}

async function makeHost(options: HostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'atk032-sb-gate-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('atk032/sb fixture: unexpected credential reference ' + name)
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
    if (wire.refused.length > 0) throw new Error('atk032/sb fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } },
    })
    if (options.withAttachments === true) ctx.provide('attachments', {})
    await ctx.plugin(FakeSessionLog)
    const extFiber = ctx.plugin(FakeExtensionRegistry)
    await extFiber
    const router = new FakeRouter(options.plan)
    const double = options.createDouble
      ? options.createDouble(ctx, options.double ?? {})
      : new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    const brokenCalls: string[] = []
    const originalBroken = gate.broken.bind(gate)
    gate.broken = (why: string) => { brokenCalls.push(why); originalBroken(why) }
    await ctx.plugin({
      name: 'atk032-sb-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, {
        messagesGate: gate,
        ...(options.supportsImages === true ? { supportsImages: async () => true } : {}),
      }),
    })
    await settle()
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...extra,
        sessionId: extra.sessionId ?? SessionId('atk032-sb-session'),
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

/** DSH account route whose configured/default effort is `low` (e.g. settings `reasoningEffort: low`, or a model override
 * changing route defaults). SF must still send the user's level explicitly, never this default. */
class DefaultLowDouble extends MessagesDouble {
  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    const call = await super.prepareCall(provider, model, signal)
    return {
      ...call,
      model: { ...call.model, reasoning: { ...call.model.reasoning!, defaultEffort: 'low' as never } },
    }
  }
}

/** DSH account route with `thinking: disabled` (only `off` offered, default `off`). */
class ThinkingDisabledDouble extends MessagesDouble {
  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    const call = await super.prepareCall(provider, model, signal)
    return {
      ...call,
      model: {
        ...call.model,
        reasoning: { efforts: [{ id: 'off' as never, name: 'Off' }], defaultEffort: 'off' as never },
      },
    }
  }
}

/** Adapter metadata without reasoning info; the double's serialize still defaults to DSH's `high`. */
class NoReasoningDouble extends MessagesDouble {
  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    const call = await super.prepareCall(provider, model, signal)
    const { reasoning: _dropped, ...rest } = call.model
    return { ...call, model: rest as typeof call.model }
  }
}

function expectBodyEffort(body: Record<string, unknown>, effort: 'off' | 'low' | 'high' | 'max') {
  if (effort === 'off') {
    expect(body['thinking']).toEqual({ type: 'disabled' })
    expect(Object.hasOwn(body, 'output_config')).toBe(false)
  } else {
    expect(body['thinking']).toEqual({ type: 'enabled' })
    expect(body['output_config']).toEqual({ effort })
  }
}

describe('S7 · 思考档位（LEAD-DECISIONS 1/8：照传所选、默认 Max、就近向上）', () => {
  const cases: { asked: string | undefined; effort: 'off' | 'low' | 'high' | 'max'; why: string }[] = [
    { asked: undefined, effort: 'max', why: '不选：主请求默认 Max，不是 DSH 的 high' },
    { asked: 'max', effort: 'max', why: '选 max 照传 max' },
    { asked: 'xhigh', effort: 'max', why: 'xhigh 就近向上取 max' },
    { asked: 'minimal', effort: 'low', why: 'minimal 就近向上取 low' },
    { asked: 'off', effort: 'off', why: '选 off：thinking disabled' },
    { asked: 'low', effort: 'low', why: '选 low 照传 low' },
    { asked: 'high', effort: 'high', why: '选 high 照传 high' },
    { asked: 'medium', effort: 'high', why: 'medium 就近向上取 high' },
  ]
  for (const c of cases) {
    it(`档位 ${String(c.asked)} → ${c.effort}（${c.why}）`, async () => {
      const host = await makeHost({ plan: () => official() })
      try {
        const chunks = await host.run(c.asked === undefined ? {} : { reasoningEffort: c.asked as never })
        expect(kindOf(chunks)).toBe('stop')
        expect(textOf(chunks)).toBe('double answer')
        expect(messagesFetches(host.wire)).toBe(1)
        expect(host.wire.messages).toHaveLength(1)
        expectBodyEffort(host.wire.messages[0]!.body, c.effort)
        expect(host.router.finished).toEqual([expect.objectContaining({ route: 'deepseek-api', result: expect.objectContaining({ state: 'ok' }) })])
        expect(host.brokenCalls).toEqual([])
      } finally { await host.close() }
    })
  }

  it('DSH 账号路由默认档位被改（配置 reasoningEffort/modelOverrides 默认 low 模拟）时不生效：主请求仍显式 max', async () => {
    const host = await makeHost({
      plan: () => official(),
      createDouble: ctx => new DefaultLowDouble({ ctx }),
    })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(1)
      // Explicit Max from SF, not DSH's low default and not DSH's classic high default.
      expectBodyEffort(host.wire.messages[0]!.body, 'max')
    } finally { await host.close() }
  })

  it('账号路由 thinking disabled（只提供 off）：不选和选 max 都只能发 off，1 发、租约 ok', async () => {
    const host = await makeHost({
      plan: () => official(),
      createDouble: ctx => new ThinkingDisabledDouble({ ctx }),
    })
    try {
      const first = await host.run()
      expect(kindOf(first)).toBe('stop')
      const second = await host.run({ reasoningEffort: 'max' })
      expect(kindOf(second)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(2)
      for (const msg of host.wire.messages) expectBodyEffort(msg.body, 'off')
      expect(host.router.finished.map(f => f.result.state)).toEqual(['ok', 'ok'])
    } finally { await host.close() }
  })

  it('模型元数据没有档位信息时，替身 serialize 会落到 DSH 默认 high，但 A 道因批准档位为空而拒绝：0 发', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      createDouble: ctx => new NoReasoningDouble({ ctx }),
    })
    try {
      const chunks = await host.run()
      expect(host.wire.fetches).toEqual([])
      expect(host.double.requests).toEqual([])
      const fact = failure(chunks)
      expect(fact?.code).toBe('SMART_FLASH_LIVE_CAPABILITY')
      expect(fact?.message).toContain('thinking level differs')
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('辅助请求（compaction / title）即使路由不守规矩递来官方租约也被拒，0 发；DSH 默认 high 不生效', async () => {
    for (const purpose of ['compaction', 'title', 'auto-review']) {
      const host = await makeHost({
        plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      })
      try {
        const chunks = await host.run({ purpose: purpose as never })
        expect(host.wire.fetches, `purpose=${purpose} must send nothing`).toEqual([])
        expect(host.double.requests, `purpose=${purpose} must not reach the double`).toEqual([])
        const fact = failure(chunks)
        expect(fact?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
        expect(fact?.message).toContain('auxiliary requests may not use a paid route')
        expect(host.router.calls[0]?.options).toMatchObject({ subscriptionOnly: true })
        expect(host.router.calls[0]?.purpose).toBe(purpose)
      } finally { await host.close() }
    }
  })

  it('辅助请求 + 账号路由默认 off（thinking disabled）且路由违约递来官方租约：步骤层自己就拒，0 发（生产路由另由 index 拦，见 s7-aux-host）', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
      createDouble: ctx => new ThinkingDisabledDouble({ ctx }),
    })
    try {
      const chunks = await host.run({ purpose: 'compaction' as never })
      // An auxiliary request never uses a paid line, even one a misbehaving router hands out with an effort that would do.
      expect(kindOf(chunks)).toBe('error')
      expect(failure(chunks)?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
      expect(messagesFetches(host.wire)).toBe(0)
      expect(host.double.requests).toHaveLength(0)
    } finally { await host.close() }
  })
})

describe('S8 · max_tokens / stream 被改：A 道拒绝、0 发', () => {
  const tamperCases: { name: string; mutate: (body: Record<string, unknown>) => void }[] = [
    { name: 'max_tokens 改大', mutate: body => { body['max_tokens'] = 999_999 } },
    // 调小（≥ 1 的整数）是 DSH 0.4 自己会做的，放行：见 track-safety-dsh4-0613.spec.ts。
    { name: 'max_tokens 改成 0', mutate: body => { body['max_tokens'] = 0 } },
    { name: '删掉 stream', mutate: body => { delete body['stream'] } },
    { name: 'stream 改 false', mutate: body => { body['stream'] = false } },
  ]
  for (const c of tamperCases) {
    it(`${c.name}：0 次 fetch，拒绝码 CAPABILITY`, async () => {
      const host = await makeHost({
        plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
        double: { mutateBody: c.mutate },
        reply: () => messagesError(500, 'TEST_ONLY must not be fetched'),
      })
      try {
        const chunks = await host.run()
        expect(host.wire.fetches).toEqual([])
        expect(messagesFetches(host.wire)).toBe(0)
        expect(host.double.requests).toEqual([])
        expect(host.double.prepareCalls).toBe(1)
        const fact = failure(chunks)
        expect(fact?.code).toBe('SMART_FLASH_LIVE_CAPABILITY')
        expect(fact?.message).toContain('differs from the approved one')
        expect(kindOf(chunks)).toBe('error')
        expect(host.brokenCalls).toEqual([])
      } finally { await host.close() }
    })
  }
})
