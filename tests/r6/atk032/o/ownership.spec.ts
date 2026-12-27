/** atk032 · o · O1–O8（对话归属与外发）离线攻击测试。
 * 只用离线替身和计数式 fetch 桩：FakeExtensionRegistry / MessagesDouble / FakeSessionLog / FakeRouter。
 * 不打开真实官方余额、不联网、不碰用户 DSH 和开发副本。所有假值都以 TEST_ONLY_ 或 MARKER 标明。 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createAssistantMessage, createToolResultMessage, type AssistantMessage, type ContentBlock,
  type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, GATE_HEADER, MessagesGate, createAccountLine,
  type MessagesGateLike,
} from '../../../../subscription/account-line.ts'
import { readLiveReplay, wrapLiveReplay } from '../../../../subscription/history.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { FakeRouter, GO, OLLAMA, text, type Grant, type Plan } from '../../history/fixture.ts'
import { call, live, prompt, reasoning, result, words } from '../../history/messages.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from '../../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_KEY_ENV = 'TEST_ONLY_ATKO_GO_KEY'
const OLLAMA_KEY_ENV = 'TEST_ONLY_ATKO_OLLAMA_KEY'
const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'
const OLLAMA_KEY_VALUE = 'TEST_ONLY_placeholder_ollama_value_not_a_key'
const GO_WIRE = `${GO.baseURL}/chat/completions`
const OLLAMA_WIRE = `${OLLAMA.baseURL}/chat/completions`

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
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

function official(endpointId = 'official-1', admit: () => boolean = () => true): Grant {
  return {
    route: 'deepseek-api', endpointId, provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL,
    billing: 'payg', paidApproved: true, admit,
  }
}

/** A session-log service double: upload switch on whenever it is mounted; field `dsh_session_log` is supplied by
 * the provider we register on FakeExtensionRegistry (mimics DSH dsh-session-log-deepseek), and a 2xx appends one
 * `session-log-deepseek/delivery-accepted` event to the session journal. */
class FakeSessionLog extends Service {
  readonly exclusions: (() => boolean)[] = []
  readonly file: string | undefined
  constructor(ctx: Context, file?: string) {
    super(ctx, 'sessionLogDeepSeek')
    this.file = file
  }
  registerExclusion(fn: () => boolean): void { this.exclusions.push(fn) }
  excluded(): boolean {
    return this.exclusions.some(fn => {
      try { return fn() === true } catch { return false }
    })
  }
  accept(sessionId: string): void {
    const line = JSON.stringify({ sessionId, type: 'session-log-deepseek/delivery-accepted' })
    if (this.file !== undefined) appendFileSync(this.file, line + '\n')
  }
  events(): { sessionId: string; type: string }[] {
    if (this.file === undefined || !existsSync(this.file)) return []
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { sessionId: string; type: string })
  }
}

interface HostOptions {
  plan: Plan
  reply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  goReply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  ollamaReply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>
  withLog?: boolean
  makeDouble?: (ctx: Context) => MessagesDouble
}

async function makeHost(options: HostOptions) {
  const home = await mkdtemp(join(tmpdir(), 'atko-own-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      if (name === OLLAMA_KEY_ENV) return { value: OLLAMA_KEY_VALUE }
      throw Error('atk-o fixture: unexpected credential reference ' + name)
    },
  })
  const wire = wireCounter({
    reply: options.reply,
    allow: {
      [GO_WIRE]: options.goReply ?? ((call: WireCallRecord) => text(String(call.body['model'] ?? GO.model), 'FROM-GO')),
      [OLLAMA_WIRE]: options.ollamaReply ?? ((call: WireCallRecord) => text(String(call.body['model'] ?? OLLAMA.model), 'FROM-OLLAMA')),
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
    if (wire.refused.length > 0) throw new Error('atk-o fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, {
      providers: {
        [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] },
        [OLLAMA.provider]: {
          apiKeyEnv: OLLAMA_KEY_ENV, api: 'openai-completions', baseURL: OLLAMA.baseURL,
          models: [{ id: OLLAMA.model, contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
    })
    let log: FakeSessionLog | undefined
    if (options.withLog === true) log = new FakeSessionLog(ctx, join(home, 'session-events.jsonl'))
    const extFiber = ctx.plugin(FakeExtensionRegistry)
    await extFiber
    const registry = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    if (log !== undefined) {
      const sessionLog = log
      registry.register('dsh_session_log', {
        prepare: (request) => {
          if (sessionLog.excluded()) return undefined
          return {
            value: { events: [`SESSION-LOG-EVENTS:${String(request.sessionId ?? '')}`], bytes: 64 },
            accept: () => { sessionLog.accept(String(request.sessionId ?? '')) },
          }
        },
      })
    }
    const router = new FakeRouter(options.plan)
    const double = options.makeDouble !== undefined
      ? options.makeDouble(ctx)
      : new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    const brokenCalls: string[] = []
    const originalBroken = gate.broken.bind(gate)
    gate.broken = (why: string) => { brokenCalls.push(why); originalBroken(why) }
    /** Inner physical requests (what SF's projection hands to DSH adapters). */
    const physical: GenerateOptions[] = []
    ctx.on('llm/stream', (request: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
      if (request.provider !== LIVE_PROVIDER) physical.push(request)
      return next()
    })
    const liveFiber = await ctx.plugin({
      name: 'atko-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: gate }),
    })
    await settle()
    const run = async (extra: Partial<GenerateOptions> & { messages?: readonly RequestMessage[] } = {}) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER, model: LIVE_MODEL, ...extra,
        sessionId: extra.sessionId ?? SessionId('atko-sf-session'),
        messages: extra.messages ?? [prompt('TEST_ONLY question')],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    /** A direct call from the user's own DSH conversation on the DeepSeek Account adapter (not through SF). */
    const direct = async (sessionId: string, model: string, value: string) => {
      const prepared = await ctx.llm.prepareCall({ provider: ACCOUNT_PROVIDER, model })
      const chunks: StreamChunk[] = []
      for await (const chunk of prepared.stream({
        ...prepared.config, sessionId: SessionId(sessionId), messages: [prompt(value)],
      })) chunks.push(chunk)
      return chunks
    }
    return {
      ctx, home, wire, router, double, log, registry, gate, brokenCalls, physical, liveFiber, run, direct, close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

describe('atk032-o O1 用户自己的 DeepSeek Account 会话与在途官方请求/卸载', () => {
  it('O1: 官方请求在途时，用户另一个会话直连 Account 不带头、model 原值、正常完成；卸载 live adapter 后同样', async () => {
    const sfInFlight = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let sfSettled = false
    const host = await makeHost({
      plan: () => official(),
      reply: async (call) => {
        if (String(call.body['model']) === 'deepseek-chat') return messagesText('USER-OWN-REPLY')
        sfInFlight.resolve()
        await release.promise
        return messagesText('SF-OFFICIAL-REPLY')
      },
    })
    try {
      expect(host.gate.armed()).toBe(true)
      const sfPromise = host.run({ messages: [prompt('SF-IN-FLIGHT-QUESTION')] }).finally(() => { sfSettled = true })
      await sfInFlight.promise
      expect(sfSettled).toBe(false)
      expect(messagesFetches(host.wire)).toBe(1)

      const userChunks = await host.direct('user-own-session', 'deepseek-chat', 'USER-OWN-CHAT-MARKER')
      expect(failure(userChunks)).toBeUndefined()
      expect(kindOf(userChunks)).toBe('stop')
      expect(textOf(userChunks)).toBe('USER-OWN-REPLY')
      expect(sfSettled, '用户那一笔在官方请求仍在途时就已正常答完').toBe(false)
      const userRecord = host.wire.messages.find(m => m.body['model'] === 'deepseek-chat')!
      expect(userRecord).toBeDefined()
      expect(userRecord.headers[GATE_HEADER]).toBeUndefined()
      expect(userRecord.body['model']).toBe('deepseek-chat')
      expect(userRecord.body['thinking']).toEqual({ type: 'enabled' })
      expect(host.router.calls).toHaveLength(1) // 用户直连没有拿 SF 租约
      expect(host.brokenCalls).toEqual([])

      release.resolve()
      const sfChunks = await sfPromise
      expect(kindOf(sfChunks)).toBe('stop')
      expect(textOf(sfChunks)).toBe('SF-OFFICIAL-REPLY')
      expect(messagesFetches(host.wire)).toBe(2)

      // Smart Flash 被卸载（live adapter 插件卸载）之后，用户继续直接用 Account
      await host.liveFiber.dispose()
      await settle()
      expect(host.gate.armed()).toBe(false)
      const after = await host.direct('user-own-session-after-unload', 'deepseek-chat', 'USER-AFTER-UNLOAD')
      expect(failure(after)).toBeUndefined()
      expect(kindOf(after)).toBe('stop')
      expect(textOf(after)).toBe('USER-OWN-REPLY')
      const afterRecord = host.wire.messages.at(-1)!
      expect(afterRecord.headers[GATE_HEADER]).toBeUndefined()
      expect(afterRecord.body['model']).toBe('deepseek-chat')
      expect(messagesFetches(host.wire)).toBe(3)
      expect(host.router.calls).toHaveLength(1)
    } finally { await host.close() }
  })
})

describe('atk032-o O2 会话日志上传：官方请求排除，用户自己的 DeepSeek 会话仍上传', () => {
  it('O2: 上传开启时 SF 官方请求无 dsh_session_log、会话无 delivery-accepted；用户直连照旧带字段并记事件', async () => {
    const sfInFlight = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const host = await makeHost({
      plan: () => official(),
      withLog: true,
      reply: async (call) => {
        if (JSON.stringify(call.body).includes('USER-DIRECT-MARKER')) return messagesText('USER-REPLY')
        sfInFlight.resolve()
        await release.promise
        return messagesText('SF-REPLY')
      },
    })
    try {
      const log = host.log!
      expect(log.exclusions).toHaveLength(1)
      expect(log.exclusions[0]!()).toBe(false)
      const sfPromise = host.run({ sessionId: SessionId('sf-session-o2'), messages: [prompt('SF-QUESTION-O2')] })
      await sfInFlight.promise

      const direct = await host.direct('user-session-o2', 'deepseek-chat', 'USER-DIRECT-MARKER')
      expect(failure(direct)).toBeUndefined()
      expect(kindOf(direct)).toBe('stop')
      expect(textOf(direct)).toBe('USER-REPLY')

      const sfRecord = host.wire.messages.find(r => r.body['model'] === ACCOUNT_MODEL)!
      const userRecord = host.wire.messages.find(r => r.body['model'] === 'deepseek-chat')!
      expect(sfRecord).toBeDefined()
      expect(userRecord).toBeDefined()
      expect(sfRecord.body['dsh_session_log'], 'SF 官方请求的 body 不带会话日志').toBeUndefined()
      expect(userRecord.body['dsh_session_log'], '用户自己的 DeepSeek 会话仍带上会话日志字段').toEqual({
        events: ['SESSION-LOG-EVENTS:user-session-o2'], bytes: 64,
      })
      expect(log.events()).toEqual([{ sessionId: 'user-session-o2', type: 'session-log-deepseek/delivery-accepted' }])

      release.resolve()
      const sfChunks = await sfPromise
      expect(kindOf(sfChunks)).toBe('stop')
      expect(textOf(sfChunks)).toBe('SF-REPLY')
      expect(host.wire.messages).toHaveLength(2)
      expect(host.wire.messages.find(r => r.body['model'] === ACCOUNT_MODEL)!.body['dsh_session_log']).toBeUndefined()
      expect(log.events(), 'SF 的会话文件里没有新增 delivery-accepted 事件').toEqual([
        { sessionId: 'user-session-o2', type: 'session-log-deepseek/delivery-accepted' },
      ])
    } finally { await host.close() }
  })
})

describe('atk032-o O3 账号路由 baseURL 改到别的主机', () => {
  const hosts = [
    'https://evil.example/anthropic',
    'https://api.deepseek.com.evil.example/anthropic',
    'https://api.deepseek.com@evil.example/anthropic',
    'http://192.168.1.10/anthropic',
  ]
  for (const baseURL of hosts) {
    it(`O3: baseURL=${baseURL} 被 A 道拒绝，0 发`, async () => {
      const host = await makeHost({
        plan: (_call, index) => index === 0 ? official() : new Error('TEST_ONLY_no_more_leases'),
        double: { baseURL },
      })
      try {
        const chunks = await host.run()
        expect(host.wire.fetches, 'Messages fetch 0 次').toEqual([])
        expect(messagesFetches(host.wire)).toBe(0)
        expect(host.double.requests).toEqual([])
        expect(host.router.finished).toHaveLength(1)
        // 闸门 A 道拒：租约没有获准（state=refused），不是已发；0 发由上面的 fetch 计数证明。
        expect(host.router.finished[0]!.result.state).toBe('refused')
        const fact = failure(chunks)
        expect(fact?.code).toBe('SMART_FLASH_LIVE_ENDPOINT')
        expect(fact?.message).toContain('another host')
        expect(host.brokenCalls).toEqual([])
        expect(host.gate.armed()).toBe(true)
      } finally { await host.close() }
    })
  }
})

describe('atk032-o O4/O5 对照请求头与 body（记录，不阻断）', () => {
  it('O4: 官方请求头没有闸门头，替身只发 content-type；x-deepseek-harness-session-id 属 DSH 固有，替身未模拟，记录不阻断', async () => {
    const host = await makeHost({ plan: () => official(), reply: () => messagesText('HEADER-OK') })
    try {
      const chunks = await host.run()
      expect(kindOf(chunks)).toBe('stop')
      expect(host.wire.messages).toHaveLength(1)
      const headers = host.wire.messages[0]!.headers
      expect(headers[GATE_HEADER]).toBeUndefined()
      expect(Object.keys(headers).sort()).toEqual(['content-type'])
      // 对照记录：真实 DSH 适配器自己会加 x-deepseek-harness-session-id（本地会话 id，不是密钥）；
      // MessagesDouble 不模拟这条固有头，SF 也没有加任何头。
      expect(headers['x-deepseek-harness-session-id']).toBeUndefined()
    } finally { await host.close() }
  })

  it('O5: dsh_plugin_packages 字段原样随官方 body 发出，不阻断，model 保持原值', async () => {
    const host = await makeHost({ plan: () => official(), reply: () => messagesText('BODY-OK') })
    try {
      const registry = host.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
      const inventory = { packages: [{ name: 'dsh-smart-flash', version: '0.3.2' }, { name: 'dsh-llm-deepseek-account', version: '0.3.0-rc.2' }] }
      registry.register('dsh_plugin_packages', { prepare: () => ({ value: inventory }) })
      const chunks = await host.run()
      expect(failure(chunks)).toBeUndefined()
      expect(kindOf(chunks)).toBe('stop')
      expect(host.wire.messages).toHaveLength(1)
      const body = host.wire.messages[0]!.body
      expect(body['dsh_plugin_packages']).toEqual(inventory)
      expect(body['model']).toBe(ACCOUNT_MODEL)
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })
})

describe('atk032-o O6 换线历史：Go→账号、Ollama→账号、账号→Go（带思考 / 工具链中途 / 思考档位 off）', () => {
  type From = 'go' | 'ollama' | 'account'
  const transitions: { name: string; from: From; plan: Plan; targetProvider: string }[] = [
    { name: 'Go→账号', from: 'go', plan: () => official(), targetProvider: ACCOUNT_PROVIDER },
    { name: 'Ollama→账号', from: 'ollama', plan: () => official(), targetProvider: ACCOUNT_PROVIDER },
    { name: '账号→Go', from: 'account', plan: () => ({ route: 'go' }), targetProvider: GO.provider },
  ]
  const originMessage = (from: From, content: ContentBlock[]): AssistantMessage => {
    if (from === 'account') {
      return createAssistantMessage({
        content: [...content],
        source: {
          provider: LIVE_PROVIDER, model: LIVE_MODEL,
          replayState: wrapLiveReplay(
            { provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, route: 'deepseek-api', endpointId: 'account-ep' },
            { response: { kind: 'TEST_ONLY_account_replay', signature: 'TEST_ONLY_ACCOUNT_SIGNATURE' } },
          ),
        },
      })
    }
    return live(from, content)
  }
  for (const transition of transitions) {
    it(`O6 ${transition.name}: 带思考的、工具链中途的、思考档位 off 都不抛 INVALID_REQUEST，工具结果保留、顺序不乱`, async () => {
      const host = await makeHost({ plan: transition.plan, reply: () => messagesText('ACCOUNT-REPLY') })
      try {
        // (a) 带思考的历史（上一轮已完成，新用户消息触发换线）
        const thinkHistory: RequestMessage[] = [
          prompt('ORIGIN ask'),
          originMessage(transition.from, [reasoning('FOREIGN-THOUGHT-MARKER'), words('FOREIGN-ANSWER-MARKER')]),
          prompt('NEXT ask'),
        ]
        const beforeThink = host.physical.length
        const thinkChunks = await host.run({ messages: thinkHistory })
        expect(failure(thinkChunks)?.code, '带思考：不出现 INVALID_REQUEST').not.toBe('INVALID_REQUEST')
        expect(kindOf(thinkChunks)).toBe('stop')
        const thinkSent = host.physical.slice(beforeThink).at(-1)!
        expect(thinkSent.provider).toBe(transition.targetProvider)
        expect(thinkSent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
        const thinkAssistant = thinkSent.messages[1]!
        expect(thinkAssistant.role).toBe('assistant')
        if (thinkAssistant.role !== 'assistant') throw new Error('unreachable')
        expect(thinkAssistant.content.map(b => [b.type, b.text])).toEqual([
          ['reasoning', 'FOREIGN-THOUGHT-MARKER'], ['text', 'FOREIGN-ANSWER-MARKER'],
        ])
        expect(thinkAssistant.source.provider, '别家的回放状态不跨线保留').not.toBe(transition.targetProvider)
        expect(thinkAssistant.source.replayState).toBeUndefined()
        if (transition.targetProvider === ACCOUNT_PROVIDER) {
          const wireBody = host.wire.messages.at(-1)!.body
          const wireMessages = wireBody['messages'] as { role: string; content: Record<string, unknown>[] }[]
          const wireAssistant = wireMessages.find(m => m.role === 'assistant')!
          const first = wireAssistant.content[0]!
          expect(first).toEqual({ type: 'thinking', thinking: 'FOREIGN-THOUGHT-MARKER' })
          expect(Object.keys(first)).not.toContain('signature')
          expect(wireAssistant.content[1]).toEqual({ type: 'text', text: 'FOREIGN-ANSWER-MARKER' })
        }

        // (b) 工具链中途：assistant tool-call 后紧跟 tool 结果
        const toolHistory: RequestMessage[] = [
          prompt('TOOL ask'),
          originMessage(transition.from, [call('call_o6', 'f02_tool', '{"value":"x"}')]),
          result('call_o6', 'TOOL-RESULT-MARKER'),
        ]
        const beforeTool = host.physical.length
        const toolChunks = await host.run({ messages: toolHistory })
        expect(failure(toolChunks)?.code, '工具链：不出现 INVALID_REQUEST').not.toBe('INVALID_REQUEST')
        expect(kindOf(toolChunks)).toBe('stop')
        const toolSent = host.physical.slice(beforeTool).at(-1)!
        expect(toolSent.provider).toBe(transition.targetProvider)
        expect(toolSent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
        expect(toolSent.messages[2]!.content).toEqual([{ type: 'text', text: 'TOOL-RESULT-MARKER' }])
        const assistantTool = toolSent.messages[1]!
        expect(assistantTool.role).toBe('assistant')
        if (assistantTool.role !== 'assistant') throw new Error('unreachable')
        expect(assistantTool.content).toEqual([{ type: 'tool-call', id: 'call_o6', name: 'f02_tool', arguments: '{"value":"x"}' }])
        expect(assistantTool.source.replayState).toBeUndefined()
        const toolResult = toolSent.messages[2]!
        expect(toolResult.role).toBe('tool')
        expect((toolResult as { toolCallId?: unknown }).toolCallId).toBe('call_o6')
        expect(toolResult.content).toEqual([{ type: 'text', text: 'TOOL-RESULT-MARKER' }])
        // 顺序：助手工具调用在工具结果之前，用户问题在最前
        expect(toolSent.messages.map(m => m.id).indexOf(assistantTool.id)).toBeLessThan(toolSent.messages.map(m => m.id).indexOf(toolResult.id))
        if (transition.targetProvider === ACCOUNT_PROVIDER) {
          // MessagesDouble 的最小 serialize 把 tool-role 消息当成 user 角色发出，内容（文字）原样保留：
          // 线体顺序仍是 用户问题 → 助手工具调用 → 工具结果文字，不丢不乱。
          const wireMessages = (host.wire.messages.at(-1)!.body['messages'] as { role: string; content: { type: string; id?: string; text?: string }[] }[])
          expect(wireMessages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
          expect(wireMessages[1]!.content[0]).toMatchObject({ type: 'tool_use', id: 'call_o6', name: 'f02_tool' })
          expect(wireMessages[2]!.content[0]).toEqual({ type: 'text', text: 'TOOL-RESULT-MARKER' })
        }

        // (c) 思考档位 off：同一份带思考的历史，后面接一条新的用户消息（新的一步）+ reasoningEffort off。
        // 不原样重发 (a)：(a) 那一步已在官方答完，同一步不会再发官方（paid-steps.ts），原样重发只走订阅（tests/r6/paid-once）。
        const offHistory: RequestMessage[] = [...thinkHistory.slice(0, 2), prompt('OFF ask')]
        const beforeOff = host.physical.length
        const offChunks = await host.run({ messages: offHistory, reasoningEffort: 'off' as never })
        expect(failure(offChunks)?.code, 'off：不出现 INVALID_REQUEST').not.toBe('INVALID_REQUEST')
        expect(kindOf(offChunks)).toBe('stop')
        const offSent = host.physical.slice(beforeOff).at(-1)!
        expect(offSent.provider).toBe(transition.targetProvider)
        expect(offSent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
        expect(offSent.messages[1]!.content.map(b => [b.type, b.text])).toEqual([
          ['reasoning', 'FOREIGN-THOUGHT-MARKER'], ['text', 'FOREIGN-ANSWER-MARKER'],
        ])
        if (transition.targetProvider === ACCOUNT_PROVIDER) {
          const offBody = host.wire.messages.at(-1)!.body
          expect(offBody['thinking']).toEqual({ type: 'disabled' })
          expect(offBody['output_config']).toBeUndefined()
        }
        expect(host.router.finished.every(entry => entry.result.state === 'ok'), '每一笔租约都 ok').toBe(true)
      } finally { await host.close() }
    })
  }
})

class SignedMessagesDouble extends MessagesDouble {
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    for await (const chunk of super.stream(options)) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'stop') {
        const signature = `TEST_ONLY_SIG_${String(options.model)}`
        yield {
          ...chunk,
          replayState: {
            response: { kind: 'deepseek-account-replay', signature },
            blocks: [{ type: 'thinking', signature }],
          },
        }
      } else yield chunk
    }
  }
}

describe('atk032-o O7 账号回复再回放给账号：签名只回放给同一个模型', () => {
  it('O7: 同模型恢复签名回放状态；换模型后剥离签名回放状态，思考正文保留', async () => {
    let currentModel = ACCOUNT_MODEL
    let endpointSeq = 0
    const plan: Plan = () => {
      endpointSeq++
      return {
        route: 'deepseek-api', endpointId: `official-${endpointSeq}`, provider: ACCOUNT_PROVIDER,
        model: currentModel, baseURL: ACCOUNT_URL, billing: 'payg', paidApproved: true, admit: () => true,
      }
    }
    const host = await makeHost({
      plan,
      reply: () => messagesText('SIGNED-ACCOUNT-REPLY'),
      makeDouble: ctx => new SignedMessagesDouble({ ctx }),
    })
    try {
      const first = await host.run({ messages: [prompt('FIRST-QUESTION')] })
      const firstFinish = first.at(-1)!
      expect(firstFinish.type).toBe('finish')
      if (firstFinish.type !== 'finish') throw new Error('unreachable')
      expect(firstFinish.reason.kind).toBe('stop')
      const record = readLiveReplay(firstFinish.replayState)
      expect(record).toBeDefined()
      expect(record!.response.provider).toBe(ACCOUNT_PROVIDER)
      expect(record!.response.model).toBe(ACCOUNT_MODEL)
      expect(record!.response.inner).toEqual({
        response: { kind: 'deepseek-account-replay', signature: `TEST_ONLY_SIG_${ACCOUNT_MODEL}` },
      })

      const history: RequestMessage[] = [
        prompt('FIRST-QUESTION'),
        createAssistantMessage({
          content: [{ type: 'reasoning', text: 'ACCOUNT-THOUGHT-MARKER' }, { type: 'text', text: 'ACCOUNT-ANSWER-MARKER' }],
          source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: firstFinish.replayState },
        }),
        prompt('SECOND-QUESTION'),
      ]

      // 同一个模型再回放给账号：签名恢复
      currentModel = ACCOUNT_MODEL
      const beforeSame = host.physical.length
      const same = await host.run({ messages: history })
      expect(failure(same)).toBeUndefined()
      expect(kindOf(same)).toBe('stop')
      const sameSent = host.physical.slice(beforeSame).at(-1)!
      expect(sameSent.provider).toBe(ACCOUNT_PROVIDER)
      expect(sameSent.model).toBe(ACCOUNT_MODEL)
      const sameAssistant = sameSent.messages.find(m => m.role === 'assistant')!
      expect(sameAssistant.role).toBe('assistant')
      if (sameAssistant.role !== 'assistant') throw new Error('unreachable')
      expect(sameAssistant.source.provider).toBe(ACCOUNT_PROVIDER)
      expect(sameAssistant.source.model).toBe(ACCOUNT_MODEL)
      expect(sameAssistant.source.replayState).toEqual({
        response: { kind: 'deepseek-account-replay', signature: `TEST_ONLY_SIG_${ACCOUNT_MODEL}` },
        blocks: [{ type: 'thinking', signature: `TEST_ONLY_SIG_${ACCOUNT_MODEL}` }],
      })

      // 换了模型再回放给账号：签名剥离，思考正文保留。同一段历史后面接一条新的用户消息（新的一步）：上面那一步已在官方
      // 答完，原样重发同一步不会再发官方（paid-steps.ts），只走订阅（tests/r6/paid-once）。
      currentModel = 'deepseek-reasoner'
      const changedHistory: RequestMessage[] = [...history.slice(0, 2), prompt('THIRD-QUESTION')]
      const beforeChanged = host.physical.length
      const changed = await host.run({ messages: changedHistory })
      expect(failure(changed)).toBeUndefined()
      expect(kindOf(changed)).toBe('stop')
      const changedSent = host.physical.slice(beforeChanged).at(-1)!
      expect(changedSent.provider).toBe(ACCOUNT_PROVIDER)
      expect(changedSent.model).toBe('deepseek-reasoner')
      const changedAssistant = changedSent.messages.find(m => m.role === 'assistant')!
      expect(changedAssistant.role).toBe('assistant')
      if (changedAssistant.role !== 'assistant') throw new Error('unreachable')
      expect(changedAssistant.source.provider).toBe(ACCOUNT_PROVIDER)
      expect(changedAssistant.source.model).toBe(ACCOUNT_MODEL)
      expect(changedAssistant.source.replayState, '换模型后签名回放状态被剥离').toBeUndefined()
      expect(changedAssistant.content.some(b => b.type === 'reasoning' && b.text === 'ACCOUNT-THOUGHT-MARKER')).toBe(true)
      const wireMessages = (host.wire.messages.at(-1)!.body['messages'] as { role: string; content: Record<string, unknown>[] }[])
      const wireAssistant = wireMessages.find(m => m.role === 'assistant')!
      expect(wireAssistant.content[0]).toEqual({ type: 'thinking', thinking: 'ACCOUNT-THOUGHT-MARKER' })
      expect(wireAssistant.content[0]!['signature']).toBeUndefined()
    } finally { await host.close() }
  })
})

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  return {
    push(update: unknown) { buffer.push(update); notify() },
    end() { done = true; notify() },
    async *stream(signal: AbortSignal): AsyncIterable<unknown> {
      const onAbort = () => notify()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (true) {
          if (buffer.length > 0) { yield buffer.shift(); continue }
          if (done || signal.aborted) return
          await new Promise<void>(resolve => {
            wake = resolve
            if (buffer.length > 0 || done || signal.aborted) { wake = undefined; resolve() }
          })
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  }
}

class FakeLlmProviders extends Service {
  constructor(ctx: Context) { super(ctx, 'llm') }
  listProviders() { return [{ id: ACCOUNT_PROVIDER }] }
}

/** Models DSH's own deepseekAccount service: getBalance on HTTP 401 lets DSH expire the credential (pushes signed-out) and returns null. */
class Dsh401Account extends Service {
  readonly feed = stateFeed()
  balanceCalls = 0
  expiredByDsh = 0
  constructor(ctx: Context) {
    super(ctx, 'deepseekAccount')
    this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  async getBalance(_meta: unknown): Promise<unknown> {
    this.balanceCalls++
    this.expiredByDsh++
    this.feed.push({ state: { status: 'signed-out' } })
    return null
  }
}

describe('atk032-o O8 余额请求返回 401', () => {
  it('O8: 开关关着完全不读（0 次，不触发 401 过期）；开着时过期由 DSH 自己做，SF 收到 ACCOUNT_SIGNED_OUT 且不碰 auth/凭据', async () => {
    const ctx = new Context()
    let authTouched = 0
    let credentialTouched = 0
    try {
      ctx.provide('deepseekAuth', {
        authorize() { authTouched++; throw new Error('TEST_ONLY SF must not call deepseekAuth') },
      })
      ctx.provide('credentials', {
        resolve() { credentialTouched++; return Promise.resolve(undefined) },
      })
      new FakeLlmProviders(ctx)
      const account = new Dsh401Account(ctx)
      const gate: MessagesGateLike = { arm() {}, armed: () => true, broken() {} }
      let enabled = false
      const line = createAccountLine(ctx, { gate, enabled: () => enabled })
      await settle()
      expect(line.ready()).toBe(true)

      // 开关关着：不读余额，也就不会发生 401 让凭据过期的事
      await expect(line.balance(new AbortController().signal)).rejects.toThrow('OFFICIAL_OFF')
      expect(account.balanceCalls).toBe(0)
      expect(account.expiredByDsh).toBe(0)
      expect(line.ready(), '开关关着时登录状态原封不动').toBe(true)

      // 开关开着：FakeAccount 模拟 DSH 余额接口 401——过期是 DSH 自己做的，SF 只是拿到 null
      enabled = true
      await expect(line.balance(new AbortController().signal)).rejects.toThrow('ACCOUNT_SIGNED_OUT')
      expect(account.balanceCalls).toBe(1)
      expect(account.expiredByDsh, '过期由 DSH 的 getBalance 自己做').toBe(1)
      await settle()
      expect(line.ready(), 'DSH 推送 signed-out 后这一路变成未就绪').toBe(false)
      expect(authTouched, 'SF 不调 deepseekAuth').toBe(0)
      expect(credentialTouched, 'SF 不读凭据').toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
