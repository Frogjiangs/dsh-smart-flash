/** atk032 · sa（DeepSeek 家族攻击执行手）· S 花钱轴：S2-a / S2-b / S2-c / S2-d。
 * 离线：真 Cordis Context + LlmRuntime + PiAi，K2 的 FakeExtensionRegistry / MessagesDouble / wireCounter，
 * 脚本化 FakeRouter。只做模拟 fetch 计数，不联网、不碰 DSH、不读凭据。 */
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
} from '../../../../subscription/account-line.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { paidSteps } from '../../../../subscription/paid-steps.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { FakeRouter, GO, broken, text, type Plan } from '../../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from '../../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = `${GO.baseURL}/chat/completions`
const GO_KEY_ENV = 'TEST_ONLY_ATK_SA_GO_KEY'
const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'
/** DSH dsh-api-session-controller/lib/types/continuation.js: failures that offer 「继续生成」. */
const CONTINUABLE_FAILURES = new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS',
])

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

function textThenInBandError(text: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_atk_sa', type: 'message', role: 'assistant', model: 'deepseek-flash',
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
  firstTokenTimeoutMs?: number
}

async function makeHost(options: HostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'atk-sa-s2-'))
  const shared = paidSteps(home)
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('atk-sa fixture: unexpected credential reference ' + name)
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
  let adapterFiber: { dispose(): Promise<void> } | undefined
  const close = async () => {
    if (closed) return
    closed = true
    try {
      try { await adapterFiber?.dispose() } catch { /* already disposed by reload */ }
      await ctx.fiber.dispose()
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
    if (wire.refused.length > 0) throw new Error('atk-sa fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } },
    })
    await ctx.plugin(FakeExtensionRegistry)
    const router = new FakeRouter(options.plan)
    const double = new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    let current!: { gate: MessagesGate; brokenCalls: string[]; fiber: { dispose(): Promise<void> } }
    const install = async () => {
      const gate = new MessagesGate()
      const brokenCalls: string[] = []
      const originalBroken = gate.broken.bind(gate)
      gate.broken = (why: string) => { brokenCalls.push(why); originalBroken(why) }
      const fiber = await ctx.plugin({
        name: 'atk-sa-live-adapter',
        inject: ['llm'],
        apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, {
          messagesGate: gate,
          paidSteps: shared,
          ...(options.firstTokenTimeoutMs === undefined ? {} : { firstTokenTimeoutMs: options.firstTokenTimeoutMs }),
        }),
      })
      await settle()
      return { gate, brokenCalls, fiber }
    }
    current = await install()
    const reload = async () => {
      await current.fiber.dispose()
      current = await install()
    }
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...extra,
        sessionId: extra.sessionId ?? SessionId('atk-sa-s2-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    return {
      ctx, router, wire, double, run, reload, close,
      get gate() { return current.gate },
      get brokenCalls() { return current.brokenCalls },
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Router: first lease is the official account line, afterwards the subscriptions cannot take the step. */
const noSubscriptions: Plan = (_call, index) =>
  index === 0 ? official() : new Error('TEST_ONLY 订阅线路都接不了')

describe('atk032/sa · S2-a DSH files.retry 第二次 fetch', () => {
  it('S2-a: fileRetryOnce（500 后 DSH 自己再发一次）被 A 道拒绝，这一次尝试的官方 fetch 恰好 1 次', async () => {
    const host = await makeHost({
      plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY no more leases'),
      double: { fileRetryOnce: true },
      reply: () => messagesError(500, 'TEST_ONLY upstream 500'),
    })
    try {
      const chunks = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.requests).toHaveLength(1)
      expect(failure(chunks)?.code).toBe('REQUEST_EXTENSION')
      expect(failure(chunks)?.message).toContain('collides with the base request')
      // 第一次官方租约已发出，第二发（DSH 自己的 files.retry）没有到达 fetch
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api' })
    } finally { await host.close() }
  })
})

describe('atk032/sa · S2-b 官方首字超时 / 断流 / 500 且订阅不可用', () => {
  it('S2-b 首字超时 + 订阅不可用：官方 1 次；结束是可续的 TIMEOUT（DSH 提供「继续生成」）', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = []
    const silent = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controllers.push(controller) },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const host = await makeHost({ plan: noSubscriptions, reply: silent, firstTokenTimeoutMs: 40 })
    try {
      const chunks = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.router.calls).toHaveLength(2)
      expect(host.router.calls[1]!.options).toMatchObject({ subscriptionOnly: true })
      expect(kindOf(chunks)).toBe('error')
      const f = failure(chunks)
      expect(f?.code).toBe('TIMEOUT')
      expect(CONTINUABLE_FAILURES.has(f?.code ?? '')).toBe(true)
      expect(f?.message).toContain('连接后')
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', result: { state: 'unknown' } })
      expect(host.brokenCalls).toEqual([])
    } finally {
      for (const controller of controllers) { try { controller.close() } catch { /* already closed */ } }
      await settle()
      await host.close()
    }
  })

  it('S2-b 官方 500 + 订阅不可用：同一步没有第二次官方 fetch；结束是可续的 SERVER', async () => {
    const host = await makeHost({
      plan: noSubscriptions,
      reply: () => messagesError(500, 'TEST_ONLY upstream 500'),
    })
    try {
      const chunks = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.router.calls).toHaveLength(2)
      expect(host.router.calls[1]!.options).toMatchObject({ subscriptionOnly: true })
      expect(kindOf(chunks)).toBe('error')
      const f = failure(chunks)
      expect(f?.code).toBe('SERVER')
      expect(CONTINUABLE_FAILURES.has(f?.code ?? '')).toBe(true)
      expect(host.router.finished[0]).toMatchObject({
        endpointId: 'official-1', route: 'deepseek-api', result: { state: 'refused', reason: 'upstream' },
      })
      expect(host.router.finished).toHaveLength(1)
    } finally { await host.close() }
  })

  it('S2-b 官方断流 + 订阅不可用：同一步没有第二次官方 fetch；结束是可续的 STREAM_CLOSED（DSH 提供「继续生成」）', async () => {
    const host = await makeHost({
      plan: noSubscriptions,
      reply: () => new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    try {
      const messages = [prompt('TEST_ONLY broken stream step')]
      const chunks = await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.requests).toHaveLength(1)
      // 同一步先递官方 1 次；断流后换线只向订阅要了一次，且明确 subscriptionOnly
      expect(host.router.calls).toHaveLength(2)
      expect(host.router.calls[1]!.options).toMatchObject({ subscriptionOnly: true })
      expect(kindOf(chunks)).toBe('error')
      const f = failure(chunks)
      expect(f?.code).toBe('STREAM_CLOSED')
      expect(CONTINUABLE_FAILURES.has(f?.code ?? '')).toBe(true)
      expect(f?.message).toContain('没有给出回答就结束了')
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]!.result.state).toBe('unknown')
    } finally { await host.close() }
  })

  it('S2-b 官方连接被重置（流错误）+ 订阅不可用：同一步不再走官方；结束是 DSH 可续类报错', async () => {
    const reset = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new TypeError('terminated')) },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const host = await makeHost({ plan: noSubscriptions, reply: reset })
    try {
      const chunks = await host.run()
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.requests).toHaveLength(1)
      expect(host.router.calls).toHaveLength(2)
      expect(host.router.calls[1]!.options).toMatchObject({ subscriptionOnly: true })
      expect(kindOf(chunks)).toBe('error')
      const f = failure(chunks)
      expect(CONTINUABLE_FAILURES.has(f?.code ?? '')).toBe(true)
      expect(f?.code).toBe('TRANSPORT')
      expect(host.router.finished).toHaveLength(1)
    } finally { await host.close() }
  })
})

describe('atk032/sa · S2-c 官方答到一半断开，DSH 自动重做两步（BROKEN）', () => {
  it('S2-c: 官方半途断流 -> 两次重做都不走官方（即使路由器不守规矩再递官方租约也是 0 发）', async () => {
    const officialBreak = () => textThenInBandError('half official', 'overloaded_error', 'Overloaded')
    const goBreak = () => broken(GO.model, [{ delta: { role: 'assistant', content: 'half go' } }])
    // 路由器故意不守规矩：重做时仍先递一张官方租约（index 1、3），再递 GO（index 2、4）。
    const plan: Plan = (_call, index) => index === 0 ? official('official-1')
      : index % 2 === 1 ? official(`official-${index + 1}`) : { route: 'go' }
    const host = await makeHost({
      plan,
      reply: officialBreak,
      goReply: goBreak,
    })
    try {
      const messages = [prompt('TEST_ONLY long job')]
      const run1 = await host.run({ messages })
      expect(kindOf(run1)).toBe('error')
      expect(failure(run1)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(run1)).toContain('half official')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.others).toHaveLength(0)

      const run2 = await host.run({ messages }) // DSH 自动重做 #1
      expect(kindOf(run2)).toBe('error')
      expect(failure(run2)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(textOf(run2)).toContain('half go')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.others).toHaveLength(1)

      const run3 = await host.run({ messages }) // DSH 自动重做 #2
      expect(kindOf(run3)).toBe('error')
      expect(failure(run3)?.code).toBe('STREAM_CLOSED')
      expect(failure(run3)?.message).toContain('自动重来 2 次还是断开')

      // 总账：官方 Messages fetch 始终 1 次；两次重做各被递了一张官方租约，都是 0 发，GO 接了 2 次
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.requests).toHaveLength(1)
      expect(host.wire.others).toHaveLength(2)
      expect(host.router.calls).toHaveLength(5)
      expect(host.router.calls[1]!.options).toMatchObject({ subscriptionOnly: true })
      expect(host.router.calls[3]!.options).toMatchObject({ subscriptionOnly: true })
      const officialFinished = host.router.finished
        .filter(entry => entry.endpointId.startsWith('official'))
        .map(entry => [entry.endpointId, entry.result.state])
      expect(officialFinished).toEqual([
        ['official-1', 'unknown'],
        ['official-2', 'refused'],
        ['official-4', 'refused'],
      ])
    } finally { await host.close() }
  })
})

describe('atk032/sa · S2-d 官方断开后、重做之前热重载插件（进程级账本，重载不丢）', () => {
  it('S2-d: 一次重载后重做，官方仍只发 1 次（两次安装共用 paidSteps(home)，重做走订阅）', async () => {
    const plan: Plan = (call, index) =>
      call.options?.subscriptionOnly === true ? { route: 'go' } : official(`official-${index + 1}`)
    const host = await makeHost({
      plan,
      reply: (_call, index) => index === 0
        ? textThenInBandError('half official', 'overloaded_error', 'Overloaded')
        : messagesText('SECOND-OFFICIAL'),
    })
    try {
      const messages = [prompt('TEST_ONLY reload step')]
      const first = await host.run({ messages })
      expect(kindOf(first)).toBe('error')
      expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(messagesFetches(host.wire)).toBe(1)

      // 重做之前热重载：旧插件实例卸载（brokenSteps 随之消失，进程级的 paidSteps(home) 还在），新实例装上
      await host.reload()
      const second = await host.run({ messages })
      const sends = messagesFetches(host.wire)
      // 这一步已经发过官方：重做只走订阅，官方共 1 次（0.3.2 是 2 次，S2-d 残留到此堵上）
      expect(sends).toBe(1)
      expect(kindOf(second)).toBe('stop')
      expect(textOf(second)).toBe('FROM-GO')
    } finally { await host.close() }
  })
})
