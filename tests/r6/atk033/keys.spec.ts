/** ATK-DS2（0.3.3 攻击席 DeepSeek 家族）· 多官方端点与 stepKey 碰撞。
 * 只写攻击测试，不改产品代码。全部离线：真实 Cordis + LlmRuntime + PiAi + MessagesDouble。
 * 官方线两条同时可用：
 *   - API Key 官方线：pi-ai provider `deepseek`（route 'deepseek-api'，wire = DEEPSEEK.baseURL + /chat/completions）；
 *   - 账号官方线：provider `deepseek-account`（MessagesDouble，wire = ACCOUNT_URL + /v1/messages）。
 * 所有断言只看外面：ctx.llm.stream 的终态与文本、router.calls、wire fetch 次数。
 * 参考只读：tests/r6/paid-once/{rig,exams,random}.spec.ts、tests/r6/official-balance/messages-double.ts、
 * subscription/{step,paid-steps,account-line}.ts。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createAssistantMessage, createUserMessage,
  type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate } from '../../../subscription/account-line.ts'
import { stepKey } from '../../../subscription/request.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { paidSteps } from '../../../subscription/paid-steps.ts'
import {
  DEEPSEEK, FakeRouter, GO, WIRE, broken, status, text,
  type Grant, type Plan,
} from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesText, wireCounter,
  type WireCallRecord,
} from '../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const DEEPSEEK_WIRE = WIRE['deepseek-api']
const GO_WIRE = WIRE.go
const GO_KEY_ENV = 'ATK033_GO_KEY'
const DEEPSEEK_KEY_ENV = 'ATK033_DEEPSEEK_KEY'
const ACCOUNT_TEXT = 'FROM-ACCOUNT-OFFICIAL'
const APIKEY_TEXT = 'FROM-APIKEY-OFFICIAL'
const GO_TEXT = 'FROM-GO'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
const prompt = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text: value }],
})
const assistant = (value: string) => createAssistantMessage({
  content: [{ type: 'text', text: value }], source: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
})
/** 没有 id / source 的一次性用户输入（DSH RequestUserInput：手搓 one-shot 可以没有身份）。 */
const noid = (value: string): RequestMessage => Object.freeze({
  role: 'user', content: Object.freeze([{ type: 'text', text: value }]),
}) as unknown as RequestMessage
/** DSH compaction-basic 写进表面的 checkpoint：一条新 id 的 user 消息，source.kind = 'compact-checkpoint'。 */
const checkpoint = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'compact-checkpoint', compactionId: 'atk033-cmp-1' } as never,
  content: [{ type: 'text', text: `<compacted-summary>${value}</compacted-summary>` }],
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

/** 200 SSE: text emitted first, then in-band error (account official line breaks mid-answer → SMART_FLASH_LIVE_BROKEN). */
function textThenInBandError(textValue: string, type: string, errorMessage: string): Response {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test_only_atk033', type: 'message', role: 'assistant', model: 'deepseek-flash',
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

/** API Key 官方线（pi-ai provider deepseek）。 */
const apiKeyOfficial = (): Grant => ({
  route: 'deepseek-api', provider: DEEPSEEK.provider, model: DEEPSEEK.model, baseURL: DEEPSEEK.baseURL,
  billing: 'payg', paidApproved: true, admit: () => true,
})
/** 账号官方线（MessagesDouble provider deepseek-account）。 */
const accountOfficial = (): Grant => ({
  route: 'deepseek-api', provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL,
  billing: 'payg', paidApproved: true, admit: () => true,
})
const go = (): Grant => ({ route: 'go' })
/** 逐次吐出脚本里的 lease；脚本用完报错（不空转，不无限重试）。 */
const scripted = (...items: Array<Grant | Error>): Plan => {
  let i = 0
  return () => items[i++] ?? new Error('ATK033: scripted router ran out of leases')
}

interface KeysReplies {
  messages?: (call: WireCallRecord, index: number) => Response
  deepseek?: (call: WireCallRecord, index: number) => Response
  go?: (call: WireCallRecord, index: number) => Response
}

/** 两条官方线（账号 + API Key）与 GO 订阅线同时可用的离线宿主（仿 paid-once/random.spec.ts makeHost）。 */
async function keysHost(replies: KeysReplies = {}) {
  const home = await mkdtemp(join(tmpdir(), 'atk033-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: 'TEST_ONLY_placeholder_go_value_not_a_key' }
      if (name === DEEPSEEK_KEY_ENV) return { value: 'TEST_ONLY_placeholder_official_value_not_a_key' }
      throw Error('atk033 fixture: unexpected credential reference ' + name)
    },
  })
  const wire = wireCounter({
    reply: (call, i) => (replies.messages ?? (() => messagesText(ACCOUNT_TEXT)))(call, i),
    allow: {
      [GO_WIRE]: (call, i) => (replies.go
        ?? ((c: WireCallRecord) => text(String(c.body['model'] ?? GO.model), GO_TEXT)))(call, i),
      [DEEPSEEK_WIRE]: (call, i) => (replies.deepseek
        ?? ((c: WireCallRecord) => text(String(c.body['model'] ?? DEEPSEEK.model), APIKEY_TEXT)))(call, i),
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
    if (wire.refused.length > 0) throw new Error('atk033 fixture: unexpected fetches ' + wire.refused.join(', '))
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
    const router = new FakeRouter(() => new Error('ATK033: set host.router.plan before run'))
    const double = new MessagesDouble({ ctx })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    await ctx.plugin({
      name: 'atk033-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: gate }),
    })
    await settle()
    const messagesFetches = () => wire.fetches.filter(url => url === MESSAGES_URL).length
    const apiKeyFetches = () => wire.fetches.filter(url => url === DEEPSEEK_WIRE).length
    const officialFetches = () => messagesFetches() + apiKeyFetches()
    const goFetches = () => wire.fetches.filter(url => url === GO_WIRE).length
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...extra,
        sessionId: extra.sessionId ?? SessionId('atk033-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    const emit = (name: string, arg?: unknown): unknown =>
      (ctx as unknown as { emit(name: string, arg?: unknown): unknown }).emit(name, arg)
    return {
      ctx, router, wire, double, gate, run, emit, close,
      messagesFetches, apiKeyFetches, officialFetches, goFetches,
    }
  } catch (error) {
    await close()
    throw error
  }
}

describe('ATK-DS2 · 多官方端点与 stepKey 碰撞', () => {
  describe('1. API Key 官方线与账号官方线同时可用：同一步官方总请求最多 1', () => {
    it('1a 同一次调用内自动重试：API Key 官方线 500 后拿到账号官方线必须被拒，随后 GO 接手（官方总请求 = 1）', async () => {
      const host = await keysHost({ deepseek: () => status(500) })
      try {
        host.router.plan = scripted(apiKeyOfficial(), accountOfficial(), go())
        const chunks = await host.run({ messages: [prompt('TEST_ONLY atk033 1a')] })
        expect(kindOf(chunks)).toBe('stop')
        expect(textOf(chunks)).toBe(GO_TEXT)
        expect(host.apiKeyFetches()).toBe(1)
        expect(host.messagesFetches()).toBe(0)
        expect(host.officialFetches()).toBe(1)
        expect(host.router.calls.length).toBe(3)
        expect(host.router.calls[1]?.options?.subscriptionOnly).toBe(true)
      } finally { await host.close() }
    })

    it('1b DSH 自动重做：API Key 官方线中途断开后，重做被递上账号官方线也不得改走（官方总请求 = 1）', async () => {
      const host = await keysHost({
        deepseek: () => broken(DEEPSEEK.model, [{ delta: { role: 'assistant', content: 'half ' } }]),
      })
      try {
        const messages = [prompt('TEST_ONLY atk033 1b')]
        const session = SessionId('atk033-1b')
        host.router.plan = scripted(apiKeyOfficial())
        const first = await host.run({ sessionId: session, messages })
        expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        expect(host.apiKeyFetches()).toBe(1)
        expect(host.messagesFetches()).toBe(0)

        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: session, messages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.apiKeyFetches()).toBe(1)
        expect(host.messagesFetches()).toBe(0)
        expect(host.officialFetches()).toBe(1)
        expect(host.router.calls[1]?.options?.subscriptionOnly).toBe(true)

        // 第三步（已成功后再次重做同一步）仍不得走任何官方线
        host.router.plan = scripted(accountOfficial(), apiKeyOfficial(), go())
        const again = await host.run({ sessionId: session, messages })
        expect(kindOf(again)).toBe('stop')
        expect(textOf(again)).toBe(GO_TEXT)
        expect(host.officialFetches()).toBe(1)
      } finally { await host.close() }
    })

    it('1c DSH 自动重做（反方向）：账号官方线中途断开后，重做被递上 API Key 官方线也不得改走（官方总请求 = 1）', async () => {
      const host = await keysHost({
        messages: () => textThenInBandError('half', 'overloaded_error', 'Overloaded'),
      })
      try {
        const messages = [prompt('TEST_ONLY atk033 1c')]
        const session = SessionId('atk033-1c')
        host.router.plan = scripted(accountOfficial())
        const first = await host.run({ sessionId: session, messages })
        expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        expect(host.messagesFetches()).toBe(1)
        expect(host.apiKeyFetches()).toBe(0)

        host.router.plan = scripted(apiKeyOfficial(), go())
        const redo = await host.run({ sessionId: session, messages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1)
        expect(host.apiKeyFetches()).toBe(0)
        expect(host.officialFetches()).toBe(1)
      } finally { await host.close() }
    })

    it('1d 同一次调用内自动重试（反方向）：账号官方线 500 后拿到 API Key 官方线必须被拒（官方总请求 = 1）', async () => {
      const host = await keysHost({ messages: () => status(500) })
      try {
        host.router.plan = scripted(accountOfficial(), apiKeyOfficial(), go())
        const chunks = await host.run({ messages: [prompt('TEST_ONLY atk033 1d')] })
        expect(kindOf(chunks)).toBe('stop')
        expect(textOf(chunks)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1)
        expect(host.apiKeyFetches()).toBe(0)
        expect(host.officialFetches()).toBe(1)
      } finally { await host.close() }
    })
  })

  describe('2. stepKey 碰撞：没有 id 的消息 / 压缩前后 / 分支与回退', () => {
    it('2.1 stepKey 直接断言：没有 id 的两个不同步（内容不同）不得算成同一个 key【0.3.3 修复】', () => {
      const one = stepKey([noid('TEST_ONLY step one')])
      const two = stepKey([noid('TEST_ONLY step two')])
      expect(one).not.toBe(two)
      expect(stepKey([noid('a'), noid('b')])).not.toBe(stepKey([noid('x'), noid('y')]))
    })

    it('2.1b 没有 id 的两个不同步：第二个步也应能各自走官方一次（官方总请求 = 2）【0.3.3 修复】', async () => {
      const host = await keysHost()
      try {
        const session = SessionId('atk033-noid')
        host.router.plan = scripted(accountOfficial(), go())
        const first = await host.run({ sessionId: session, messages: [noid('TEST_ONLY step one')] })
        expect(kindOf(first)).toBe('stop')
        expect(textOf(first)).toBe(ACCOUNT_TEXT)

        host.router.plan = scripted(accountOfficial(), go())
        const second = await host.run({ sessionId: session, messages: [noid('TEST_ONLY step two')] })
        expect(kindOf(second)).toBe('stop')
        expect(textOf(second)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(2)
      } finally { await host.close() }
    })

    it('2.1c 没有 id 的同一步重做：不会走两次官方（官方总请求 = 1）', async () => {
      const host = await keysHost()
      try {
        const session = SessionId('atk033-noid-redo')
        const messages = [noid('TEST_ONLY same step')]
        host.router.plan = scripted(accountOfficial(), go())
        const first = await host.run({ sessionId: session, messages })
        expect(kindOf(first)).toBe('stop')
        expect(textOf(first)).toBe(ACCOUNT_TEXT)

        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: session, messages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1)
      } finally { await host.close() }
    })

    const u1 = prompt('TEST_ONLY u1')
    const a1 = assistant('a1')
    const u2 = prompt('TEST_ONLY u2')
    const beforeCompaction = [u1, a1, u2]
    const afterCompaction = [checkpoint('condensed u1 and a1'), u2]

    it('2.2 stepKey 直接断言：压缩前后同一步（u2 待答）不得因 checkpoint 插入而换 key【0.3.3 修复】', () => {
      expect(stepKey(afterCompaction)).toBe(stepKey(beforeCompaction))
    })

    it('2.2b 压缩前后的同一步重做：不得再走一次官方（官方总请求 = 1）【0.3.3 修复】', async () => {
      let messagesCalls = 0
      const host = await keysHost({
        messages: () => messagesCalls++ === 0
          ? textThenInBandError('half', 'overloaded_error', 'Overloaded')
          : messagesText('FROM-ACCOUNT-OFFICIAL-2'),
      })
      try {
        const session = SessionId('atk033-compact')
        host.router.plan = scripted(accountOfficial())
        const first = await host.run({ sessionId: session, messages: beforeCompaction })
        expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        expect(host.messagesFetches()).toBe(1)

        // DSH 压缩把 (u1, a1) 换成 checkpoint，u2 还是那一步；重做这一步
        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: session, messages: afterCompaction })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1)
      } finally { await host.close() }
    })

    it('2.2c 压缩后的新步仍是不同步：压缩前的步与压缩后的新步各自还能走官方一次', async () => {
      const host = await keysHost()
      try {
        const session = SessionId('atk033-compact-new')
        host.router.plan = scripted(accountOfficial())
        const pre = await host.run({ sessionId: session, messages: beforeCompaction })
        expect(kindOf(pre)).toBe('stop')
        expect(textOf(pre)).toBe(ACCOUNT_TEXT)

        const nextStep = [checkpoint('condensed u1 and a1'), u2, assistant('a2'), prompt('TEST_ONLY u3')]
        expect(stepKey(nextStep)).not.toBe(stepKey(beforeCompaction))
        expect(stepKey(nextStep)).not.toBe(stepKey(afterCompaction))
        host.router.plan = scripted(accountOfficial())
        const post = await host.run({ sessionId: session, messages: nextStep })
        expect(kindOf(post)).toBe('stop')
        expect(textOf(post)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(2)
      } finally { await host.close() }
    })

    it('2.3 从同一会话分支出来的新会话：同一步按会话隔离，各自可走官方一次；各自重做不再走官方', async () => {
      const host = await keysHost()
      try {
        const shared = [prompt('TEST_ONLY shared first')]
        host.router.plan = scripted(accountOfficial())
        const parent = await host.run({ sessionId: SessionId('atk033-parent'), messages: shared })
        expect(kindOf(parent)).toBe('stop')
        expect(textOf(parent)).toBe(ACCOUNT_TEXT)

        host.router.plan = scripted(accountOfficial())
        const branch = await host.run({ sessionId: SessionId('atk033-branch'), messages: shared })
        expect(kindOf(branch)).toBe('stop')
        expect(textOf(branch)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(2)

        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: SessionId('atk033-branch'), messages: shared })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(2)

        const nextStep = [shared[0]!, assistant('a1'), prompt('TEST_ONLY next in branch')]
        host.router.plan = scripted(accountOfficial())
        const next = await host.run({ sessionId: SessionId('atk033-branch'), messages: nextStep })
        expect(kindOf(next)).toBe('stop')
        expect(textOf(next)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(3)
      } finally { await host.close() }
    })

    it('2.3b 回退出来的新会话：改发的新消息是新步（不被旧会话/旧消息的标记挡住）；其重做也不再走官方', async () => {
      const host = await keysHost()
      try {
        const r1 = prompt('TEST_ONLY rewind u1')
        const ra1 = assistant('a1')
        const retracted = prompt('TEST_ONLY retracted')
        const edited = prompt('TEST_ONLY edited resend')
        const oldMessages = [r1, ra1, retracted]
        const newMessages = [r1, ra1, edited]
        expect(stepKey(newMessages)).not.toBe(stepKey(oldMessages))

        host.router.plan = scripted(accountOfficial())
        const parent = await host.run({ sessionId: SessionId('atk033-rewind-parent'), messages: oldMessages })
        expect(kindOf(parent)).toBe('stop')
        expect(textOf(parent)).toBe(ACCOUNT_TEXT)

        host.router.plan = scripted(accountOfficial())
        const child = await host.run({ sessionId: SessionId('atk033-rewind-child'), messages: newMessages })
        expect(kindOf(child)).toBe('stop')
        expect(textOf(child)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(2)

        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: SessionId('atk033-rewind-child'), messages: newMessages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(2)
      } finally { await host.close() }
    })
  })

  describe('3. 连续 1000 个不同步的记账：上限与释放（按 paid-steps.ts 实际行为断言）', () => {
    it('3a 记账有上限：连续 1000 个不同步全保留；到 1024 条封顶，第 1025 条挤掉最旧的（FIFO）', () => {
      const record = paidSteps()
      for (let i = 0; i < 1000; i++) record.add('s', `step-${i}`)
      expect(record.has('s', 'step-0')).toBe(true)
      expect(record.has('s', 'step-999')).toBe(true)
      for (let i = 1000; i < 1024; i++) record.add('s', `step-${i}`)
      expect(record.has('s', 'step-0')).toBe(true)
      expect(record.has('s', 'step-1023')).toBe(true)
      record.add('s', 'step-1024') // 1025th distinct mark
      expect(record.has('s', 'step-0')).toBe(false)
      expect(record.has('s', 'step-1')).toBe(true)
      expect(record.has('s', 'step-1024')).toBe(true)
      for (let i = 1025; i < 2000; i++) record.add('s', `step-${i}`) // 2000 distinct marks in total
      // Only the newest 1024 (step-976..step-1999) stay; an old step cannot keep the record growing.
      expect(record.has('s', 'step-975')).toBe(false)
      expect(record.has('s', 'step-976')).toBe(true)
      expect(record.has('s', 'step-1999')).toBe(true)
    })

    it('3b 上限跨会话共享：别的会话挤满 1024 条，本会话最旧的标记也会被挤掉（按实际行为：全局 FIFO，不按会话释放）', () => {
      const record = paidSteps()
      record.add('mine', '1:u1')
      for (let i = 0; i < 1023; i++) record.add(`other-${i}`, `1:u${i}`)
      expect(record.has('mine', '1:u1')).toBe(true) // exactly 1024 marks
      record.add('other-x', '1:ux')                  // 1025th mark evicts the globally oldest
      expect(record.has('mine', '1:u1')).toBe(false)
      expect(record.has('other-x', '1:ux')).toBe(true)
    })

    it('3c 真适配器：1024 个不同步各走官方一次后，第 1025 个不同步挤掉最旧标记；被挤掉的旧步重做会再被放行官方，仍在窗内的新步重做仍被拒', async () => {
      const host = await keysHost()
      try {
        const session = SessionId('atk033-cap')
        const first = prompt('TEST_ONLY cap step 0')
        let latest: RequestMessage = first
        host.router.plan = () => accountOfficial()
        for (let i = 0; i < 1025; i++) {
          latest = i === 0 ? first : prompt(`TEST_ONLY cap step ${i}`)
          const chunks = await host.run({ sessionId: session, messages: [latest] })
          expect(kindOf(chunks)).toBe('stop')
          expect(textOf(chunks)).toBe(ACCOUNT_TEXT)
        }
        expect(host.messagesFetches()).toBe(1025)

        // step 0 的标记已被第 1025 条挤出（MAX=1024）：重做 step 0 会再次走官方
        host.router.plan = scripted(accountOfficial(), go())
        const oldRedo = await host.run({ sessionId: session, messages: [first] })
        expect(kindOf(oldRedo)).toBe('stop')
        expect(textOf(oldRedo)).toBe(ACCOUNT_TEXT)
        expect(host.messagesFetches()).toBe(1026)

        // 仍在最近 1024 条里的 step 1024：重做被拒官方，改走 GO
        host.router.plan = scripted(accountOfficial(), go())
        const recentRedo = await host.run({ sessionId: session, messages: [latest] })
        expect(kindOf(recentRedo)).toBe('stop')
        expect(textOf(recentRedo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1026)
      } finally { await host.close() }
    }, 120_000)

    it('3d 会话结束（session/disposed）不释放记账：同会话同一步重做仍被拒官方（按实际行为：只靠 1024 上限回收）', async () => {
      const host = await keysHost()
      try {
        const session = SessionId('atk033-disposed')
        const messages = [prompt('TEST_ONLY disposed step')]
        host.router.plan = scripted(accountOfficial(), go())
        const first = await host.run({ sessionId: session, messages })
        expect(kindOf(first)).toBe('stop')
        expect(textOf(first)).toBe(ACCOUNT_TEXT)

        host.emit('session/disposed', { id: 'atk033-disposed' })
        host.router.plan = scripted(accountOfficial(), go())
        const redo = await host.run({ sessionId: session, messages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe(GO_TEXT)
        expect(host.messagesFetches()).toBe(1)
      } finally { await host.close() }
    })
  })
})
