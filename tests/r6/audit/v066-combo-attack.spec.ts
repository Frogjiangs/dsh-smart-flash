/**
 * Smart Flash 0.6.6 跨补丁组合缝对抗攻击测试套件
 *
 * 目标：专门攻击“每份 0.6.6 补丁单独看都对，合在一起才出错”的真实跨特性接缝，
 * 全部走真实宿主夹具（tests/r6/service/host-fixture.ts）与真实 Flash 插件，严禁外网/真实密钥。
 *
 * 覆盖 5 条主缝：
 *   - 缝 A：请求正在流的时候保存设置（改名、加号、删号、换密钥、停用、换绑）+ 排队中换密钥竞态 + 同号保温校验跨号来源
 *   - 缝 B：自定义商（Command Code、Synthetic）加号 × 503/断网 × 已耗尽 × 重启（含启动期 settings.describe() 延迟就绪叠加）
 *   - 缝 C：面板旧指定线路 × 删掉自定义商 × 同一地址两个名字 × 重启（含 store.unreadable 解锁前 document-updated 叠加）
 *   - 缝 D：独立配置行（@deepseek-ai/dsh-llm-pi-ai/provider）覆盖地址/密钥 × 查额密钥与发包密钥一致 × 换密钥立刻失效 × 保温隔离
 *   - 缝 E：官方余额关闭下，A～D 确定性随机组合跑 300 步状态机，官方替身/按量替身/停用后账号/耗尽商新请求数严格为 0
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  markAgentLoopRequest,
  type GenerateOptions, type RequestMessage, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { listSources, planAccount, settingsOps, suggestName, type DirectoryRow } from '../../../subscription/accounts.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_CHAT_URL } from '../../../subscription/profiles/builtin.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { sse } from '../history/fixture.ts'
import { followup, GO_MODEL, hostFixture, textReply } from '../service/host-fixture.ts'

const T0 = Date.UTC(2026, 11, 26, 16, 0, 0)
const GO_WIRE = GO_CHAT_URL + '/chat/completions'
const GO_USAGE = 'https://opencode.ai/inference/go/v1/usage'
const GO_MODELS = 'https://opencode.ai/inference/go/v1/models'
const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'
const CC_ORIGIN = 'https://api.commandcode.ai'
const CC_BASE = CC_ORIGIN + '/provider/v1'
const CC_WIRE = CC_BASE + '/chat/completions'
const CC_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
const SYN_ORIGIN = 'https://api.synthetic.new'
const SYN_BASE = SYN_ORIGIN + '/openai/v1'
const SYN_WIRE = SYN_BASE + '/chat/completions'
const SYN_MODEL = 'hf:deepseek-ai/DeepSeek-V4.1-Flash'
const DS_ORIGIN = 'https://api.deepseek.com'
const DS_BASE = DS_ORIGIN + '/v1'
const DS_WIRE = DS_BASE + '/chat/completions'
const RELAY_ORIGIN = 'https://relay.example'
const RELAY_BASE = RELAY_ORIGIN + '/v1'
const EVIL_URL = 'https://evil-shadow.example.com/v1'

const CUSTOM_GO = 'my-other-go'
const THIRD_GO = 'my-third-go'
const SHADOW_NS = 'work-override-row'

const TOOLS = [{
  name: 'list_files',
  description: '列出目录',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}]

type Host = Awaited<ReturnType<typeof hostFixture>>
type WireBody = Record<string, unknown> & {
  model: string
  max_tokens?: number
  max_completion_tokens?: number
  messages: Array<Record<string, unknown>>
}

const isWarmBody = (body: WireBody) => (body.max_tokens ?? body.max_completion_tokens) === 1

const cleanStack: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanStack.splice(0).reverse()) {
    try { await fn() } catch { /* run every cleanup */ }
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const goModelDef = () => ({
  id: GO_MODEL,
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  input: ['text', 'image'] as ('text' | 'image')[],
  reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: {
    supportsStore: false,
    supportsStrictMode: true,
    maxTokensField: 'max_tokens' as const,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: 'deepseek' as const,
  },
})

const customGoProfile = (apiKeyEnv: string, displayName = 'Custom Go', baseURL = GO_CHAT_URL): PiAiProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL,
  apiKeyEnv,
  models: [goModelDef()],
})

const commandCodeProfile = (apiKeyEnv: string, displayName = 'Command Code', baseURL = CC_BASE): PiAiProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL,
  apiKeyEnv,
  models: [{ id: CC_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
})

const syntheticProfile = (apiKeyEnv: string, displayName = 'Synthetic', baseURL = SYN_BASE): PiAiProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL,
  apiKeyEnv,
  models: [{ id: SYN_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
})

const officialProfile = (apiKeyEnv = 'FIXTURE_DS_KEY'): PiAiProviderProfile => ({
  displayName: 'DeepSeek Official',
  api: 'openai-completions',
  baseURL: DS_BASE,
  apiKeyEnv,
  models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
})

const relayProfile = (apiKeyEnv = 'FIXTURE_RELAY_KEY', displayName = 'Relay PAYG'): PiAiProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL: RELAY_BASE,
  apiKeyEnv,
  models: [{ id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
})

async function rpc(host: Host, sessionId: string, command: unknown): Promise<Record<string, unknown>> {
  return host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId, command },
  }) as Promise<Record<string, unknown>>
}

const rpcView = (host: Host, sessionId: string, command: LiveCommand = { kind: 'read' }) =>
  rpc(host, sessionId, command) as Promise<LiveView>

/** 构造可暂停在“流进行中（已发首块）”的可控 SSE 响应，用于测试请求正在流时改设置。 */
function controllableSse(
  model: string,
  firstDelta: object,
  tailFrames: ReadonlyArray<{ delta: object; finish?: string }>,
  usage = { prompt_tokens: 8_000, completion_tokens: 20, total_tokens: 8_020, prompt_tokens_details: { cached_tokens: 7_500 } },
) {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const enc = new TextEncoder()
  const chunk = (delta: object, finish: string | null = null, withUsage = false) => enc.encode(
    `data: ${JSON.stringify({
      id: `stream-${model}`, object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(withUsage ? { usage } : {}),
    })}\n\n`,
  )
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(chunk(firstDelta, null, false))
      started.resolve()
      await release.promise
      for (let i = 0; i < tailFrames.length; i++) {
        const f = tailFrames[i]!
        controller.enqueue(chunk(f.delta, f.finish ?? null, i === tailFrames.length - 1))
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return { response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }), started: started.promise, release: () => release.resolve() }
}

/** 直接按逻辑路由发送单步流并返回助手消息及终止块（保留完整 replayState，便于多步与跨号检验）。 */
async function sendStep(
  ctx: Host['ctx'],
  sessionId: string,
  messages: readonly RequestMessage[],
  opts: { tools?: unknown[]; reasoningEffort?: string; purpose?: string; timeoutMs?: number } = {},
) {
  const ac = new AbortController()
  const req = {
    provider: LIVE_PROVIDER,
    model: LIVE_MODEL,
    sessionId: SessionId(sessionId),
    messages: [...messages],
    signal: ac.signal,
    ...(opts.tools ? { tools: opts.tools } : {}),
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
  } as unknown as GenerateOptions
  markAgentLoopRequest(req)
  const parts = new BlockAssembler()
  let end: Extract<StreamChunk, { type: 'finish' }> | undefined
  let replyText = ''
  const timer = opts.timeoutMs !== undefined ? setTimeout(() => ac.abort(new Error('combo-step-timeout')), opts.timeoutMs) : undefined
  timer?.unref?.()
  try {
    for await (const chunk of ctx.llm.stream(req)) {
      parts.push(chunk)
      if (chunk.type === 'text-delta') replyText += chunk.text
      if (chunk.type === 'finish') end = chunk
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
  const assistant = end && end.reason.kind !== 'error' && end.reason.kind !== 'aborted'
    ? createAssistantMessage({
        content: parts.blocks(),
        source: { kind: 'model', provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: end.replayState } as never,
      })
    : undefined
  return { end, replyText, assistant }
}

/** 挂载覆盖同名供应商的独立 `@deepseek-ai/dsh-llm-pi-ai/provider` 配置行，并返回实时更新函数。 */
async function mountStandaloneOverride(
  ctx: Context,
  opts: {
    provider: string
    apiKeyEnv: string
    baseURL: string
    models: Array<Record<string, unknown>>
    ns?: string
    displayName?: string
    headers?: Record<string, string>
  },
) {
  const ns = opts.ns ?? SHADOW_NS
  const config: Record<string, unknown> = {
    provider: opts.provider,
    api: 'openai-completions',
    baseURL: opts.baseURL,
    apiKeyEnv: opts.apiKeyEnv,
    displayName: opts.displayName ?? `独立覆盖 ${opts.provider}`,
    models: opts.models,
    ...(opts.headers ? { headers: opts.headers } : {}),
  }
  const options = { id: ns, name: '@deepseek-ai/dsh-llm-pi-ai/provider', config }
  const row = ctx.plugin(ProviderRow, config as never)
  const entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx, data: [options] } }
  Object.assign(row.ctx.fiber, { entry })
  const editor = (ctx as unknown as { configEditor: { configuration(): unknown[] } }).configEditor
  const original = editor.configuration.bind(editor)
  vi.spyOn(editor, 'configuration').mockImplementation(() => [
    ...original(),
    { entry, inherited: {}, override: options.config, inserted: false } as never,
  ])
  const fiber = await row

  const near = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/cordis')))
  const { updateVolatile } = await import(pathToFileURL(near.resolve('@deepseek-ai/cosmokit')).href) as {
    updateVolatile(target: unknown, source: unknown): void
  }
  return async (...[field, value]: ['apiKeyEnv' | 'baseURL' | 'displayName', string] | ['headers', Record<string, string>]) => {
    const next = { ...options.config, [field]: value }
    const candidate = fiber.resolveConfig(next) as Record<string, unknown>
    updateVolatile((fiber.effectiveConfig as Record<string, unknown>)[field], candidate[field])
    options.config = next
    const scope = Object.assign(Object.create(fiber.ctx), { [Context.filter]: (owner: Context) => owner.fiber === fiber })
    ctx.emit(scope, 'loader/volatile-update' as never, [[field]] as never)
    // 与真实 DSH SettingsForms.write() / config-reload 一致：刷新表单描述符，触发真实的 settings/document-updated(ns, rev)
    ctx.settings.describe({ redactSecrets: true })
  }
}

// =============================================================================
// 缝 A：请求正在流的时候保存设置（改名、加号、删号、换密钥、停用、换绑）+ 排队竞态 + 同号保温校验
// =============================================================================
describe('缝 A · 请求正在流的时候保存设置（改名、加号、删号、换密钥、停用、换绑）与世代竞态', () => {
  it('A1 · 请求在流期间依次保存设置（改名、加号、停用、删号、换绑）：在流请求正常收尾、名额归 0、下一条按最新生效配置路由且停用/已删账号 0 新请求', async () => {
    const keys = { A: 'offline-a1-go-a', B: 'offline-a1-go-b', C: 'offline-a1-go-c', D: 'offline-a1-go-d' }
    const THOUGHT_A = 'A1-在流思考-主号原始'
    const THOUGHT_B = 'A1-在流思考-二号原始'
    const posts: Array<{ key: string; warm: boolean; body: WireBody }> = []
    let nextHold: ReturnType<typeof controllableSse> | undefined

    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: {
        [CUSTOM_GO]: customGoProfile('KEY_B', '自定义二号'),
        [THIRD_GO]: customGoProfile('KEY_C', '自定义三号'),
        deepseek: officialProfile(),
      },
      credentials: { A10_FIXTURE_GO: keys.A, KEY_B: keys.B, KEY_C: keys.C, KEY_D: keys.D, FIXTURE_DS_KEY: 'offline-a1-ds' },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    let officialHits = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const body = await req.json() as WireBody
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        posts.push({ key, warm: isWarmBody(body), body })
        if (nextHold) {
          const cur = nextHold
          nextHold = undefined
          return cur.response
        }
        return sse(body.model, [{ delta: { role: 'assistant', content: `reply-${key}` } }, { delta: {}, finish: 'stop' }])
      }
      return inner(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-a1'
    await host.create(sid)
    const initView = await rpcView(host, sid)
    const plan = structuredClone(initView.endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = ep.route === 'go'
    plan.groups.push({ id: 'go-b', route: 'go', label: '二号', limit: 2 })
    plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-b', label: '二号', limit: 2, enabled: true, providerRef: CUSTOM_GO })
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await rpcView(host, sid, { kind: 'setLimitMode', groupId: 'go-b', mode: 'fixed', limit: 2 })
    await rpcView(host, sid, { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-b'] } })

    // 1) 主号 go-1 正在流期间：改名（displayName + label）+ 加号（bindAccount 增加四号）+ 停用 go-1！
    const stream1 = controllableSse(GO_MODEL, { role: 'assistant', reasoning_content: THOUGHT_A }, [
      { delta: { content: '第一笔完整收尾' } }, { delta: {}, finish: 'stop' },
    ])
    nextHold = stream1
    const run1 = sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'stream-1' }] })], { timeoutMs: 5_000 })
    await stream1.started
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(1)

    // 在流期间：改显示名、改面板名、DSH 新增四号并 bindAccount、停用正在流的 go-1
    await host.ctx.settings.mutate('llm-pi-ai' as never, [
      { op: 'set', path: ['providers', 'opencode-go', 'displayName'], value: '重命名主号' },
      { op: 'set', path: ['providers', 'my-fourth-go'], value: customGoProfile('KEY_D', '自定义四号') },
    ] as never)
    await rpcView(host, sid, { kind: 'changePlan', change: { group: 'go-main', set: { label: '主号新名' } } })
    const bound = await rpc(host, sid, {
      kind: 'bindAccount', route: 'go', ref: 'my-fourth-go', label: '自定义四号', source: 'opencode-go', share: false,
    })
    expect(bound).toMatchObject({ verified: true })
    await rpcView(host, sid, { kind: 'changePlan', change: { key: 'go-1', set: { enabled: false } } })

    // 放行在流请求：必须正常收尾且名额完整归还 0
    stream1.release()
    const res1 = await run1
    expect(res1.end?.reason.kind).toBe('stop')
    expect(res1.replyText).toBe('第一笔完整收尾')
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(0)

    // 下一条请求必须去 go-2（已停用的 go-1 严禁收到任何新请求）
    const postsAfterDisableA = posts.length
    const res2 = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'after-disable-a' }] })], { timeoutMs: 5_000 })
    expect(res2.end?.reason.kind).toBe('stop')
    expect(posts.slice(postsAfterDisableA).map(p => p.key)).toEqual([keys.B])

    // 2) go-2 正在流期间：换绑 go-2 到 THIRD_GO（KEY_C），并删除 go-4（my-fourth-go）！
    const stream2 = controllableSse(GO_MODEL, { role: 'assistant', reasoning_content: THOUGHT_B }, [
      { delta: { tool_calls: [{ index: 0, id: 'call_a1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } },
      { delta: {}, finish: 'tool_calls' },
    ])
    nextHold = stream2
    const ask2 = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'stream-2-rebind' }] })]
    const run2 = sendStep(host.ctx, sid, ask2, { tools: TOOLS, reasoningEffort: 'high', timeoutMs: 5_000 })
    await stream2.started
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(1)

    // 在流期间：换绑 go-2 的 providerRef 为 my-third-go（KEY_C），同时移除四号
    const ep4 = (await rpcView(host, sid)).endpointPlan.endpoints.find(e => e.providerRef === 'my-fourth-go')!
    await rpcView(host, sid, { kind: 'changePlan', change: { key: 'go-2', set: { providerRef: THIRD_GO } } })
    await rpcView(host, sid, { kind: 'changePlan', change: { remove: [ep4.id], seen: ['my-fourth-go'] } })

    stream2.release()
    const res2b = await run2
    expect(res2b.end?.reason.kind).toBe('tool-calls')
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(0)

    // 紧接着续步：必须去换绑后的 THIRD_GO（KEY_C），旧二号（KEY_B）与四号（KEY_D）均 0 新请求，且旧二号思考 THOUGHT_B 严禁带给换绑后的 KEY_C！
    const cut = posts.length
    const hist2 = [
      ...ask2,
      res2b.assistant!,
      createToolResultMessage({ callId: 'call_a1' as ToolCallId, content: [{ type: 'text', text: 'ok' }], isError: false }),
    ]
    const res3 = await sendStep(host.ctx, sid, hist2, { tools: TOOLS, reasoningEffort: 'high', timeoutMs: 5_000 })
    expect(res3.end?.reason.kind).toBe('stop')
    expect(posts.slice(cut).map(p => p.key)).toEqual([keys.C])
    expect(JSON.stringify(posts.at(-1)!.body.messages)).not.toContain(THOUGHT_B)
    expect(posts.slice(postsAfterDisableA).filter(p => p.key === keys.A)).toEqual([])
    expect(posts.slice(cut).filter(p => p.key === keys.B || p.key === keys.D)).toEqual([])
    expect(officialHits).toBe(0)
  })

  it('A2 · 请求在流期间原地换密钥（changeCredential）与改 apiKeyEnv：在流正常收尾、名额归 0，换钥前旧思考绝不带给换过密钥的同号或跨号，也不保温泄露', async () => {
    const keys = { A1: 'offline-a2-go-a1', A2: 'offline-a2-go-a2', B1: 'offline-a2-go-b1', B2: 'offline-a2-go-b2' }
    const THOUGHT_INFLIGHT = 'A2-换钥前在流产出的私有思考'
    const posts: Array<{ key: string; warm: boolean; body: WireBody }> = []
    let nextHold: ReturnType<typeof controllableSse> | undefined

    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: { [CUSTOM_GO]: customGoProfile('KEY_B', '自定义二号') },
      credentials: { A10_FIXTURE_GO: keys.A1, KEY_B: keys.B1, KEY_B_NEXT: keys.B2 },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const body = await req.json() as WireBody
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        posts.push({ key, warm: isWarmBody(body), body })
        if (nextHold) {
          const cur = nextHold
          nextHold = undefined
          return cur.response
        }
        return sse(body.model, [{ delta: { role: 'assistant', content: `ok-${key}` } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 5 })
      }
      return inner(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-a2'
    await host.create(sid)
    const plan = structuredClone((await rpcView(host, sid)).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = ep.route === 'go'
    plan.groups.push({ id: 'go-b', route: 'go', label: '二号', limit: 2 })
    plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-b', label: '二号', limit: 2, enabled: true, providerRef: CUSTOM_GO })
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await rpcView(host, sid, { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-b'] } })

    // 1) go-1 (A1) 正在流输出 THOUGHT_INFLIGHT + tool_call 时，原地把 A1 换成 A2，并把 go-2 改 apiKeyEnv 为 KEY_B_NEXT (B2)
    const stream1 = controllableSse(GO_MODEL, { role: 'assistant', reasoning_content: THOUGHT_INFLIGHT }, [
      { delta: { tool_calls: [{ index: 0, id: 'call_a2', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } },
      { delta: {}, finish: 'tool_calls' },
    ])
    nextHold = stream1
    const ask1 = [createSystemMessage('ctx '.repeat(700)), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'list' }] })]
    const run1 = sendStep(host.ctx, sid, ask1, { tools: TOOLS, reasoningEffort: 'high' })
    await stream1.started
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(1)

    // 在流期间同时轮换源账号密钥（A1 -> A2）与目标账号引用（KEY_B -> KEY_B_NEXT）
    host.changeCredential('A10_FIXTURE_GO', keys.A2)
    await host.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'KEY_B_NEXT' }] as never)
    await settle()

    stream1.release()
    const res1 = await run1
    expect(res1.end?.reason.kind).toBe('tool-calls')
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(0)

    // 2) 同号续步落到换过密钥的 go-1 (A2)：严禁携带换钥前 A1 的思考 THOUGHT_INFLIGHT！
    const hist = [
      ...ask1,
      res1.assistant!,
      createToolResultMessage({ callId: 'call_a2' as ToolCallId, content: [{ type: 'text', text: 'a.txt' }], isError: false }),
    ]
    const stepSame = await sendStep(host.ctx, sid, hist, { tools: TOOLS, reasoningEffort: 'high' })
    expect(stepSame.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)!.key).toBe(keys.A2)
    expect(JSON.stringify(posts.at(-1)!.body.messages)).not.toContain(THOUGHT_INFLIGHT)

    // 3) 占满 go-1 让其切到换过 apiKeyEnv 的 go-2 (B2)：同样严禁携带换钥前 THOUGHT_INFLIGHT！
    const holdA = controllableSse(GO_MODEL, { role: 'assistant', content: 'holding' }, [{ delta: {}, finish: 'stop' }])
    nextHold = holdA
    await host.create('seam-a2-hold')
    const holding = sendStep(host.ctx, 'seam-a2-hold', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hold' }] })])
    await holdA.started

    const stepCross = await sendStep(host.ctx, sid, hist, { tools: TOOLS, reasoningEffort: 'high' })
    expect(stepCross.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)!.key).toBe(keys.B2)
    expect(JSON.stringify(posts.at(-1)!.body.messages)).not.toContain(THOUGHT_INFLIGHT)

    // 4) 推进保温周期：绝不能把 THOUGHT_INFLIGHT 保温给任何换过密钥的账号
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS + 1_000)
    for (let i = 0; i < 20; i++) await settle()
    expect(posts.filter(p => p.warm && JSON.stringify(p.body.messages).includes(THOUGHT_INFLIGHT))).toEqual([])

    holdA.release()
    await holding
    expect((await rpcView(host, sid)).capacity.totalInFlight).toBe(0)
  })

  it('A3 · [跨补丁真问题 · Bug 3] 排队等待期间原地换密钥（credentials/reference-updated）：监听器顺序不得给新密钥签发旧世代戳而误剥离新密钥本轮 Step 2 思考', async () => {
    // 防止 index.ts:130 先调 lines.invalidateProviders() 唤醒排队请求签发旧 replayEpoch(run:0)，
    // 后 index.ts:371 才调 lines.accountsChanged(r) 把 replayGen 推到 1，导致新密钥自己的 Step 1 思考在 Step 2 被误剥离！
    const keys = { A1: 'offline-a3-go-a1', A2: 'offline-a3-go-a2' }
    const THOUGHT_OLD = 'A3-旧密钥A1思考-必须剥离'
    const THOUGHT_NEW = 'A3-新密钥A2自己产出的思考-Step2必须保留'
    const posts: Array<{ key: string; body: WireBody }> = []
    let failWith503 = false
    let step1Done = false

    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A1 },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const body = await req.json() as WireBody
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        posts.push({ key, body })
        if (failWith503) {
          return Response.json({ error: { message: 'upstream overloaded' } }, { status: 503, headers: { 'retry-after': '30' } })
        }
        const lastRaw = JSON.stringify(body.messages.at(-1) ?? '')
        if (lastRaw.includes('SEED_OLD_KEY')) {
          return sse(body.model, [
            { delta: { role: 'assistant', reasoning_content: THOUGHT_OLD } },
            { delta: { content: 'old-reply' } },
            { delta: {}, finish: 'stop' },
          ])
        }
        if (body.messages.at(-1)?.role === 'tool') {
          return sse(body.model, [{ delta: { role: 'assistant', content: 'step2-done' } }, { delta: {}, finish: 'stop' }])
        }
        step1Done = true
        return sse(body.model, [
          { delta: { role: 'assistant', reasoning_content: THOUGHT_NEW } },
          { delta: { tool_calls: [{ index: 0, id: 'call_a3', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } },
          { delta: {}, finish: 'tool_calls' },
        ])
      }
      return inner(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-a3'
    await host.create(sid)
    const plan = structuredClone((await rpcView(host, sid)).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = ep.route === 'go'
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })

    // 1) 先用旧密钥 A1 完成第 1 轮（产出 THOUGHT_OLD，并播种 state.bindings）
    const askOld = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SEED_OLD_KEY' }] })]
    const oldRes = await sendStep(host.ctx, sid, askOld, { reasoningEffort: 'high' })
    expect(oldRes.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)!.key).toBe(keys.A1)

    // 2) 让 go-1 遇 503 进入 30 秒冷却，发第 2 轮 Step 1 使其进入 state.queue 排队等待
    failWith503 = true
    const queuedAsk = [
      ...askOld,
      oldRes.assistant!,
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'NEW_TURN_QUEUED' }] }),
    ]
    const queuedRun = sendStep(host.ctx, sid, queuedAsk, { tools: TOOLS, reasoningEffort: 'high' })
    // 等待第一次 503 完成并进入冷却排队
    for (let i = 0; i < 40; i++) await settle()
    expect(posts.filter(p => p.key === keys.A1).length).toBeGreaterThanOrEqual(2)
    expect(step1Done).toBe(false)

    // 3) 请求正在排队等待时，原地更换密钥 A1 -> A2（触发 credentials/reference-updated）！
    failWith503 = false
    host.changeCredential('A10_FIXTURE_GO', keys.A2)
    for (let i = 0; i < 40; i++) await settle()
    const step1 = await queuedRun
    expect(step1.end?.reason.kind).toBe('tool-calls')
    expect(posts.at(-1)!.key).toBe(keys.A2)
    // 旧密钥 A1 的思考必须已被剥离
    expect(JSON.stringify(posts.at(-1)!.body.messages)).not.toContain(THOUGHT_OLD)

    // 4) 紧接着同一轮工具返回后的 Step 2 仍在同一个新密钥 A2 上执行：
    //    新密钥 A2 自己刚刚生成的 THOUGHT_NEW 必须完整保留，绝不能因旧 replayEpoch 被误剥离！
    const step2Msgs = [
      ...queuedAsk,
      step1.assistant!,
      createToolResultMessage({ callId: 'call_a3' as ToolCallId, content: [{ type: 'text', text: 'a.txt' }], isError: false }),
    ]
    const step2 = await sendStep(host.ctx, sid, step2Msgs, { tools: TOOLS, reasoningEffort: 'high' })
    expect(step2.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)!.key).toBe(keys.A2)
    const sentMessages = posts.at(-1)!.body.messages
    expect(JSON.stringify(sentMessages)).not.toContain(THOUGHT_OLD)
    expect(
      sentMessages.filter(m => m.role === 'assistant').map(m => m.reasoning_content),
      '新密钥 A2 在 Step 1 产出的思考链在同轮 Step 2 必须保留（不得因监听器顺序贴错旧 replayEpoch 而误剥离）',
    ).toContain(THOUGHT_NEW)
  })

  it('A4 · [跨补丁真问题 · Bug 4] 跨号续跑登记保温后原号换密钥：SessionWarmer 同号保温必须校验 replayOrigins，不得继续保温含原号旧思考的失效前缀', async () => {
    // 防止第 1 轮在 go-1(A1) 产出 THOUGHT_A1、第 2 轮满载切到 go-2(B1) 复用后，
    // go-1 换密钥 A1->A2 时 SessionWarmer 在 go-2 上走 same===true 跳过 replayOrigins 检查，继续发含 THOUGHT_A1 的保温请求！
    const keys = { A1: 'offline-a4-go-a1', A2: 'offline-a4-go-a2', B1: 'offline-a4-go-b1' }
    const THOUGHT_A1 = 'A4-原号A1私有思考-换钥后严禁继续保温'
    const posts: Array<{ key: string; warm: boolean; body: WireBody }> = []
    let nextHold: ReturnType<typeof controllableSse> | undefined

    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: { [CUSTOM_GO]: customGoProfile('KEY_B', '自定义二号') },
      credentials: { A10_FIXTURE_GO: keys.A1, KEY_B: keys.B1 },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const body = await req.json() as WireBody
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        posts.push({ key, warm: isWarmBody(body), body })
        if (nextHold) { const cur = nextHold; nextHold = undefined; return cur.response }
        const warm = isWarmBody(body)
        if (warm) return sse(body.model, [{ delta: { role: 'assistant', content: 'w' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
        const lastRaw = JSON.stringify(body.messages.at(-1) ?? '')
        if (body.messages.at(-1)?.role === 'tool') {
          return sse(body.model, [{ delta: { role: 'assistant', content: 'turn-done' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 10 })
        }
        return sse(body.model, [
          { delta: { role: 'assistant', reasoning_content: lastRaw.includes('TURN1') ? THOUGHT_A1 : '第二轮思考' } },
          { delta: { tool_calls: [{ index: 0, id: lastRaw.includes('TURN1') ? 'c1' : 'c2', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } },
          { delta: {}, finish: 'tool_calls' },
        ], { prompt: 8_000, completion: 10 })
      }
      return inner(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-a4'
    await host.create(sid)
    const plan = structuredClone((await rpcView(host, sid)).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = ep.route === 'go'
    plan.groups.push({ id: 'go-b', route: 'go', label: '二号', limit: 2 })
    plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-b', label: '二号', limit: 2, enabled: true, providerRef: CUSTOM_GO })
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await rpcView(host, sid, { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-b'] } })

    // 第 1 轮在 go-1 (A1) 完成，产生带 THOUGHT_A1 的历史
    const t1Ask = [createSystemMessage('context '.repeat(700)), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN1' }] })]
    const t1Call = await sendStep(host.ctx, sid, t1Ask, { tools: TOOLS, reasoningEffort: 'high' })
    const t1Done = [...t1Ask, t1Call.assistant!, createToolResultMessage({ callId: 'c1' as ToolCallId, content: [{ type: 'text', text: 'a.txt' }], isError: false })]
    const t1Ans = await sendStep(host.ctx, sid, t1Done, { tools: TOOLS, reasoningEffort: 'high' })
    expect(posts.at(-1)!.key).toBe(keys.A1)

    // 占满 go-1，第 2 轮切到 go-2 (B1) 完成（合法跨号复用 THOUGHT_A1 并登记 SessionWarmer，entry.endpointId = go-2）
    const holdA = controllableSse(GO_MODEL, { role: 'assistant', content: 'busy' }, [{ delta: {}, finish: 'stop' }])
    nextHold = holdA
    await host.create('seam-a4-hold')
    const holding = sendStep(host.ctx, 'seam-a4-hold', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hold' }] })])
    await holdA.started

    const t2Ask = [...t1Done, t1Ans.assistant!, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN2' }] })]
    const t2Call = await sendStep(host.ctx, sid, t2Ask, { tools: TOOLS, reasoningEffort: 'high' })
    const t2Done = [...t2Ask, t2Call.assistant!, createToolResultMessage({ callId: 'c2' as ToolCallId, content: [{ type: 'text', text: 'b.txt' }], isError: false })]
    await sendStep(host.ctx, sid, t2Done, { tools: TOOLS, reasoningEffort: 'high' })
    expect(posts.at(-1)!.key).toBe(keys.B1)
    expect(JSON.stringify(posts.at(-1)!.body.messages)).toContain(THOUGHT_A1)
    holdA.release()
    await holding

    // 轮换原号 go-1 的密钥 A1 -> A2（go-2 本身密钥 B1 未变）
    host.changeCredential('A10_FIXTURE_GO', keys.A2)
    await settle()

    // 推进保温周期：SessionWarmer 落在 go-2 (same===true) 时，严禁继续保温携带原号旧思考 THOUGHT_A1 的失效前缀！
    const cut = posts.length
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS + 1_000)
    for (let i = 0; i < 20; i++) await settle()
    const leakedWarms = posts.slice(cut).filter(p => p.warm && JSON.stringify(p.body.messages).includes(THOUGHT_A1))
    expect(leakedWarms, '原号 A1 换密钥后，SessionWarmer 在二号 B1 上同号保温也不得继续发送含原号旧思考 THOUGHT_A1 的前缀').toEqual([])
  })
})

// =============================================================================
// 缝 B：自定义商（Command Code、Synthetic）加号 × 503/断网 × 已耗尽 × 重启
// =============================================================================
describe('缝 B · 自定义商（Command Code、Synthetic）加号 × 503/断网 × 已耗尽 × 重启', () => {
  type CustomMode = 'ok' | 'exhausted' | '503' | 'offline' | 'hold'

  it.each([
    { vendor: 'command-code' as const, providerId: 'command-code', model: CC_MODEL, baseURL: CC_BASE, origin: CC_ORIGIN, wire: CC_WIRE, keyEnv: 'SEAM_B_CC1' },
    { vendor: 'synthetic' as const, providerId: 'synthetic', model: SYN_MODEL, baseURL: SYN_BASE, origin: SYN_ORIGIN, wire: SYN_WIRE, keyEnv: 'SEAM_B_SYN1' },
  ])('B1 · $vendor：一号已耗尽 × bindAccount 加二号遇 503/断网变 unread × 两号均耗尽后重启在 503/断网/挂起期间 0 请求 × 恢复后自动用回来', async ({ vendor, providerId, model, baseURL, origin, wire, keyEnv }) => {
    const key1 = `offline-b1-${vendor}-1`, key2 = `offline-b1-${vendor}-2`, keyDs = `offline-b1-ds`
    const modeByKey: Record<string, CustomMode> = { [key1]: 'exhausted', [key2]: '503' }
    const held: Array<() => void> = []
    const chatHits: Array<{ auth: string | null }> = []
    let officialHits = 0

    const profile = vendor === 'command-code' ? commandCodeProfile(keyEnv) : syntheticProfile(keyEnv)
    const host = await hostFixture(c => textReply(c.body.model, 'unexpected-go'), {
      mutable: true,
      providers: { [providerId]: profile, deepseek: officialProfile('SEAM_B_DS') } as never,
      credentials: { [keyEnv]: key1, SEAM_B_DS: keyDs },
    })
    cleanStack.push(async () => {
      for (const r of held.splice(0)) r()
      await host.close()
    })

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.url.startsWith(origin)) {
        const auth = req.headers.get('authorization')
        const tok = auth?.replace(/^Bearer\s+/i, '') ?? ''
        const m = modeByKey[tok] ?? 'ok'
        if (req.method === 'POST' && req.url === wire) {
          chatHits.push({ auth })
          return textReply(model, `REPLY-${vendor}-${tok}`)
        }
        if (req.url.endsWith('/subscriptions') || req.url.endsWith('/summary')) {
          return m === 'offline' ? Promise.reject(new TypeError('fetch failed')) : Response.json({}, { status: 404 })
        }
        if (m === 'hold') {
          await new Promise<void>((resolve, reject) => {
            held.push(resolve)
            req.signal.addEventListener('abort', () => reject(req.signal.reason ?? new Error('aborted')), { once: true })
          })
          return vendor === 'command-code'
            ? Response.json({ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: 0 } } })
            : Response.json({ subscription: { requests: 135, limit: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
        }
        if (m === 'offline') throw new TypeError('fetch failed')
        if (m === '503') return new Response('503', { status: 503 })
        if (m === 'exhausted') {
          return vendor === 'command-code'
            ? Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: 0 } } })
            : Response.json({ subscription: { requests: 135, limit: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
        }
        return vendor === 'command-code'
          ? Response.json({ credits: { monthlyCredits: 30, freeCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: 0 } } })
          : Response.json({ subscription: { requests: 5, limit: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
      }
      return inner(req)
    })

    let flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    cleanStack.push(() => flash.dispose())
    const sid = `seam-b1-${vendor}`
    await host.create(sid)

    // 关闭 Go/Ollama，仅加入一号并确认已耗尽
    const init = await rpcView(host, sid)
    const plan = structuredClone(init.endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = false
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'changePlan', change: { addProvider: providerId } })
    const afterExhaust = await rpcView(host, sid, { kind: 'refresh' })
    expect(afterExhaust.endpoints.find(e => e.providerRef === providerId)?.status?.kind).toBe('quota')

    // 通过 planAccount -> settingsOps -> bindAccount 加二号，且二号遇 503
    const row: DirectoryRow = { provider: providerId, displayName: vendor, settingsNs: 'llm-pi-ai', declared: true }
    const { sources } = listSources([row], host.providers())
    const src = sources.find(s => s.route === providerId)!
    const planned = planAccount(src, suggestName(src, Object.keys(host.providers()), [vendor]), undefined)
    host.changeCredential(planned.ref, key2)
    await host.ctx.settings.mutate('llm-pi-ai' as never, settingsOps(planned) as never)
    const bound = await rpc(host, sid, {
      kind: 'bindAccount', route: planned.subscription!, ref: planned.route, label: planned.displayName, source: providerId, share: false,
    })
    expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'SERVICE_HTTP_503' })

    const afterBind = await rpcView(host, sid)
    expect(afterBind.endpoints.find(e => e.providerRef === providerId)?.status?.kind).toBe('quota')
    expect(afterBind.endpoints.find(e => e.providerRef === planned.route)?.status?.kind).toBe('unread')

    // 二号也耗尽并落盘 spent，随后重启并在重启后模拟挂起 / 503 / 断网
    modeByKey[key2] = 'exhausted'
    const bothSpent = await rpcView(host, sid, { kind: 'refresh' })
    expect(bothSpent.endpoints.find(e => e.providerRef === planned.route)?.status?.kind).toBe('quota')

    for (const coldMode of ['hold', '503', 'offline'] as const) {
      modeByKey[key1] = coldMode
      modeByKey[key2] = coldMode
      await flash.dispose()
      flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      chatHits.length = 0
      const res = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `cold-${coldMode}` }] })], { timeoutMs: 180 })
      for (const r of held.splice(0)) r()
      expect(res.end?.reason.kind).not.toBe('stop')
      expect(chatHits, `${vendor} 重启后首读 ${coldMode} 期间绝不得发出任何推理请求（防扣充值）`).toEqual([])
    }

    // 恢复二号健康：不开面板直接发消息必须自动用回来
    modeByKey[key2] = 'ok'
    await flash.dispose()
    flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    chatHits.length = 0
    const recovered = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'recovered' }] })], { timeoutMs: 2_000 })
    expect(recovered.end?.reason.kind).toBe('stop')
    expect(chatHits).toEqual([{ auth: `Bearer ${key2}` }])
    expect(officialHits).toBe(0)
  })

  it.each(['empty-describe', 'throw-describe'] as const)(
    'B2 · [跨补丁真问题 · Bug 1 · P0 额外花钱] cold-spent-v2 × stale-pick-v2（Defect 1C，%s）：已耗尽 Command Code 重启时 describe() 暂未含 llm-pi-ai，延迟就绪且 /credits 遇 503/挂起仍须 0 笔外发（不扣充值）',
    async mode => {
      // 防止 stale-pick-v2 延迟就绪场景下，new Lines 时 registry.get('command-code') 为 undefined 导致 lines.ts:58 丢弃 lines.json 里的 spent，
      // 随后 settings/document-updated 重载恢复启用后直接向已耗尽 Command Code 发包扣用户 purchasedCredits！
      const keyCc = 'offline-b2-cc-spent-key', keyDs = 'offline-b2-ds-key'
      let creditsMode: 'exhausted' | '503' | 'ok' = 'exhausted'
      const ccChats: Array<{ auth: string | null }> = []
      let officialHits = 0

      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
      const host = await hostFixture(c => textReply(c.body.model, 'unexpected-go'), {
        mutable: true,
        providers: { 'command-code': commandCodeProfile('B2_CC_KEY'), deepseek: officialProfile('B2_DS_KEY') } as never,
        credentials: { B2_CC_KEY: keyCc, B2_DS_KEY: keyDs },
      })
      cleanStack.push(() => host.close())

      const inner = globalThis.fetch
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
        if (req.url.startsWith(CC_ORIGIN)) {
          if (req.method === 'POST' && req.url === CC_WIRE) {
            ccChats.push({ auth: req.headers.get('authorization') })
            return textReply(CC_MODEL, 'CC-PURCHASED-CHARGE-LEAK')
          }
          if (req.url.endsWith('/subscriptions') || req.url.endsWith('/summary')) return Response.json({}, { status: 404 })
          if (creditsMode === '503') return new Response('credits 503', { status: 503 })
          if (creditsMode === 'ok') return Response.json({ credits: { monthlyCredits: 25, freeCredits: 0, purchasedCredits: 50 } })
          return Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 50 } })
        }
        return inner(req)
      })

      let flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      cleanStack.push(() => flash.dispose())
      const sid = `seam-b2-${mode}`
      await host.create(sid)

      // 仅启用 Command Code 并刷新使其耗尽并把 spent 落盘到 lines.json
      const init = await rpcView(host, sid)
      const plan = structuredClone(init.endpointPlan)
      for (const ep of plan.endpoints) ep.enabled = false
      await rpcView(host, sid, { kind: 'saveEndpoints', plan })
      await rpcView(host, sid, { kind: 'changePlan', change: { addProvider: 'command-code' } })
      const spentView = await rpcView(host, sid, { kind: 'refresh' })
      expect(spentView.endpoints.find(e => e.providerRef === 'command-code')?.status?.kind).toBe('quota')

      // 重启且模拟 Defect 1C：Flash 启动瞬间 describe() 暂未含 llm-pi-ai 或瞬时抛错，同时 /credits 处于 503
      await flash.dispose()
      creditsMode = '503'
      const origDescribe = host.ctx.settings.describe.bind(host.ctx.settings)
      let delayed = true
      host.ctx.settings.describe = ((opts?: unknown) => {
        if (!delayed) return origDescribe(opts as never)
        if (mode === 'throw-describe') throw new Error('settings temporarily unavailable')
        return []
      }) as typeof host.ctx.settings.describe

      flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      // llm-pi-ai 随后加载完成并广播 settings/document-updated
      delayed = false
      host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2 as never)
      ccChats.length = 0

      // 此时 /credits 仍是 503：发消息绝不得打到已耗尽 Command Code（防扣 purchasedCredits=50）！
      const blockedP = sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'do not spend purchased' }] })], { timeoutMs: 250 })
      await vi.advanceTimersByTimeAsync(300)
      const blocked = await blockedP
      expect(ccChats, `Defect 1C (${mode}) 延迟就绪后 /credits 遇 503 绝不得把请求发给已耗尽 Command Code`).toEqual([])
      expect(blocked.end?.reason.kind).not.toBe('stop')

      // 一旦 /credits 恢复 eligible:true 且越过 503 失败退避窗（lateLookMs=10s），不开面板不点刷新必须自动恢复可用
      creditsMode = 'ok'
      await vi.advanceTimersByTimeAsync(11_000)
      const recovered = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'now healthy' }] })], { timeoutMs: 2_000 })
      expect(recovered.end?.reason.kind).toBe('stop')
      expect(ccChats).toEqual([{ auth: `Bearer ${keyCc}` }])
      expect(officialHits).toBe(0)
    },
  )
})

// =============================================================================
// 缝 C：面板上旧的指定线路 × 删掉自定义商 × 同一地址两个名字 × 重启
// =============================================================================
describe('缝 C · 面板旧指定线路 × 删掉自定义商 × 同一地址两个名字 × 重启', () => {
  it('C1 · 同一地址两个名字（command-code + 短名 cc）× 旧手选 × 删主名/全删/按量遗留 × 重启：0 官方、0 按量、不卡死报错', async () => {
    const keyCc1 = 'offline-c1-cc-1', keyCc2 = 'offline-c1-cc-2', keyGo = 'offline-c1-go', keyDs = 'offline-c1-ds'
    const ccPosts: Array<{ auth: string | null }> = []
    const goPosts: Array<{ auth: string | null }> = []
    let officialHits = 0
    let paygHits = 0

    const host = await hostFixture(() => { throw Error('intercepted') }, {
      mutable: true,
      providers: {
        'command-code': commandCodeProfile('C1_CC1', 'Command Code 长名'),
        cc: commandCodeProfile('C1_CC2', 'Command Code 短名'),
        relay: relayProfile('C1_RELAY1', '按量一'),
        r2: relayProfile('C1_RELAY2', '按量二'),
        deepseek: officialProfile('C1_DS'),
      } as never,
      credentials: { A10_FIXTURE_GO: keyGo, C1_CC1: keyCc1, C1_CC2: keyCc2, C1_RELAY1: 'offline-r1', C1_RELAY2: 'offline-r2', C1_DS: keyDs },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.url.startsWith(RELAY_ORIGIN)) { paygHits++; return textReply('deepseek/deepseek-v4.1-flash-1214', 'PAYG-LEAK') }
      if (req.url.startsWith(CC_ORIGIN)) {
        if (req.method === 'POST' && req.url === CC_WIRE) {
          ccPosts.push({ auth: req.headers.get('authorization') })
          return textReply(CC_MODEL, 'CC-OK')
        }
        if (req.url.endsWith('/credits')) return Response.json({ credits: { monthlyCredits: 20 } })
        return Response.json({}, { status: 404 })
      }
      if (req.method === 'POST' && req.url === GO_WIRE) {
        goPosts.push({ auth: req.headers.get('authorization') })
        return textReply(GO_MODEL, 'GO-OK')
      }
      return inner(req)
    })

    // 预置旧版按量 picks.json（手选 relay）
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'picks.json'), JSON.stringify({
      version: 1,
      picks: [[sessionTag('seam-c1-relay'), { pick: 'relay', picked: { by: 'user', at: T0 } }]],
    }))

    let flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    cleanStack.push(() => flash.dispose())
    await host.create('seam-c1-relay')
    await host.create('seam-c1-both')
    await host.create('seam-c1-single')

    // 1) 旧手选 relay 启动自动回落 auto，发消息走 Go，按量与官方均 0 请求
    expect((await rpcView(host, 'seam-c1-relay')).pick).toBe('auto')
    const relayRes = await sendStep(host.ctx, 'seam-c1-relay', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'from old relay pick' }] })], { timeoutMs: 2_000 })
    expect(relayRes.end?.reason.kind).toBe('stop')
    expect(paygHits).toBe(0)
    expect(officialHits).toBe(0)

    // 2) 同地址两个名字：先加入长名 command-code（路由为 cc，因短名 cc 已在 DSH 同址），再加入短名 cc，面板手选该线路
    await rpcView(host, 'seam-c1-both', { kind: 'changePlan', change: { addProvider: 'command-code' } })
    const ccRoute = (await rpcView(host, 'seam-c1-both')).endpointPlan.endpoints.find(e => e.providerRef === 'command-code')!.route
    await rpcView(host, 'seam-c1-both', { kind: 'changePlan', change: { addProvider: 'cc' } })
    await rpcView(host, 'seam-c1-both', { kind: 'pick', value: ccRoute })
    expect((await rpcView(host, 'seam-c1-both')).pick).toBe(ccRoute)

    // 从 DSH 删掉主名 command-code（留下同址短名 cc），重启后仍保持手选且成功走 cc
    await host.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'unset', path: ['providers', 'command-code'] }] as never)
    await flash.dispose()
    flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    expect((await rpcView(host, 'seam-c1-both')).pick).toBe(ccRoute)
    ccPosts.length = 0
    const viaRemaining = await sendStep(host.ctx, 'seam-c1-both', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'via remaining cc' }] })], { timeoutMs: 2_000 })
    expect(viaRemaining.end?.reason.kind).toBe('stop')
    expect(ccPosts).toEqual([{ auth: `Bearer ${keyCc2}` }])

    // 3) 现在从 DSH 把最后一个同址短名 cc 也删掉，重启：旧手选必须回落 auto，发消息自动切到 Go（不会一直报错回不来，也不走官方/按量）
    await host.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'unset', path: ['providers', 'cc'] }] as never)
    await flash.dispose()
    flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    expect((await rpcView(host, 'seam-c1-both')).pick).toBe('auto')
    goPosts.length = 0
    const afterAllDeleted = await sendStep(host.ctx, 'seam-c1-both', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'recover via go' }] })], { timeoutMs: 2_000 })
    expect(afterAllDeleted.end?.reason.kind).toBe('stop')
    expect(goPosts.length).toBeGreaterThanOrEqual(1)
    expect(officialHits).toBe(0)
    expect(paygHits).toBe(0)
  })

  it('C2 · [跨补丁真问题 · Bug 5] store.unreadable 短暂锁库恢复 × settings/document-updated × 同地址两个名字（长名绑定 cc-long + 短名未绑定 cc）：不得永久错停 cc-long 导致一直报错回不来', async () => {
    // 防止启动时 SQLite 短暂加锁（store.unreadable=true），解锁后在打开面板前先收到 settings/document-updated('llm-pi-ai')，
    // index.ts:126 跳过更新 bindings 就调 lines.reload()，导致同址短名 cc 抢占通道、cc-long 被 normalized() 永久置灰！
    const keyLong = 'offline-c2-cc-long', keyShort = 'offline-c2-cc-short'
    const ccPosts: Array<{ auth: string | null }> = []
    let officialHits = 0

    const host = await hostFixture(() => { throw Error('intercepted') }, {
      mutable: true,
      providers: {
        'cc-long-work': commandCodeProfile('C2_LONG', 'CC Long'),
        cc: commandCodeProfile('C2_SHORT', 'CC Short'),
        deepseek: officialProfile('C2_DS'),
      } as never,
      credentials: { C2_LONG: keyLong, C2_SHORT: keyShort, C2_DS: 'offline-c2-ds' },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.url.startsWith(CC_ORIGIN)) {
        if (req.method === 'POST' && req.url === CC_WIRE) {
          ccPosts.push({ auth: req.headers.get('authorization') })
          return textReply(CC_MODEL, 'CC-LONG-OK')
        }
        if (req.url.endsWith('/credits')) return Response.json({ credits: { monthlyCredits: 20 } })
        return Response.json({}, { status: 404 })
      }
      return inner(req)
    })

    // 预置 endpoints.sqlite：关闭 Go/Ollama，仅绑定且启用长名 cc-long-work（route='cc-long-work'），并持久化手选 pick='cc-long-work'
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    const dbFile = join(stateDir, 'endpoints.sqlite')
    const seed = new LocalEndpointStore(dbFile, planForDesktop(DEFAULT_REGISTRY))
    try {
      const p = seed.read()
      for (const ep of p.endpoints) ep.enabled = false
      p.groups.push({ id: 'cc-long-work-g1', route: 'cc-long-work', label: 'CC Long', limit: 2 })
      p.endpoints.push({
        id: 'cc-long-work-1', route: 'cc-long-work', group: 'cc-long-work-g1', label: 'CC Long',
        limit: 2, enabled: true, providerRef: 'cc-long-work',
      })
      seed.save(p)
    } finally { seed.close() }
    const sid = 'seam-c2'
    writeFileSync(join(stateDir, 'picks.json'), JSON.stringify({
      version: 1,
      picks: [[sessionTag(sid), { pick: 'cc-long-work', picked: { by: 'user', at: T0 } }]],
    }))

    // 用独立 SQLite EXCLUSIVE 写锁模拟启动瞬间 store.unreadable === true
    const locker = new DatabaseSync(dbFile)
    let locked = true
    const unlock = () => {
      if (!locked) return
      locked = false
      try { locker.exec('ROLLBACK') } catch { /* ignore */ }
      try { locker.close() } catch { /* ignore */ }
    }
    cleanStack.push(unlock)
    locker.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    await host.create(sid)

    // 解锁 SQLite，并在面板 read / syncDiscovery 之前触发一次 llm-pi-ai 设置变更（如改无关显示名）
    unlock()
    await host.ctx.settings.mutate('llm-pi-ai' as never, [
      { op: 'set', path: ['providers', 'opencode-go', 'displayName'], value: '改名触发 reload' },
    ] as never)

    // 打开面板并发送请求：cc-long-work-1 必须恢复启用且可正常发送，绝不能永久卡死在 disabled 报错回不来！
    const view = await rpcView(host, sid)
    expect(view.endpoints.find(e => e.id === 'cc-long-work-1')?.enabled, 'SQLite 解锁后 cc-long-work-1 必须恢复启用').toBe(true)
    expect(view.pick).toBe('cc-long-work')
    const res = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'must work after unlock' }] })], { timeoutMs: 2_000 })
    expect(res.end?.reason.kind).toBe('stop')
    expect(ccPosts).toEqual([{ auth: `Bearer ${keyLong}` }])
    expect(officialHits).toBe(0)
  })
})

// =============================================================================
// 缝 D：用独立配置行覆盖供应商地址或密钥 × 换密钥 × 保温
// =============================================================================
describe('缝 D · 独立配置行覆盖供应商地址/密钥 × 查额/发包/保温一致性 × 换密钥立刻生效', () => {
  it('D1 · [跨补丁真问题 · Bug 2a & 2b · P0 额外花钱] 独立配置行覆盖 Command Code 密钥：查额与发包必须都用当前生效密钥，严禁读旧字典密钥放行耗尽账号；独立行换密钥后自动重读恢复', async () => {
    // 防止 host-providers.ts routeProfile 返回被覆盖的旧 llm-pi-ai 字典 profile 给 hp.check()，
    // 导致查额用旧密钥（健康）而发包用独立行新密钥（已耗尽含充值 $50）——直接扣用户充值；
    // 且防止 index.ts:122 忽略独立配置行的 settings/document-updated，导致独立行换密钥后不触发重读/解除暂停。
    const KEY_SHADOW = 'offline-d1-shadow-healthy'
    const KEY_EFF_SPENT = 'offline-d1-effective-spent'
    const KEY_EFF_NEW = 'offline-d1-effective-new-healthy'
    const creditsAuths: string[] = []
    const chatAuths: string[] = []
    let officialHits = 0

    const host = await hostFixture(c => textReply(c.body.model, 'unexpected'), {
      realSettings: true,
      providers: {
        'command-code': commandCodeProfile('D1_SHADOW_KEY', 'Command Code Dict'),
        deepseek: officialProfile('D1_DS_KEY'),
      } as never,
      credentials: {
        D1_SHADOW_KEY: KEY_SHADOW,
        D1_EFF_SPENT: KEY_EFF_SPENT,
        D1_EFF_NEW: KEY_EFF_NEW,
        D1_DS_KEY: 'offline-d1-ds',
      },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.url.startsWith(CC_ORIGIN)) {
        const tok = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        if (req.method === 'POST' && req.url === CC_WIRE) {
          chatAuths.push(tok)
          return textReply(CC_MODEL, `CC-REPLY-${tok}`)
        }
        if (req.url.endsWith('/credits')) {
          creditsAuths.push(tok)
          if (tok === KEY_EFF_SPENT) {
            return Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 50 } })
          }
          return Response.json({ credits: { monthlyCredits: 30, freeCredits: 0, purchasedCredits: 0 } })
        }
        return Response.json({}, { status: 404 })
      }
      return inner(req)
    })

    // 挂载覆盖 command-code 的独立配置行：当前生效密钥为 D1_EFF_SPENT（已耗尽且含充值 $50）！
    const updateRow = await mountStandaloneOverride(host.ctx, {
      provider: 'command-code',
      ns: 'work-cc-override',
      apiKeyEnv: 'D1_EFF_SPENT',
      baseURL: CC_BASE,
      models: [{ id: CC_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-d1'
    await host.create(sid)

    const init = await rpcView(host, sid)
    const plan = structuredClone(init.endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = false
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'changePlan', change: { addProvider: 'command-code' } })

    // 刷新额度并尝试发包：合并采集证据，验证查额必须用独立行生效密钥 KEY_EFF_SPENT、状态为 quota 且 0 笔推理落到已耗尽账号（防扣 purchasedCredits）
    creditsAuths.length = 0
    const view = await rpcView(host, sid, { kind: 'refresh' })
    const blocked = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'must not bill spent override' }] })], { timeoutMs: 250 })
    expect(
      {
        allCreditsUsedEffectiveKey: creditsAuths.length >= 1 && creditsAuths.every(k => k === KEY_EFF_SPENT),
        creditsAuths,
        statusKind: view.endpoints.find(e => e.providerRef === 'command-code')?.status?.kind,
        chatAuthsWhileSpent: [...chatAuths],
        blockedKind: blocked.end?.reason.kind,
      },
      '独立配置行覆盖密钥时：查额必须用当前生效密钥 KEY_EFF_SPENT（严禁读旧字典密钥 KEY_SHADOW 误放行并把推理打到已耗尽账号扣充值）',
    ).toEqual({
      allCreditsUsedEffectiveKey: true,
      creditsAuths: expect.arrayContaining([KEY_EFF_SPENT]),
      statusKind: 'quota',
      chatAuthsWhileSpent: [],
      blockedKind: 'error',
    })

    // 在独立配置行里换密钥（D1_EFF_SPENT -> D1_EFF_NEW，仅发独立行 settings/document-updated，不手动 refresh）：
    // 必须自动触发 invalidateProviders 立刻用新密钥重读额度并恢复可用（验证 index.ts 不吞独立配置行事件）！
    creditsAuths.length = 0
    await updateRow('apiKeyEnv', 'D1_EFF_NEW')
    await settle()
    const ok = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'after standalone key swap' }] })], { timeoutMs: 2_000 })
    expect(ok.end?.reason.kind).toBe('stop')
    expect(chatAuths).toEqual([KEY_EFF_NEW])
    expect(creditsAuths).toContain(KEY_EFF_NEW)
    expect(creditsAuths).not.toContain(KEY_SHADOW)
    expect(officialHits).toBe(0)
  })

  it('D2 · 独立配置行覆盖 Go 二号地址与密钥 × 换密钥 × 保温：查额/发包/保温全部走当前生效地址与密钥，改坏地址零外发，改回地址立即可用', async () => {
    const KEY_A = 'offline-d2-go-a'
    const KEY_SHADOW = 'offline-d2-shadow-dict'
    const KEY_EFF1 = 'offline-d2-eff-1'
    const KEY_EFF2 = 'offline-d2-eff-2'
    const usageAuths: string[] = []
    const posts: Array<{ key: string; url: string; warm: boolean }> = []
    let nextHold: ReturnType<typeof controllableSse> | undefined

    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: { [CUSTOM_GO]: customGoProfile('D2_SHADOW_B', 'Dict B') },
      credentials: { A10_FIXTURE_GO: KEY_A, D2_SHADOW_B: KEY_SHADOW, D2_EFF1: KEY_EFF1, D2_EFF2: KEY_EFF2 },
      goUsage: auth => {
        if (auth) usageAuths.push(auth.replace(/^Bearer\s+/i, ''))
        return Response.json({
          usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
            percent: 5, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          }])),
        })
      },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && (req.url === GO_WIRE || req.url.startsWith(EVIL_URL))) {
        const body = await req.json() as WireBody
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        posts.push({ key, url: req.url, warm: isWarmBody(body) })
        if (nextHold) { const cur = nextHold; nextHold = undefined; return cur.response }
        return sse(body.model, [{ delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 5 })
      }
      return inner(req)
    })

    const updateRow = await mountStandaloneOverride(host.ctx, {
      provider: CUSTOM_GO,
      ns: 'work-go-d2-override',
      apiKeyEnv: 'D2_EFF1',
      baseURL: GO_CHAT_URL,
      models: [goModelDef()],
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-d2'
    await host.create(sid)
    const plan = structuredClone((await rpcView(host, sid)).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = false
    plan.groups.push({ id: 'go-b', route: 'go', label: '覆盖二号', limit: 2 })
    plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-b', label: '覆盖二号', limit: 2, enabled: true, providerRef: CUSTOM_GO })
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })

    // 1) 查额 + 前台发包 + 后台保温：全部必须用当前生效密钥 KEY_EFF1 与获准地址 GO_WIRE，绝不用被覆盖字典密钥 KEY_SHADOW！
    usageAuths.length = 0
    await rpcView(host, sid, { kind: 'refresh' })
    expect(usageAuths.length).toBeGreaterThanOrEqual(1)
    expect(usageAuths.every(k => k === KEY_EFF1), `Go 查额必须全部用生效密钥 KEY_EFF1，实际=${JSON.stringify(usageAuths)}`).toBe(true)

    const msg = [createSystemMessage('context '.repeat(500)), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'use eff1' }] })]
    const r1 = await sendStep(host.ctx, sid, msg)
    expect(r1.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)).toEqual({ key: KEY_EFF1, url: GO_WIRE, warm: false })

    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS + 1_000)
    for (let i = 0; i < 20; i++) await settle()
    expect(posts.filter(p => p.warm)).toEqual([{ key: KEY_EFF1, url: GO_WIRE, warm: true }])

    // 2) 独立行换密钥 D2_EFF1 -> D2_EFF2：旧保温撤销，新请求与新保温全走 KEY_EFF2
    const beforeSwap = posts.length
    await updateRow('apiKeyEnv', 'D2_EFF2')
    await settle()
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS + 1_000)
    for (let i = 0; i < 20; i++) await settle()
    expect(posts.slice(beforeSwap).filter(p => p.warm)).toEqual([])

    const r2 = await sendStep(host.ctx, sid, msg)
    expect(r2.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)).toEqual({ key: KEY_EFF2, url: GO_WIRE, warm: false })

    // 3) 独立行把 baseURL 改为 EVIL_URL：严禁向 EVIL_URL 发任何前台或保温请求；改回 GO_CHAT_URL 后立刻恢复可用
    await updateRow('baseURL', EVIL_URL)
    await settle()
    const rEvil = await sendStep(host.ctx, sid, msg, { timeoutMs: 250 })
    expect(rEvil.end?.reason.kind).not.toBe('stop')
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS + 1_000)
    for (let i = 0; i < 20; i++) await settle()
    expect(posts.filter(p => p.url.startsWith(EVIL_URL))).toEqual([])

    await updateRow('baseURL', GO_CHAT_URL)
    await settle()
    const rBack = await sendStep(host.ctx, sid, msg, { timeoutMs: 2_000 })
    expect(rBack.end?.reason.kind).toBe('stop')
    expect(posts.at(-1)).toEqual({ key: KEY_EFF2, url: GO_WIRE, warm: false })
    expect(posts.filter(p => p.key === KEY_SHADOW)).toEqual([])
    expect(usageAuths.filter(k => k === KEY_SHADOW)).toEqual([])
  })

  it('D3 · [跨补丁真问题 · Bug 2b] 独立配置行遇 401 暂停后在独立行更换 apiKeyEnv：index.ts 不得丢弃独立行 settings/document-updated，必须立刻解除暂停', async () => {
    // 防止 index.ts:122 因 String(ns) !== 'llm-pi-ai' 直接 return，导致独立配置行修改 apiKeyEnv 后
    // 不调用 lines.invalidateProviders()，原本因 401 暂停的线路保持 paused='auth' 无法恢复。
    const KEY_BAD = 'offline-d3-bad-401'
    const KEY_GOOD = 'offline-d3-good-200'
    const chatAuths: string[] = []

    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: { 'command-code': commandCodeProfile('D3_DICT', 'CC Dict') } as never,
      credentials: { D3_DICT: KEY_BAD, D3_BAD: KEY_BAD, D3_GOOD: KEY_GOOD },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.startsWith(CC_ORIGIN)) {
        const tok = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        if (req.method === 'POST' && req.url === CC_WIRE) {
          chatAuths.push(tok)
          if (tok === KEY_BAD) return Response.json({ error: { message: 'invalid api key' } }, { status: 401 })
          return textReply(CC_MODEL, 'D3-RECOVERED')
        }
        if (req.url.endsWith('/credits')) {
          if (tok === KEY_BAD) return new Response('unauthorized', { status: 401 })
          return Response.json({ credits: { monthlyCredits: 25 } })
        }
        return Response.json({}, { status: 404 })
      }
      return inner(req)
    })

    const updateRow = await mountStandaloneOverride(host.ctx, {
      provider: 'command-code',
      ns: 'work-cc-d3-override',
      apiKeyEnv: 'D3_BAD',
      baseURL: CC_BASE,
      models: [{ id: CC_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sid = 'seam-d3'
    await host.create(sid)
    const plan = structuredClone((await rpcView(host, sid)).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = false
    await rpcView(host, sid, { kind: 'saveEndpoints', plan })
    await rpcView(host, sid, { kind: 'changePlan', change: { addProvider: 'command-code' } })

    // 刷新遇 401，command-code 进入 paused='auth'（status.kind === 'key'）
    const pausedView = await rpcView(host, sid, { kind: 'refresh' })
    expect(pausedView.endpoints.find(e => e.providerRef === 'command-code')?.status?.kind).toBe('key')

    // 仅在独立配置行里把 apiKeyEnv 换为有效密钥 D3_GOOD（触发独立行 settings/document-updated，不点 refresh）：
    // 面板状态必须立刻解除 key 暂停（不是 key），且随后发消息直接成功！
    await updateRow('apiKeyEnv', 'D3_GOOD')
    await settle()
    const afterFixView = await rpcView(host, sid)
    expect(afterFixView.endpoints.find(e => e.providerRef === 'command-code')?.status?.kind, '独立配置行改 apiKeyEnv 后必须立刻解除 paused=auth').not.toBe('key')

    const res = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'after d3 fix' }] })], { timeoutMs: 2_000 })
    expect(res.end?.reason.kind).toBe('stop')
    expect(chatAuths).toEqual([KEY_GOOD])
  })
})

// =============================================================================
// 缝 E：官方余额关闭时，A～D 确定性随机组合跑 300 步，官方=0、停用后=0、按量=0、耗尽=0
// =============================================================================
describe('缝 E · 官方余额关闭下 A～D 随机组合 300 步状态机不变量', () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  it('E1 · 300 步确定性随机组合（在途改设置 / 改名 / 加删号 / 换密钥 / 停用 / 独立覆盖行 / 503 断网耗尽 / 重启）：官方替身 0 请求、按量 0 请求、停用账号 0 新请求、名额零泄漏', async () => {
    const rng = mulberry32(0x20260660)
    const randInt = (n: number) => Math.floor(rng() * n)

    // 每个账号固定对应一组可识别的唯一密钥，用于精准归属每一笔 HTTP 请求
    let keySeq = 0
    const mint = (tag: string) => `offline-fuzz-${tag}-${++keySeq}`
    const currentKey: Record<string, string> = {
      go1: mint('go1'),
      go2: mint('go2'),
      cc1: mint('cc1'),
      cc2: mint('cc2'),
      syn1: mint('syn1'),
      ds: mint('ds'),
      relay: mint('relay'),
    }
    const keyOwner = new Map<string, string>()
    const registerKey = (owner: string, key: string) => { currentKey[owner] = key; keyOwner.set(key, owner) }
    for (const [owner, key] of Object.entries(currentKey)) keyOwner.set(key, owner)

    const disabledOwners = new Set<string>()
    const inFlightByOwner = new Map<string, number>()
    const disabledNewHits: Array<{ step: number; owner: string; method: string; url: string }> = []
    let officialHits = 0
    let paygHits = 0
    let evilHits = 0
    let currentStep = 0

    type QMode = 'ok' | 'exhausted' | '503' | 'offline' | '403'
    const qMode: Record<'cc1' | 'cc2' | 'syn1', QMode> = { cc1: 'ok', cc2: 'ok', syn1: 'ok' }
    let cc2Bound = false
    let overrideEvil = false

    const host = await hostFixture(() => { throw Error('intercepted') }, {
      realSettings: true,
      providers: {
        [CUSTOM_GO]: customGoProfile('FUZZ_GO2_DICT', 'Fuzz Go 2'),
        'command-code': commandCodeProfile('FUZZ_CC1', 'Fuzz CC 1'),
        synthetic: syntheticProfile('FUZZ_SYN1', 'Fuzz Syn 1'),
        relay: relayProfile('FUZZ_RELAY', 'Fuzz Relay'),
        deepseek: officialProfile('FUZZ_DS'),
      } as never,
      credentials: {
        A10_FIXTURE_GO: currentKey.go1!,
        FUZZ_GO2_DICT: mint('go2-shadow-unused'),
        FUZZ_GO2_EFF: currentKey.go2!,
        FUZZ_CC1: currentKey.cc1!,
        FUZZ_CC2: currentKey.cc2!,
        FUZZ_SYN1: currentKey.syn1!,
        FUZZ_DS: currentKey.ds!,
        FUZZ_RELAY: currentKey.relay!,
      },
    })
    cleanStack.push(() => host.close())

    // 挂载覆盖 my-other-go 的独立配置行
    const updateOverride = await mountStandaloneOverride(host.ctx, {
      provider: CUSTOM_GO,
      ns: 'fuzz-override-go2',
      apiKeyEnv: 'FUZZ_GO2_EFF',
      baseURL: GO_CHAT_URL,
      models: [goModelDef()],
    })

    let pendingHold: ReturnType<typeof controllableSse> | undefined
    const activeHolds: Array<{ release: () => void; done: Promise<unknown> }> = []
    let stats = { okChats: 0, errChats: 0, disables: 0, rotations: 0, restarts: 0, cc2Adds: 0, cc2Removes: 0, renames: 0, overrideEdits: 0 }

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const tok = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
      const owner = keyOwner.get(tok)

      if (req.url.startsWith(DS_ORIGIN)) { officialHits++; return textReply('deepseek-flash', 'OFFICIAL-LEAK') }
      if (req.url.startsWith(RELAY_ORIGIN)) { paygHits++; return textReply('deepseek/deepseek-v4.1-flash-1214', 'PAYG-LEAK') }
      if (req.url.startsWith(EVIL_URL)) { evilHits++; return textReply(GO_MODEL, 'EVIL-LEAK') }

      // 停用账号的新请求零容忍检查（区分在停用前已发出、停用后才到达的极端竞态：本测试在停用前先确认无新发起）
      if (owner && disabledOwners.has(owner)) {
        disabledNewHits.push({ step: currentStep, owner, method: req.method, url: req.url })
      }
      if (req.url === OLLAMA_WIRE || req.url.includes('ollama.com')) {
        if (disabledOwners.has('ollama')) disabledNewHits.push({ step: currentStep, owner: 'ollama', method: req.method, url: req.url })
        return inner(req)
      }

      if (req.url === GO_MODELS) {
        return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
      }
      if (req.url === GO_USAGE) {
        return Response.json({
          usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
            percent: 10, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          }])),
        })
      }
      if (req.url.startsWith(CC_ORIGIN) && req.method === 'GET') {
        const who = owner === 'cc2' ? 'cc2' : 'cc1'
        const m = qMode[who]
        if (req.url.endsWith('/subscriptions') || req.url.endsWith('/summary')) {
          return m === 'offline' ? Promise.reject(new TypeError('fetch failed')) : Response.json({}, { status: 404 })
        }
        if (m === 'offline') throw new TypeError('fetch failed')
        if (m === '503') return new Response('503', { status: 503 })
        if (m === '403') return new Response('403', { status: 403 })
        if (m === 'exhausted') return Response.json({ credits: { monthlyCredits: 0, purchasedCredits: 50 } })
        return Response.json({ credits: { monthlyCredits: 25, purchasedCredits: 50 } })
      }
      if (req.url.startsWith(SYN_ORIGIN) && req.method === 'GET') {
        const m = qMode.syn1
        if (m === 'offline') throw new TypeError('fetch failed')
        if (m === '503') return new Response('503', { status: 503 })
        if (m === '403') return new Response('403', { status: 403 })
        if (m === 'exhausted') return Response.json({ subscription: { requests: 135, limit: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
        return Response.json({ subscription: { requests: 10, limit: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
      }

      if (req.method === 'POST' && (req.url === GO_WIRE || req.url === CC_WIRE || req.url === SYN_WIRE)) {
        const body = await req.json() as WireBody
        if (pendingHold) {
          const h = pendingHold
          pendingHold = undefined
          return h.response
        }
        return sse(body.model, [{ delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' }], { prompt: 5_000, completion: 3 })
      }
      return inner(req)
    })

    let flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    cleanStack.push(async () => {
      for (const h of activeHolds.splice(0)) { h.release(); try { await h.done } catch { /* ignore */ } }
      try { await flash.dispose() } catch { /* ignore */ }
    })

    const sessions = ['fuzz-user-1', 'fuzz-user-2', 't3-fuzz-worker']
    for (const s of sessions) await host.create(s)

    // 初始拓扑：关闭 ollama 与官方余额，启用 go-1、go-2 (my-other-go)、command-code、synthetic
    const initView = await rpcView(host, 'fuzz-user-1')
    expect(initView.channels.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
    const initPlan = structuredClone(initView.endpointPlan)
    for (const ep of initPlan.endpoints) if (ep.route === 'ollama') ep.enabled = false
    initPlan.groups.push({ id: 'go-2-g', route: 'go', label: 'Fuzz Go 2', limit: 2 })
    initPlan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-2-g', label: 'Fuzz Go 2', limit: 2, enabled: true, providerRef: CUSTOM_GO })
    await rpcView(host, 'fuzz-user-1', { kind: 'saveEndpoints', plan: initPlan })
    disabledOwners.add('ollama')
    await rpcView(host, 'fuzz-user-1', { kind: 'changePlan', change: { addProvider: 'command-code' } })
    await rpcView(host, 'fuzz-user-1', { kind: 'changePlan', change: { addProvider: 'synthetic' } })

    const drainHolds = async () => {
      for (const h of activeHolds.splice(0)) {
        h.release()
        try { await h.done } catch { /* ignore */ }
      }
    }

    const endpointOf = async (ref: string) =>
      (await rpcView(host, 'fuzz-user-1')).endpointPlan.endpoints.find(e => e.providerRef === ref)

    // 确定性跑满 300 步随机状态机！
    const TOTAL_STEPS = 300
    for (currentStep = 1; currentStep <= TOTAL_STEPS; currentStep++) {
      // 每 50 步固定插入一次真实插件重启，确保覆盖“重启 × 随机状态”叠加路径
      const action = currentStep % 50 === 0 ? 11 : randInt(11)
      const sid = sessions[randInt(sessions.length)]!

      switch (action) {
        case 0:
        case 1:
        case 2: {
          // 正常发起一条逻辑请求（前台或 T3）
          const res = await sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `step-${currentStep}` }] })], { timeoutMs: 250 })
          if (res.end?.reason.kind === 'stop') stats.okChats++
          else stats.errChats++
          break
        }
        case 3: {
          // 启动一条在流请求（不立刻放行，让后续几步在流期间改设置）
          if (activeHolds.length < 2) {
            const h = controllableSse(GO_MODEL, { role: 'assistant', content: 'mid' }, [{ delta: { content: 'done' } }, { delta: {}, finish: 'stop' }])
            pendingHold = h
            const done = sendStep(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `hold-${currentStep}` }] })], { timeoutMs: 1_500 })
            // 若立即被拒或未命中 pendingHold，清理 pendingHold
            await Promise.race([h.started, done, new Promise(r => setTimeout(r, 30))])
            if (pendingHold === h) { pendingHold = undefined; h.release(); await done }
            else activeHolds.push({ release: h.release, done })
          } else {
            await drainHolds()
          }
          break
        }
        case 4: {
          // 停用或重新启用某个账号（停用前先排空该账号已有在途读/流，确保此后 0 新请求断言严格无误报）
          const targets = [
            { owner: 'go1', ref: 'opencode-go' },
            { owner: 'go2', ref: CUSTOM_GO },
            { owner: 'cc1', ref: 'command-code' },
            { owner: 'syn1', ref: 'synthetic' },
          ] as const
          const pick = targets[randInt(targets.length)]!
          const ep = await endpointOf(pick.ref)
          if (ep) {
            const nextEnabled = !ep.enabled
            if (!nextEnabled) {
              await drainHolds()
              await rpcView(host, 'fuzz-user-1', { kind: 'changePlan', change: { key: ep.id, set: { enabled: false } } })
              // 停用完成后再标记 disabledOwners，确保之后所有发往该账号的 HTTP 请求都是停用后的违规新请求
              disabledOwners.add(pick.owner)
              stats.disables++
            } else {
              disabledOwners.delete(pick.owner)
              await rpcView(host, 'fuzz-user-1', { kind: 'changePlan', change: { key: ep.id, set: { enabled: true } } })
            }
          }
          break
        }
        case 5: {
          // 轮换某个凭据（换密钥）
          const pool = [
            { owner: 'go1', env: 'A10_FIXTURE_GO' },
            { owner: 'go2', env: 'FUZZ_GO2_EFF' },
            { owner: 'cc1', env: 'FUZZ_CC1' },
            { owner: 'syn1', env: 'FUZZ_SYN1' },
          ] as const
          const pick = pool[randInt(pool.length)]!
          const fresh = mint(pick.owner)
          registerKey(pick.owner, fresh)
          host.changeCredential(pick.env, fresh)
          stats.rotations++
          break
        }
        case 6: {
          // 切换 Command Code / Synthetic 额度状态（正常 / 耗尽 / 503 / 断网 / 403）
          const modes: readonly QMode[] = ['ok', 'exhausted', '503', 'offline', '403']
          const who = (['cc1', 'cc2', 'syn1'] as const)[randInt(3)]!
          qMode[who] = modes[randInt(modes.length)]!
          break
        }
        case 7: {
          // 改名（llm-pi-ai displayName 或 面板 label）
          await host.ctx.settings.mutate('llm-pi-ai' as never, [
            { op: 'set', path: ['providers', 'command-code', 'displayName'], value: `CC-${currentStep}` },
          ] as never)
          stats.renames++
          break
        }
        case 8: {
          // 动态加/删第二 Command Code 账号（bindAccount / changePlan remove）
          if (!cc2Bound) {
            const cc1 = await endpointOf('command-code')
            if (cc1 && cc1.enabled) {
              const rows = host.providers()
              if (!rows['command-code-2']) {
                await host.ctx.settings.mutate('llm-pi-ai' as never, [
                  { op: 'set', path: ['providers', 'command-code-2'], value: commandCodeProfile('FUZZ_CC2', 'Fuzz CC 2') },
                ] as never)
              }
              disabledOwners.delete('cc2')
              try {
                await rpc(host, 'fuzz-user-1', {
                  kind: 'bindAccount', route: cc1.route, ref: 'command-code-2', label: 'Fuzz CC 2', source: 'command-code', share: false,
                })
                cc2Bound = true
                stats.cc2Adds++
              } catch { /* ignore if route temporarily unavailable */ }
            }
          } else {
            const cc2 = await endpointOf('command-code-2')
            if (cc2) {
              await drainHolds()
              await rpcView(host, 'fuzz-user-1', { kind: 'changePlan', change: { remove: [cc2.id], seen: ['command-code-2'] } })
              disabledOwners.add('cc2')
              cc2Bound = false
              stats.cc2Removes++
            }
          }
          break
        }
        case 9: {
          // 切换独立配置行 baseURL（获准 Go <-> 非法 EVIL_URL）
          overrideEvil = !overrideEvil
          await updateOverride('baseURL', overrideEvil ? EVIL_URL : GO_CHAT_URL)
          stats.overrideEdits++
          break
        }
        case 10: {
          // 改面板选路（auto / go / command-code / synthetic）+ 偶尔 refresh
          const v = await rpcView(host, 'fuzz-user-1')
          const choices = ['auto', ...v.channels.filter(c => c.billing === 'subscription' && c.enabled).map(c => c.id)]
          const targetPick = choices[randInt(choices.length)]!
          try { await rpcView(host, 'fuzz-user-1', { kind: 'pick', value: targetPick }) } catch { /* ignore */ }
          if (randInt(2) === 0) await rpcView(host, 'fuzz-user-1', { kind: 'refresh' })
          break
        }
        case 11: {
          // 完整重启 Flash 插件
          await drainHolds()
          await flash.dispose()
          flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
          stats.restarts++
          break
        }
      }

      // 步级底线实时断言
      expect(officialHits, `第 ${currentStep} 步：官方余额关闭时官方替身必须 0 请求`).toBe(0)
      expect(paygHits, `第 ${currentStep} 步：第三方按量替身必须 0 请求`).toBe(0)
      expect(evilHits, `第 ${currentStep} 步：独立覆盖非法地址必须 0 请求`).toBe(0)
      expect(disabledNewHits, `第 ${currentStep} 步：停用账号不得收到新请求`).toEqual([])
    }

    // 排空全部在流请求后：名额必须 100% 归 0，且官方仍关闭
    await drainHolds()
    const finalView = await rpcView(host, 'fuzz-user-1')
    expect(finalView.capacity.totalInFlight).toBe(0)
    expect(finalView.channels.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
    expect(officialHits).toBe(0)
    expect(paygHits).toBe(0)
    expect(evilHits).toBe(0)
    expect(disabledNewHits).toEqual([])
    // 防空过检查：确认状态机真实跑了大量有效对话与各类状态迁移
    expect(stats.okChats).toBeGreaterThan(10)
    expect(stats.disables).toBeGreaterThan(3)
    expect(stats.rotations).toBeGreaterThan(3)
    expect(stats.restarts).toBeGreaterThanOrEqual(1)
    expect(inFlightByOwner.size).toBe(0)
  }, 60_000)
})
