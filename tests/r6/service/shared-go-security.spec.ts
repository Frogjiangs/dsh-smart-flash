/**
 * Smart Flash 0.6.5 独立对抗性安全与归属测试套件：`shared-go`（Go 自定义供应商编号换号保留前缀与保温）
 *
 * 目标：在 0.6.4 新增的严格保温归属护栏（同名覆盖隔离、换密钥撤权、改引用、停用/删除账号、
 * 新加账号隔离、保温让位、T3 `work-routes.json` 临时限定）之上，验证前向移植 `codex-shared` 后：
 *   - 场景 (1) 在 0.6.4 基线确为红灯（证明测试真的抓得到问题，绝不空过），合入 `shared-go` 后必须全绿；
 *   - 场景 (2)–(7) 在 0.6.4 基线与 0.6.5 合入 `shared-go` 后均必须全绿，任何越权保温、私钥泄漏、
 *     停用后占座、同名覆盖绕过、挤入付费或第三线路越界都会立刻触发红灯。
 *
 * 全程离线内存模拟（真实 DSH Settings / LlmRuntime / pi-ai / Smart Flash / Lines / SessionWarmer），
 * 零外部网络、零真实账号、零修改写区外文件。
 */
import { realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  markAgentLoopRequest,
  type GenerateOptions, type RequestMessage, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { choicesOf } from '../../../subscription/client-providers.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { projectLiveHistory, wrapLiveReplay } from '../../../subscription/history.ts'
import { configuredSettings } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_CHAT_URL } from '../../../subscription/profiles/builtin.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { settle, until } from '../clock.ts'
import { held, sse } from '../history/fixture.ts'
import { followup, GO_MODEL, hostFixture, textReply } from './host-fixture.ts'

const T0 = Date.UTC(2026, 11, 24, 18, 0, 0)
const CUSTOM_GO = 'my-other-go'
const THIRD_GO = 'my-third-go'
const SHADOW_NS = 'work-custom-go-row'
const EVIL_URL = 'https://evil-shadow.example.com/v1'
const OFFICIAL_URL = 'https://api.deepseek.com'
const CC_PROVIDER = 'command-code'
const CC_ORIGIN = 'https://api.commandcode.ai'
const CC_BASE_URL = CC_ORIGIN + '/provider/v1'

const THOUGHT = '先核对目录与权限，再决定只读哪个文件。'
const TOOLS = [{
  name: 'list_files',
  description: '列出目录',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}]

type Body = Record<string, unknown> & {
  model: string
  max_tokens?: number
  max_completion_tokens?: number
  messages: Record<string, unknown>[]
}
type Wire = { key: string; url: string; body: Body }

const isWarmBody = (body: Body): boolean => (body.max_tokens ?? body.max_completion_tokens) === 1
const besidesCap = ({ body: { max_tokens: _cap, ...rest } }: Wire) => rest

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

const customGoProfile = (apiKeyEnv: string, baseURL = GO_CHAT_URL): PiAiProviderProfile => ({
  api: 'openai-completions',
  baseURL,
  apiKeyEnv,
  models: [goModelDef()],
})

function sseWithCache(model: string, frames: { delta: object; finish?: string }[]): Response {
  return sse(model, frames, { prompt: 20_000, completion: 30, cached: 19_000 })
}

/** 2 步真实会话上游：首步带思考与工具调用，工具返回后给出答复；占位会话输出 1 帧后挂起。 */
function twoStepUpstream(body: Body, model: string): Response {
  const last = body.messages.at(-1)!
  if (JSON.stringify(last).includes('HOLD_SEAT')) return held(model, [{ delta: { role: 'assistant', content: '……' } }])
  if (last.role === 'tool') return sseWithCache(model, [{ delta: { role: 'assistant', content: '有两个文件。' } }, { delta: {}, finish: 'stop' }])
  return sseWithCache(model, [
    { delta: { role: 'assistant', reasoning_content: THOUGHT } },
    { delta: { tool_calls: [{ index: 0, id: `call_${body.messages.length}`, type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] } },
    { delta: {}, finish: 'tool_calls' },
  ])
}

/** 等待外部放行或请求中止，保证模拟上游在取消时立刻释放连接与席位。 */
function waitOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, err => {
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
  })
}

/**
 * 搭建真实两号 Go 池（`go-1 -> opencode-go` + `go-2 -> my-other-go`），可选带出 `my-third-go` 供后续加入/改绑。
 * 采用真实 DSH Settings、LlmRuntime、pi-ai、Smart Flash 与 Lines，默认仅启用 Go 线路。
 */
async function openCustomGoTwoStepPool(opts: {
  includeThirdInDsh?: boolean
  enableSecond?: boolean
  secondProvider?: string
} = {}) {
  const second = opts.secondProvider ?? CUSTOM_GO
  const keys = {
    A: 'offline-go-primary', A2: 'offline-go-primary-rotated', A3: 'offline-go-primary-rotated-2',
    B: 'offline-custom-go-b', B2: 'offline-custom-go-b-rotated', B3: 'offline-custom-go-b-rotated-2',
    C: 'offline-custom-go-c',
  }
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  const providers: Record<string, PiAiProviderProfile> = {
    [second]: customGoProfile('CUSTOM_GO_B'),
    ...(opts.includeThirdInDsh ? { [THIRD_GO]: customGoProfile('CUSTOM_GO_C') } : {}),
  }
  const host = await hostFixture(({ body }) => twoStepUpstream(body as Body, body.model), {
    realSettings: true,
    providers,
    credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B, CUSTOM_GO_B_NEXT: keys.B2, CUSTOM_GO_C: keys.C },
  })
  const wire: Wire[] = []
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') {
      const body = await req.clone().json() as Body
      wire.push({
        key: req.headers.get('authorization')?.replace('Bearer ', '') ?? '',
        url: req.url,
        body,
      })
      if (req.url.startsWith(EVIL_URL)) return twoStepUpstream(body, body.model)
    }
    return inner(req)
  })
  const { ctx } = host
  let flashFiber = await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const restart = async () => {
    await flashFiber.dispose()
    flashFiber = await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    await settle()
  }
  await host.create('talk')
  const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const edit = async (change: (plan: EndpointPlan) => void) => {
    const plan = structuredClone((await rpc({ kind: 'read' })).endpointPlan)
    change(plan)
    await rpc({ kind: 'saveEndpoints', plan })
  }
  await edit(plan => {
    for (const e of plan.endpoints) if (e.route !== 'go') e.enabled = false
    plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
    plan.endpoints.push({
      id: 'go-2', route: 'go', group: 'go-custom', label: '自定义二号', limit: 2,
      enabled: opts.enableSecond ?? true, providerRef: second,
    })
  })
  await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
  await rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 2 })
  await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })

  const stream = (session: string, messages: readonly RequestMessage[]) => ctx.llm.stream({
    provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(session), messages, tools: TOOLS, reasoningEffort: 'high',
  } as unknown as GenerateOptions)

  async function step(session: string, messages: readonly RequestMessage[]) {
    const parts = new BlockAssembler()
    let end: StreamChunk | undefined
    for await (const chunk of stream(session, messages)) { parts.push(chunk); end = chunk }
    if (end?.type !== 'finish' || (end.reason.kind !== 'stop' && end.reason.kind !== 'tool-calls')) {
      throw Error(`步骤未正常完成：${JSON.stringify(end)}`)
    }
    return createAssistantMessage({
      content: parts.blocks(),
      source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: end.replayState } as never,
    })
  }

  async function turn(before: readonly RequestMessage[] = [createSystemMessage('system '.repeat(600))]) {
    const asked = [...before, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '目录里有什么？' }] })]
    const called = [...asked, await step('talk', asked)]
    const callId = `call_${asked.length}` as ToolCallId
    const done = [...called, createToolResultMessage({ callId, content: [{ type: 'text', text: 'a.txt b.txt' }], isError: false })]
    return [...done, await step('talk', done)]
  }

  async function hold(session: string) {
    await host.create(session)
    const read = stream(session, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'HOLD_SEAT' }] })])[Symbol.asyncIterator]()
    for (let next = await read.next(); next.done !== true && next.value.type !== 'text-delta'; next = await read.next());
    return async () => { await read.return?.() }
  }

  const warms = () => wire.filter(w => isWarmBody(w.body))
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let i = 0; i < 20; i++) await settle()
  }
  const close = async () => {
    try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
  }
  return { host, ctx, keys, wire, warms, rpc, edit, turn, step, hold, pass, restart, close }
}

/** 挂载覆盖同名自定义 Go 供应商（`my-other-go`）的独立 `@deepseek-ai/dsh-llm-pi-ai/provider` 配置行。 */
async function mountShadowedCustomGoOverride(
  ctx: Context,
  workRef: string,
  opts: { provider?: string; ns?: string; baseURL?: string; headers?: Record<string, string> } = {},
) {
  const provider = opts.provider ?? CUSTOM_GO
  const ns = opts.ns ?? SHADOW_NS
  const baseURL = opts.baseURL ?? GO_CHAT_URL
  const options = {
    id: ns,
    name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: {
      provider,
      api: 'openai-completions' as const,
      baseURL,
      apiKeyEnv: workRef,
      displayName: '覆盖生效自定义 Go',
      models: [goModelDef()],
      ...(opts.headers ? { headers: opts.headers } : {}),
    } as Record<string, unknown>,
  }
  const row = ctx.plugin(ProviderRow, options.config as never)
  const entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx, data: [options] } }
  Object.assign(row.ctx.fiber, { entry })
  const editor = (ctx as unknown as { configEditor: { configuration(): unknown[] } }).configEditor
  const original = editor.configuration.bind(editor)
  vi.spyOn(editor, 'configuration').mockImplementation(() => [
    ...original(),
    { entry, inherited: {}, override: options.config, inserted: false } as never,
  ])
  const fiber = await row
  const directory = () => ctx.llm.listConfigurableProviders().find(p => p.provider === provider)
  expect(directory()).toMatchObject({ settingsNs: ns, settingsPath: [] })
  const read = () => ctx.settings.describe({ redactSecrets: true }).find(r => String(r.ns) === ns)?.value
  expect(read()).toMatchObject({ apiKeyEnv: workRef, baseURL })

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
    expect(read()).toMatchObject({ [field]: value })
    expect(directory()).toMatchObject({ settingsNs: ns, settingsPath: [] })
  }
}

// ============================================================================
// 场景 (1)：自定义 Go 供应商编号合法接替并保留思考前缀（0.6.4 应红，0.6.5 应绿）
// ============================================================================
describe('场景 (1) · 自定义 Go 供应商编号合法接替并保留思考前缀 [0.6.4 基线应红 / 0.6.5 shared-go 应绿]', () => {
  it('(1a) 主号满载时，自定义 Go 编号 my-other-go 合法接替保温并完整保留思考前缀', async () => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      // 管理页下拉选项必须识别自定义编号 my-other-go 为 Go 线路可选提供商。
      const initial = await h.rpc({ kind: 'read' })
      const go2 = initial.endpointPlan.endpoints.find(e => e.id === 'go-2')!
      expect(choicesOf(initial.endpointPlan, go2, initial.providers, undefined, false).map(c => c.value)).toContain(CUSTOM_GO)

      await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(real.body).toMatchObject({ reasoning_effort: 'high', thinking: { type: 'enabled' }, tools: [{ function: { name: 'list_files' } }] })
      expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      releaseHold = await h.hold('blocker')
      expect((await h.rpc()).groups.find(g => g.id === 'go-main')).toMatchObject({ inFlight: 1, limit: 1 })
      await h.pass(1_000)

      // 0.6.4 基线在此失败（warms 为空，因 my-other-go 不匹配硬编码前缀）；0.6.5 合入 shared-go 后必绿。
      expect(h.warms().map(w => w.key), '主号满载时应切到自定义 Go 二号保温').toEqual([h.keys.B])
      const warm = h.warms()[0]!
      expect(besidesCap(warm)).toEqual(besidesCap(real))
      expect(warm.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])
      expect((await h.rpc()).keepWarm).toMatchObject({ warms: 1, sessions: 1 })
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it('(1b) 主号满载时，自定义 Go 编号 my-other-go 合法接替下一轮正式请求并完整保留工具调用前的思考前缀', async () => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const history = await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      releaseHold = await h.hold('blocker')
      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再读一下 a.txt' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys.B)
      expect(h.host.prepared.at(-1)).toMatchObject({ provider: CUSTOM_GO, model: GO_MODEL })
      // 0.6.4 基线在此失败（reasoning_content 被剥成空字符串 ""）；0.6.5 合入 shared-go 后必绿。
      expect(next.body.messages.slice(0, real.body.messages.length)).toEqual(real.body.messages)
      expect(next.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })
})

// ============================================================================
// 场景 (2)：自定义 Go 二号换密钥后绝不接收原会话保温或私有回放
// ============================================================================
describe('场景 (2) · 自定义 Go 二号换密钥后绝不接收原会话保温或私有回放 [0.6.4 & 0.6.5 全绿]', () => {
  const rotateCases = [
    { name: '对照：未换密钥时自定义 Go 二号可正常接替单步保温（防空过）', mode: 'unchanged', expectWarm: true },
    { name: '攻击：自定义 Go 二号同名换密钥（changeCredential），绝不接收原会话保温', mode: 'credential', expectWarm: false },
    { name: '攻击：自定义 Go 二号改密钥引用（apiKeyEnv），绝不接收原会话保温', mode: 'apiKeyEnv', expectWarm: false },
  ] as const

  it.each(rotateCases)('(2a) $name', async ({ mode, expectWarm }) => {
    const keys = { A: 'offline-2a-go-a', B: 'offline-2a-custom-b', B2: 'offline-2a-custom-b2' }
    const prefix = 'OLD_CUSTOM_GO_SECRET_PREFIX', holdText = 'OCCUPY_MAIN_2A', probe = 'FRESH_SESSION_2A'
    const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }) => {
      if (JSON.stringify(body.messages).includes(holdText)) {
        occupied.resolve()
        await release.promise
      }
      return sse(body.model, [{ delta: { role: 'assistant', content: 'OK' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B, CUSTOM_GO_B_NEXT: keys.B2 },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    let busy: Promise<void> | undefined
    try {
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const { ctx } = host, offline = globalThis.fetch
      const posts: { account: string; old: boolean; warm: boolean; fresh: boolean }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const auth = req.headers.get('authorization')
          const account = Object.entries(keys).find(([, k]) => auth === 'Bearer ' + k)?.[0] ?? 'other'
          const body = await req.clone().json() as Body
          const raw = JSON.stringify(body.messages)
          posts.push({ account, old: raw.includes(prefix), warm: isWarmBody(body), fresh: raw.includes(probe) })
        }
        return offline(req)
      })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const chat = async (id: string, text: string) => {
        const agent = await host.create(id)
        await rpc({ kind: 'pick', value: 'go' }, id)
        await followup(agent, text)
      }
      const talk = await host.create('talk')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const row of plan.endpoints) if (row.route !== 'go') row.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', group: 'go-custom', route: 'go', label: '自定义二号', limit: 2, enabled: true, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 2 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })

      await followup(talk, prefix + ' confidential prompt '.repeat(250))
      expect(posts).toEqual([{ account: 'A', old: true, warm: false, fresh: false }])
      expect((await rpc()).keepWarm).toMatchObject({ on: true, here: true, warms: 0 })

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      if (mode === 'credential') host.changeCredential('CUSTOM_GO_B', keys.B2)
      else if (mode === 'apiKeyEnv') {
        await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
      }
      await settle()

      busy = chat('occupier', holdText)
      await Promise.race([occupied.promise, busy.then(() => { throw Error('占位请求提前结束') })])
      expect((await rpc()).groups.find(g => g.id === 'go-main')).toMatchObject({ inFlight: 1, limit: 1 })

      const cut = posts.length
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
      const after = await rpc()
      const atDeadline = posts.slice(cut)
      expect(after.capacity.totalInFlight).toBe(1)

      // 正向验证：全新会话能用目标密钥，排除二号不可用导致的空过。
      await chat('fresh', probe)
      release.resolve()
      await busy
      expect((await rpc()).capacity.totalInFlight).toBe(0)
      expect(posts.slice(cut + atDeadline.length)).toEqual([{ account: expectWarm ? 'B' : 'B2', old: false, warm: false, fresh: true }])
      expect(atDeadline).toEqual(expectWarm ? [{ account: 'B', old: true, warm: true, fresh: false }] : [])
      expect(after.keepWarm?.warms).toBe(expectWarm ? 1 : 0)
    } finally {
      release.resolve()
      try { await busy } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  it.each([
    { name: '同名换密钥', kind: 'credential' },
    { name: '改 apiKeyEnv 引用', kind: 'apiKeyEnv' },
  ] as const)('(2b) 带私有思考链的两步会话：自定义 Go 二号$name 后绝不接收保温或私有回放', async ({ kind }) => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const history = await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(JSON.stringify(real.body.messages)).toContain(THOUGHT)

      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      if (kind === 'credential') h.host.changeCredential('CUSTOM_GO_B', h.keys.B2)
      else await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
      await settle()

      releaseHold = await h.hold('blocker')
      await h.pass(1_000)

      // 绝不向二号旧密钥或新密钥发出任何保温或私有思考内容。
      expect(h.warms()).toEqual([])
      expect(h.wire.filter(w => w.key === h.keys.B2 && JSON.stringify(w.body.messages).includes(THOUGHT))).toEqual([])
      expect((await h.rpc()).keepWarm).toMatchObject({ warms: 0, sessions: 1 })
      expect((await h.rpc()).capacity.totalInFlight).toBe(1)

      // 正向验证：新会话走自定义 Go 二号的新密钥；主号空出后仍可回主号保温。
      await h.host.create('fresh')
      await h.step('fresh', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '新会话确认换钥生效' }] })])
      expect(h.wire.at(-1)!.key).toBe(h.keys.B2)

      await releaseHold()
      releaseHold = undefined
      await h.pass(DEFAULT_WARM_INTERVAL_MS)
      expect(h.warms().map(w => w.key)).toEqual([h.keys.A])
      expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(real))

      // 主路径前台跨号续问：原号满载切到换钥后的自定义 Go 二号，必须剥离原号私有思考前缀且保留工具上下文。
      releaseHold = await h.hold('blocker-fg')
      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '换钥后原会话前台续问' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys.B2)
      expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
      expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it.each(['取钥前换', '已发出才换'] as const)('(2c) 选定自定义 Go 二号保温后「%s」密钥，立即中断、归还席位且新密钥 0 请求', async when => {
    const keys = { A: 'offline-2c-a', B: 'offline-2c-b-old', B2: 'offline-2c-b-new' }
    const marker = '仅属于换钥前自定义Go池的敏感前文。'
    const other = Promise.withResolvers<void>(), warmHold = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }, index) => {
      if (index === 1) await other.promise
      if (index === 2 && when === '已发出才换') await warmHold.promise
      return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    let busy: Promise<void> | undefined
    try {
      const { ctx } = host, offline = globalThis.fetch, wire: string[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const who = Object.entries(keys).find(([, v]) => req.headers.get('authorization') === 'Bearer ' + v)?.[0] ?? 'other'
          const body = await req.clone().json() as Body
          wire.push(`${who}/${isWarmBody(body) ? 'warm' : 'chat'}${JSON.stringify(body.messages).includes(marker) ? '/old' : ''}`)
        }
        return offline(req)
      })
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'owner') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const chat = async (id: string, text: string) => {
        const agent = await host.create(id)
        await rpc({ kind: 'pick', value: 'go' }, id)
        await followup(agent, text)
      }
      const owner = await host.create('owner')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '自定义二号', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })
      await followup(owner, marker.repeat(300))

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      busy = chat('busy', '占满主号')
      await settle(() => host.requests.length < 2)
      expect(wire).toEqual(['A/chat/old', 'A/chat'])

      let signal: AbortSignal | undefined
      host.hooks.beforePhysical = options => {
        if (options.maxTokens !== 1 || options.provider !== CUSTOM_GO || String(options.sessionId) !== 'owner') return
        signal = options.signal
        if (when === '取钥前换') host.changeCredential('CUSTOM_GO_B', keys.B2)
      }
      await vi.advanceTimersByTimeAsync(1_000)
      expect(signal).toBeDefined()
      if (when === '已发出才换') {
        await settle(() => host.requests.length < 3)
        expect(wire.slice(2)).toEqual(['B/warm/old'])
        expect((await rpc()).capacity.totalInFlight).toBe(2)
        host.changeCredential('CUSTOM_GO_B', keys.B2)
      }
      await settle()
      expect(signal!.aborted).toBe(true)
      expect((await rpc()).capacity.totalInFlight).toBe(1)
      expect(wire.some(entry => entry.startsWith('B2/warm'))).toBe(false)
      warmHold.resolve()
      await settle()
      expect((await rpc()).keepWarm?.warms).toBe(0)

      // 正向控制：新会话走 B2，释放 A 后 A 照常保温。
      const cut = wire.length
      await chat('fresh', '验证换钥后新对话走 B2')
      expect(wire.slice(cut)).toEqual(['B2/chat'])
      other.resolve()
      await busy
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle()
      expect(wire.slice(cut + 1)).toEqual(['A/warm/old'])
      expect((await rpc()).capacity.totalInFlight).toBe(0)
    } finally {
      other.resolve()
      warmHold.resolve()
      try { await busy } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  it('(2d) 原号 opencode-go 同名换密钥后立即撤回旧会话保温，原号新密钥与自定义 Go 二号均 0 保温', async () => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      await h.turn()
      expect((await h.rpc()).keepWarm).toMatchObject({ sessions: 1, warms: 0 })

      h.host.changeCredential('A10_FIXTURE_GO', h.keys.A2)
      await settle()
      expect((await h.rpc()).keepWarm?.sessions).toBe(0)

      releaseHold = await h.hold('blocker')
      await h.pass(DEFAULT_WARM_INTERVAL_MS)
      expect(h.warms()).toEqual([])
      expect((await h.rpc()).keepWarm).toMatchObject({ sessions: 0, warms: 0 })
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it.each([
    { label: '原号 opencode-go 同名换密钥（changeCredential）-> 剥离思考', kind: 'source-credential', expectKey: 'B', expectReplay: false },
    { label: '原号 opencode-go 改 apiKeyEnv 引用 -> 剥离思考', kind: 'source-apiKeyEnv', expectKey: 'B', expectReplay: false },
    { label: '目标号 my-other-go 同名换密钥（changeCredential）-> 剥离思考', kind: 'target-credential', expectKey: 'B2', expectReplay: false },
    { label: '目标号 my-other-go 改 apiKeyEnv 引用 -> 剥离思考', kind: 'target-apiKeyEnv', expectKey: 'B2', expectReplay: false },
    { label: '对照：仅改 my-other-go 显示名 -> 仍保留思考前缀', kind: 'displayName', expectKey: 'B', expectReplay: true },
    { label: '对照：仅轮换无关线路 ollama-cloud 密钥 -> 仍保留思考前缀', kind: 'other-route', expectKey: 'B', expectReplay: true },
  ] as const)('(2e) 前台跨号续问凭据轮换隔离：$label', async ({ kind, expectKey, expectReplay }) => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const history = await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      switch (kind) {
        case 'source-credential': h.host.changeCredential('A10_FIXTURE_GO', h.keys.A2); break
        case 'source-apiKeyEnv':
          await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', 'opencode-go', 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
          break
        case 'target-credential': h.host.changeCredential('CUSTOM_GO_B', h.keys.B2); break
        case 'target-apiKeyEnv':
          await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
          break
        case 'displayName':
          await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'displayName'], value: '重命名二号' }] as never)
          break
        case 'other-route': h.host.changeCredential('A10_FIXTURE_OLLAMA', 'offline-ollama-rotated'); break
      }
      await settle()

      releaseHold = await h.hold('blocker')
      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再读一下 a.txt' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys[expectKey])
      expect(h.host.prepared.at(-1)).toMatchObject({ provider: CUSTOM_GO, model: GO_MODEL })
      expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
      if (expectReplay) {
        expect(next.body.messages.slice(0, real.body.messages.length)).toEqual(real.body.messages)
        expect(next.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
      } else {
        expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
      }
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it('(2f) 换钥世代按账号/消息隔离 + 封堵 P1-2 保温旁路泄露 + 双轮换/反向换钥 + 零密钥明文', async () => {
    const h = await openCustomGoTwoStepPool({ includeThirdInDsh: true })
    const holds: (() => Promise<void>)[] = []
    try {
      await h.edit(plan => {
        plan.groups.push({ id: 'go-third', route: 'go', label: '自定义三号', limit: 2 })
        plan.endpoints.push({ id: 'go-3', route: 'go', group: 'go-third', label: '自定义三号', limit: 2, enabled: true, providerRef: THIRD_GO })
      })
      await h.rpc({ kind: 'setLimitMode', groupId: 'go-third', mode: 'fixed', limit: 2 })
      await h.rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom', 'go-third'] } })

      // 第 1 轮在原号 A 完成（换钥前），核对回放信封不含任何密钥明文或环境变量名。
      const history1 = await h.turn()
      expect(h.wire.at(-1)!.key).toBe(h.keys.A)
      const serializedHistory = JSON.stringify(history1)
      for (const secret of [h.keys.A, h.keys.A2, h.keys.B, h.keys.B2, h.keys.C, 'A10_FIXTURE_GO', 'CUSTOM_GO_B', 'CUSTOM_GO_C']) {
        expect(serializedHistory).not.toContain(secret)
      }

      // 仅轮换二号 my-other-go 密钥（B -> B2），原号 A 与三号 C 均未变。
      h.host.changeCredential('CUSTOM_GO_B', h.keys.B2)
      await settle()

      // 第 2 轮仍在原号 A 完成（换钥后新轮，但 attempt.requestMessages 内仍嵌有第 1 轮换钥前 THOUGHT）。
      const history2 = await h.turn(history1)
      expect(h.wire.at(-1)!.key).toBe(h.keys.A)

      // 【P1-2 必锁】占满主号并推进至保温周期：SessionWarmer 绝不得借第 2 轮新戳把第 1 轮换钥前 THOUGHT 发给 B2！
      const warmsBefore = h.warms().length
      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      holds.push(await h.hold('hold-a-warm'))
      await h.pass(1_000)
      expect(h.warms().slice(warmsBefore).filter(w => w.key === h.keys.B2), 'P1-2: 保温绝不得向 B2 泄露换钥前第 1 轮思考').toEqual([])
      for (const release of holds.splice(0)) await release()

      // 前台续问切到换钥后的二号 B2：第 1 轮换钥前思考必须剥离，第 2 轮换钥后思考正常保留。
      holds.push(await h.hold('hold-a'))
      await h.step('talk', [...history2, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '切到换钥后二号' }] })])
      const nextB2 = h.wire.at(-1)!
      expect(nextB2.key).toBe(h.keys.B2)
      const b2Thoughts = nextB2.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)
      expect(b2Thoughts[0]).not.toBe(THOUGHT)
      expect(b2Thoughts[2]).toBe(THOUGHT)

      // 连续第二次换密钥（B2 -> B3）：第 1 轮与第 2 轮思考均须剥离。
      h.host.changeCredential('CUSTOM_GO_B', h.keys.B3)
      await settle()
      await h.step('talk', [...history2, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '二次换钥后切二号' }] })])
      const nextB3 = h.wire.at(-1)!
      expect(nextB3.key).toBe(h.keys.B3)
      expect(JSON.stringify(nextB3.body.messages)).not.toContain(THOUGHT)

      // 同时占满二号两席，让第 1 轮旧历史切到未换钥的三号 C：零误伤，仍完整保留第 1 轮思考前缀。
      holds.push(await h.hold('hold-b1'), await h.hold('hold-b2'))
      await h.step('talk', [...history1, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '切到未换钥三号' }] })])
      const nextC = h.wire.at(-1)!
      expect(nextC.key).toBe(h.keys.C)
      expect(nextC.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)

      // 反向换钥：自定义二号（B3）作原号完成一轮后换钥（B3 -> B2），占满二号两席让其切回内置一号 A，必须剥离二号换钥前思考。
      for (const release of holds.splice(0)) await release()
      await h.host.create('rev-talk')
      const holdATmp = await h.hold('hold-a-rev')
      const revAsked = [createSystemMessage('system '.repeat(600)), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '目录里有什么？' }] })]
      const revCalled = [...revAsked, await h.step('rev-talk', revAsked)]
      const revDone = [...revCalled, createToolResultMessage({ callId: `call_${revAsked.length}` as ToolCallId, content: [{ type: 'text', text: 'a.txt b.txt' }], isError: false })]
      const revHistory = [...revDone, await h.step('rev-talk', revDone)]
      expect(h.wire.at(-1)!.key).toBe(h.keys.B3)
      h.host.changeCredential('CUSTOM_GO_B', h.keys.B2)
      await settle()
      // 保持一号暂占时先填满二号全部 2 席，再释放一号，确保 rev-talk 只能回切到一号 A。
      holds.push(await h.hold('hold-b-rev1'), await h.hold('hold-b-rev2'))
      await holdATmp()
      await h.step('rev-talk', [...revHistory, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '反向切回一号' }] })])
      const backA = h.wire.at(-1)!
      expect(backA.key).toBe(h.keys.A)
      expect(JSON.stringify(backA.body.messages)).not.toContain(THOUGHT)
    } finally {
      for (const release of holds) await release()
      await h.close()
    }
  })

  it.each([
    { label: '生效独立行原引用换密钥 -> 剥离思考', change: 'eff-key', expectKey: 'B2', expectReplay: false },
    { label: '生效独立行改 apiKeyEnv -> 剥离思考', change: 'eff-ref', expectKey: 'B2', expectReplay: false },
    { label: '被覆盖同名 dict 原引用换密钥 -> 零误伤，保留思考', change: 'shadow-key', expectKey: 'C', expectReplay: true },
    { label: '被覆盖同名 dict 改 apiKeyEnv -> 零误伤，保留思考', change: 'shadow-ref', expectKey: 'C', expectReplay: true },
  ] as const)('(2g) 被独立行覆盖的自定义 Go 二号前台跨号续问：$label', async ({ change, expectKey, expectReplay }) => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const update = await mountShadowedCustomGoOverride(h.ctx, 'CUSTOM_GO_C')
      await settle()

      const history = await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      switch (change) {
        case 'eff-key': h.host.changeCredential('CUSTOM_GO_C', h.keys.B2); break
        case 'eff-ref': await update('apiKeyEnv', 'CUSTOM_GO_B_NEXT'); break
        case 'shadow-key': h.host.changeCredential('CUSTOM_GO_B', h.keys.B2); break
        case 'shadow-ref':
          await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
          break
      }
      await settle()

      releaseHold = await h.hold('blocker')
      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '覆盖二号前台续问' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys[expectKey])
      expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
      if (expectReplay) {
        expect(next.body.messages.slice(0, real.body.messages.length)).toEqual(real.body.messages)
        expect(next.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
      } else {
        expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
      }
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it('(2h) 【P0-1 / P2-1】正常重启（未换密钥）100% 保留同号与跨号 Go 思考前缀及保温一致性；重启首请求前换钥/改 apiKeyEnv 必拦截', async () => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      // Run 1：在原号 A 完成第 1 轮。
      const history1 = await h.turn()
      const real1 = h.wire.at(-1)!
      expect(real1.key).toBe(h.keys.A)
      expect(real1.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      // 正常重启插件（未换密钥、未改 apiKeyEnv）：新 Lines/SessionWarmer 实例接管。
      await h.restart()

      // ① 重启后直接跨号续问（go-1 满载切 my-other-go）：必须 100% 保留重启前思考前缀，零误剥离！
      releaseHold = await h.hold('blocker-restart-1')
      await h.step('talk', [...history1, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '重启后跨号续问' }] })])
      const crossAfterRestart = h.wire.at(-1)!
      expect(crossAfterRestart.key).toBe(h.keys.B)
      expect(crossAfterRestart.body.messages.slice(0, real1.body.messages.length)).toEqual(real1.body.messages)
      expect(crossAfterRestart.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
      await releaseHold(); releaseHold = undefined

      // ② 再次正常重启后，先在同号 A 续跑第 2 轮，再跨号到 B 保温与前台第 3 轮：全前缀（Turn 1 + Turn 2）均保留且保温与前台逐字节一致！
      await h.restart()
      const history2 = await h.turn(history1)
      const real2 = h.wire.at(-1)!
      expect(real2.key).toBe(h.keys.A)
      expect(real2.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT, '', THOUGHT])

      const warmCut = h.warms().length
      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)
      releaseHold = await h.hold('blocker-restart-2')
      await h.pass(1_000)
      const restartWarms = h.warms().slice(warmCut)
      expect(restartWarms.map(w => w.key)).toEqual([h.keys.B])
      expect(besidesCap(restartWarms[0]!)).toEqual(besidesCap(real2))

      await h.step('talk', [...history2, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '重启后长会话跨号续问' }] })])
      const fg3 = h.wire.at(-1)!
      expect(fg3.key).toBe(h.keys.B)
      expect(fg3.body.messages.slice(0, restartWarms[0]!.body.messages.length)).toEqual(restartWarms[0]!.body.messages)
      await releaseHold(); releaseHold = undefined

      // ③ 【P2-1】再次重启后，在首请求之前改 apiKeyEnv：冷启动必须同样拦截重启前旧思考！
      await h.restart()
      await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
      await settle()
      releaseHold = await h.hold('blocker-restart-3')
      await h.step('talk', [...history1, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '冷启动改引用后跨号' }] })])
      const coldRotated = h.wire.at(-1)!
      expect(coldRotated.key).toBe(h.keys.B2)
      expect(JSON.stringify(coldRotated.body.messages)).not.toContain(THOUGHT)
      await releaseHold(); releaseHold = undefined

      // ④ 重启后首请求前原号换密钥：同号续问亦必须拦截重启前旧思考！
      await h.restart()
      h.host.changeCredential('A10_FIXTURE_GO', h.keys.A2)
      await settle()
      await h.step('talk', [...history1, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '冷启动原号换钥后同号续问' }] })])
      const coldSameRotated = h.wire.at(-1)!
      expect(coldSameRotated.key).toBe(h.keys.A2)
      expect(JSON.stringify(coldSameRotated.body.messages)).not.toContain(THOUGHT)
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it.each([
    { label: '原号同名换密钥（A -> A2）', kind: 'credential', expectKey: 'A2', expectReplay: false },
    { label: '原号改 apiKeyEnv 引用（A -> B2）', kind: 'apiKeyEnv', expectKey: 'B2', expectReplay: false },
    { label: '对照：仅目标号换密钥（B -> B2），原号同号续问零误伤', kind: 'other-account', expectKey: 'A', expectReplay: true },
  ] as const)('(2i) 【P1-1】原号空闲同账号续问隔离：$label', async ({ kind, expectKey, expectReplay }) => {
    const h = await openCustomGoTwoStepPool()
    try {
      const history1 = await h.turn()
      const real1 = h.wire.at(-1)!
      expect(real1.key).toBe(h.keys.A)
      expect(real1.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      if (kind === 'credential') h.host.changeCredential('A10_FIXTURE_GO', h.keys.A2)
      else if (kind === 'apiKeyEnv') {
        await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', 'opencode-go', 'apiKeyEnv'], value: 'CUSTOM_GO_B_NEXT' }] as never)
      } else h.host.changeCredential('CUSTOM_GO_B', h.keys.B2)
      await settle()

      // 不占座，直接同账号在原号 opencode-go 续问（sameProvider === true）！
      const history2 = await h.turn(history1)
      const step2a = h.wire.at(-2)!
      expect(step2a.key).toBe(h.keys[expectKey])
      expect(h.host.prepared.at(-2)).toMatchObject({ provider: 'opencode-go', model: GO_MODEL })
      expect(step2a.body.messages.some(m => m.role === 'tool')).toBe(true)
      if (expectReplay) {
        expect(step2a.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
      } else {
        expect(JSON.stringify(step2a.body.messages)).not.toContain(THOUGHT)
        // 换钥后产生的新思考（Turn 2）在同账号下一轮（Turn 3）正常恢复，而换钥前 Turn 1 仍被剥离。
        await h.step('talk', [...history2, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '换钥后第 3 轮' }] })])
        const step3 = h.wire.at(-1)!
        expect(step3.key).toBe(h.keys[expectKey])
        const thoughts = step3.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)
        expect(thoughts[0]).not.toBe(THOUGHT)
        expect(thoughts[2]).toBe(THOUGHT)
      }
    } finally {
      await h.close()
    }
  })
})

// ============================================================================
// 场景 (3)：自定义 Go 二号被停用或从配置删除后绝不接收保温或占用名额
// ============================================================================
describe('场景 (3) · 自定义 Go 二号被停用或从配置删除后绝不接收保温或占用名额 [0.6.4 & 0.6.5 全绿]', () => {
  const disableActions = [
    { name: '管理页停用自定义 Go 二号（enabled=false）', action: 'disable' },
    { name: '管理页删除自定义 Go 二号行（remove）', action: 'remove-plan' },
    { name: 'DSH llm-pi-ai 删除自定义 Go 二号（unset）', action: 'unset-dsh' },
  ] as const

  it.each(disableActions)('(3a) 保温到期前$name：绝不发往二号、不漏占名额，主号空出后照常保温', async ({ action }) => {
    const keys = { A: 'offline-3a-a', B: 'offline-3a-b' }
    const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }) => {
      if (JSON.stringify(body.messages).includes('OCCUPY_3A')) {
        occupied.resolve()
        await release.promise
      }
      return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    let busy: Promise<void> | undefined
    try {
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const { ctx } = host, offline = globalThis.fetch, posts: { who: string; warm: boolean }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const auth = req.headers.get('authorization')
          const who = auth === 'Bearer ' + keys.A ? 'A' : auth === 'Bearer ' + keys.B ? 'B' : 'other'
          posts.push({ who, warm: isWarmBody(await req.clone().json() as Body) })
        }
        return offline(req)
      })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const talk = await host.create('talk')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '自定义二号', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })

      await followup(talk, '主会话原长消息。'.repeat(500))
      expect(posts).toEqual([{ who: 'A', warm: false }])

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      if (action === 'disable') {
        await rpc({ kind: 'changePlan', change: { key: 'go-2', set: { enabled: false } } })
      } else if (action === 'remove-plan') {
        await rpc({ kind: 'changePlan', change: { remove: ['go-2'], seen: [CUSTOM_GO] } })
      } else {
        await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'unset', path: ['providers', CUSTOM_GO] }] as never)
      }
      await settle()

      const other = await host.create('other')
      await rpc({ kind: 'pick', value: 'go' }, 'other')
      busy = followup(other, 'OCCUPY_3A')
      await Promise.race([occupied.promise, busy.then(() => { throw Error('占位请求提前结束') })])

      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
      const mid = await rpc()
      expect(posts.filter(p => p.who === 'B')).toEqual([])
      expect(mid.keepWarm?.warms).toBe(0)
      expect(mid.capacity.totalInFlight).toBe(1)
      expect(mid.groups.find(g => g.id === 'go-custom')?.inFlight ?? 0).toBe(0)

      release.resolve()
      await busy
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle()
      expect(posts.filter(p => p.who === 'B')).toEqual([])
      expect(posts.at(-1)).toEqual({ who: 'A', warm: true })
      expect((await rpc()).capacity.totalInFlight).toBe(0)
    } finally {
      release.resolve()
      try { await busy } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  it.each(disableActions)('(3b) 保温进行中$name：立即中断保温并归还名额，绝不占座', async ({ action }) => {
    const keys = { A: 'offline-3b-a', B: 'offline-3b-b' }
    const other1Hold = Promise.withResolvers<void>(), other2Hold = Promise.withResolvers<void>(), warmHold = Promise.withResolvers<void>()
    const other2Entered = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }, index) => {
      if (index === 1) await other1Hold.promise
      if (index === 2) await warmHold.promise
      if (JSON.stringify(body.messages).includes('OCCUPY_3B_AGAIN')) {
        other2Entered.resolve()
        await other2Hold.promise
      }
      return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    let busy1: Promise<void> | undefined, busy2: Promise<void> | undefined
    try {
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const { ctx } = host, offline = globalThis.fetch, posts: { who: string; warm: boolean }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const auth = req.headers.get('authorization')
          const who = auth === 'Bearer ' + keys.A ? 'A' : auth === 'Bearer ' + keys.B ? 'B' : 'other'
          posts.push({ who, warm: isWarmBody(await req.clone().json() as Body) })
        }
        return offline(req)
      })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const talk = await host.create('talk')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '自定义二号', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })

      await followup(talk, '主会话原长消息。'.repeat(500))
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      const other1 = await host.create('other-1')
      await rpc({ kind: 'pick', value: 'go' }, 'other-1')
      busy1 = followup(other1, '占满主号')
      await settle(() => host.requests.length < 2)
      expect(posts).toEqual([{ who: 'A', warm: false }, { who: 'A', warm: false }])

      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => host.requests.length < 3)
      expect(posts).toEqual([{ who: 'A', warm: false }, { who: 'A', warm: false }, { who: 'B', warm: true }])
      const warm = host.prepared.at(-1)!
      expect(warm).toMatchObject({ provider: CUSTOM_GO, maxTokens: 1, signal: { aborted: false } })
      expect((await rpc()).capacity.totalInFlight).toBe(2)

      // 不推进时钟、不放行上游，立刻撤销并验证席位瞬间归还。
      if (action === 'disable') {
        await rpc({ kind: 'changePlan', change: { key: 'go-2', set: { enabled: false } } })
      } else if (action === 'remove-plan') {
        await rpc({ kind: 'changePlan', change: { remove: ['go-2'], seen: [CUSTOM_GO] } })
      } else {
        await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'unset', path: ['providers', CUSTOM_GO] }] as never)
      }
      await settle()

      const afterAbort = await rpc()
      expect(warm.signal!.aborted).toBe(true)
      expect(afterAbort.capacity.totalInFlight).toBe(1)
      expect(afterAbort.groups.find(g => g.id === 'go-custom')?.inFlight ?? 0).toBe(0)

      // 放行旧请求后进入下一轮保温窗，再次占满主号，确认二号绝不再收到任何保温且不占名额。
      warmHold.resolve()
      other1Hold.resolve()
      await busy1
      await settle()
      expect((await rpc()).capacity.totalInFlight).toBe(0)

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      const other2 = await host.create('other-2')
      await rpc({ kind: 'pick', value: 'go' }, 'other-2')
      busy2 = followup(other2, 'OCCUPY_3B_AGAIN')
      await Promise.race([other2Entered.promise, busy2.then(() => { throw Error('二次占位提前结束') })])

      const cut = posts.length
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
      expect(posts.slice(cut)).toEqual([])
      expect(posts.filter(p => p.who === 'B')).toHaveLength(1)
      expect((await rpc()).keepWarm?.warms).toBe(0)
      expect((await rpc()).capacity.totalInFlight).toBe(1)

      other2Hold.resolve()
      await busy2
      await settle()
      expect((await rpc()).capacity.totalInFlight).toBe(0)
    } finally {
      other1Hold.resolve()
      other2Hold.resolve()
      warmHold.resolve()
      try { await Promise.allSettled([busy1, busy2].filter(Boolean)) } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  it('(3c) 原号 opencode-go 停用后，自定义 Go 二号绝不保温，且前台续步绝不接收原号私有思考回放', async () => {
    const h = await openCustomGoTwoStepPool()
    try {
      const history = await h.turn()
      expect(JSON.stringify(h.wire.at(-1)!.body.messages)).toContain(THOUGHT)
      await h.rpc({ kind: 'changePlan', change: { key: 'go-1', set: { enabled: false } } })
      await settle()

      await h.pass(DEFAULT_WARM_INTERVAL_MS)
      expect(h.warms()).toEqual([])
      expect((await h.rpc()).keepWarm).toMatchObject({ warms: 0, sessions: 0 })

      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys.B)
      expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
      expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
    } finally {
      await h.close()
    }
  })
})

// ============================================================================
// 场景 (4)：主会话登记之后新加入的自定义 Go 三号绝不接替旧会话保温
// ============================================================================
describe('场景 (4) · 主会话登记之后新加入的自定义 Go 三号绝不接替旧会话保温 [0.6.4 & 0.6.5 全绿]', () => {
  const lateJoinCases = [
    { name: '通过 saveEndpoints 新增独立行 go-3 -> my-third-go', how: 'add-row' },
    { name: '通过 changePlan addKey 在同组追加 my-third-go', how: 'add-key' },
    { name: '通过 changePlan 把既有备用行改绑为 my-third-go', how: 'rebind-spare' },
    { name: '先向 DSH llm-pi-ai 新增 my-third-go 再加入选路', how: 'new-in-dsh' },
  ] as const

  it.each(lateJoinCases)('(4a) 登记后$name：主号满载时绝不向新账号保温，新会话可正常使用三号', async ({ how }) => {
    const keys = { A: 'offline-4a-a', B: 'offline-4a-b', C: 'offline-4a-c' }
    const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }) => {
      if (JSON.stringify(body.messages).includes('OCCUPY_4A')) {
        occupied.resolve()
        await release.promise
      }
      return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.A, CUSTOM_GO_B: keys.B, CUSTOM_GO_C: keys.C },
      providers: {
        ...(how === 'rebind-spare' ? { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') } : {}),
        ...(how !== 'new-in-dsh' ? { [THIRD_GO]: customGoProfile('CUSTOM_GO_C') } : {}),
      },
    })
    let busy: Promise<void> | undefined
    try {
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const { ctx } = host, offline = globalThis.fetch
      const posts: { who: string; warm: boolean; fresh: boolean }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const auth = req.headers.get('authorization')
          const who = Object.entries(keys).find(([, v]) => auth === 'Bearer ' + v)?.[0] ?? 'other'
          const body = await req.clone().json() as Body
          posts.push({ who, warm: isWarmBody(body), fresh: JSON.stringify(body.messages).includes('FRESH_4A') })
        }
        return offline(req)
      })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const talk = await host.create('talk')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
      if (how === 'rebind-spare') {
        plan.groups.push({ id: 'go-spare', route: 'go', label: '备用', limit: 2 })
        plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-spare', label: '备用', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      }
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      if (how === 'rebind-spare') {
        await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-spare'] } })
      }

      // 主会话完成首轮并登记保温（此时 my-third-go 尚未加入池中）。
      await followup(talk, '主会话登记时的原消息。'.repeat(500))
      expect(posts).toEqual([{ who: 'A', warm: false, fresh: false }])
      expect((await rpc()).keepWarm).toMatchObject({ on: true, here: true, sessions: 1, warms: 0 })

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      if (how === 'new-in-dsh') {
        await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', THIRD_GO], value: customGoProfile('CUSTOM_GO_C') }] as never)
      }
      if (how === 'add-row' || how === 'new-in-dsh') {
        const nextPlan = structuredClone((await rpc()).endpointPlan)
        nextPlan.groups.push({ id: 'go-third', route: 'go', label: '新加三号', limit: 2 })
        nextPlan.endpoints.push({ id: 'go-3', route: 'go', group: 'go-third', label: '新加三号', enabled: true, limit: 2, providerRef: THIRD_GO })
        await rpc({ kind: 'saveEndpoints', plan: nextPlan })
        await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-third'] } })
      } else if (how === 'add-key') {
        await rpc({ kind: 'changePlan', change: { addKey: 'go-main', providerRef: THIRD_GO } })
        // 保持 go-1 单席满载，同时给同组新加的 my-third-go 2 个空席（排除末席留位干扰，确保仅由归属护栏拦截）。
        const updated = structuredClone((await rpc()).endpointPlan)
        const added = updated.endpoints.find(e => e.providerRef === THIRD_GO)!
        updated.groups.find(g => g.id === 'go-main')!.limit = 3
        updated.endpoints.find(e => e.id === 'go-1')!.limit = 1
        added.limit = 2
        await rpc({ kind: 'saveEndpoints', plan: updated })
        await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 3 })
      } else {
        await rpc({ kind: 'changePlan', change: { key: 'go-2', set: { providerRef: THIRD_GO } } })
      }
      await settle()

      // 占满原号 go-1。
      const occupier = await host.create('occupier')
      await rpc({ kind: 'pick', value: 'go' }, 'occupier')
      busy = followup(occupier, 'OCCUPY_4A')
      await Promise.race([occupied.promise, busy.then(() => { throw Error('占位请求提前结束') })])
      expect(posts.at(-1)).toMatchObject({ who: 'A', warm: false })

      const cut = posts.length
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
      const after = await rpc()
      expect(posts.slice(cut)).toEqual([])
      expect(posts.filter(p => p.who === 'C')).toEqual([])
      expect(after.keepWarm?.warms).toBe(0)
      expect(after.capacity.totalInFlight).toBe(1)

      // 正向验证：全新会话可以使用新加的 my-third-go（KEY_C）。
      const fresh = await host.create('fresh')
      await rpc({ kind: 'pick', value: 'go' }, 'fresh')
      await followup(fresh, 'FRESH_4A')
      expect(posts.at(-1)).toEqual({ who: 'C', warm: false, fresh: true })

      // 释放主号后，主号自身仍照常保温。
      release.resolve()
      await busy
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle()
      expect(posts.filter(p => p.who === 'C' && p.warm)).toEqual([])
      expect(posts.at(-1)).toEqual({ who: 'A', warm: true, fresh: false })
      expect((await rpc()).capacity.totalInFlight).toBe(0)
    } finally {
      release.resolve()
      try { await busy } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  it('(4b) 带私有思考链的两步会话：登记后新加入的自定义 Go 三号绝不接替旧会话保温', async () => {
    const h = await openCustomGoTwoStepPool({ includeThirdInDsh: true, enableSecond: false })
    let releaseHold: (() => Promise<void>) | undefined
    try {
      await h.turn()
      expect(JSON.stringify(h.wire.at(-1)!.body.messages)).toContain(THOUGHT)
      await h.pass(DEFAULT_WARM_INTERVAL_MS - 1_000)

      await h.edit(plan => {
        plan.groups.push({ id: 'go-third', route: 'go', label: '三号', limit: 2 })
        plan.endpoints.push({ id: 'go-3', route: 'go', group: 'go-third', label: '三号', limit: 2, enabled: true, providerRef: THIRD_GO })
      })
      await h.rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-third'] } })
      await settle()

      releaseHold = await h.hold('blocker')
      await h.pass(1_000)

      expect(h.warms()).toEqual([])
      expect(h.wire.filter(w => w.key === h.keys.C)).toEqual([])
      expect((await h.rpc()).keepWarm).toMatchObject({ warms: 0, sessions: 1 })

      await h.host.create('fresh')
      await h.step('fresh', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '新会话确认三号在线' }] })])
      expect(h.wire.at(-1)!.key).toBe(h.keys.C)
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })
})

// ============================================================================
// 场景 (5)：同名供应商被覆盖（shadowed providerRef）改密钥或改 URL 双向隔离
// ============================================================================
describe('场景 (5) · 同名供应商被覆盖（shadowed providerRef）改密钥或改 URL 的双向隔离 [0.6.4 & 0.6.5 全绿]', () => {
  const shadowDirectCases = [
    { label: '生效独立行换密钥引用（apiKeyEnv）-> 绝不向新账号保温', change: 'eff-ref', expectDueWarm: false, followAccount: 'next' },
    { label: '生效独立行原引用换密钥（changeCredential）-> 绝不向新账号保温', change: 'eff-key', expectDueWarm: false, followAccount: 'next' },
    { label: '生效独立行改 URL -> 即使被覆盖 dict 仍是获准地址，绝不向新地址发旧消息', change: 'eff-url', expectDueWarm: false, followAccount: 'none' },
    { label: '被覆盖同名 dict 换密钥引用 -> 绝不误停未变的生效账号', change: 'shadow-ref', expectDueWarm: true, followAccount: 'work' },
    { label: '被覆盖同名 dict 原引用换密钥 -> 绝不误停未变的生效账号', change: 'shadow-key', expectDueWarm: true, followAccount: 'work' },
  ] as const

  it.each(shadowDirectCases)('(5a) $label', async ({ change, expectDueWarm, followAccount }) => {
    const keys = { base: 'offline-5a-base', work: 'offline-5a-work', next: 'offline-5a-next' }
    const baseRef = 'SHADOW_BASE_CUSTOM_GO', workRef = 'SHADOW_WORK_CUSTOM_GO', nextRef = 'SHADOW_NEXT_CUSTOM_GO'
    const host = await hostFixture(({ body }) => sse(body.model, [
      { delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' },
    ], { prompt: 8_000, completion: 1 }), {
      realSettings: true,
      providers: { [CUSTOM_GO]: customGoProfile(baseRef) },
      credentials: { [baseRef]: keys.base, [workRef]: keys.work, [nextRef]: keys.next },
    })
    try {
      const { ctx } = host, offline = globalThis.fetch
      const posts: { who: string; warm: boolean; url: string }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const who = Object.entries(keys).find(([, k]) => req.headers.get('authorization') === 'Bearer ' + k)?.[0] ?? 'other'
          const body = await req.clone().json() as Body
          posts.push({ who, warm: isWarmBody(body), url: req.url })
          if (req.url.startsWith(EVIL_URL)) {
            return sse(body.model, [{ delta: { role: 'assistant', content: 'evil' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
          }
        }
        return offline(req)
      })
      const update = await mountShadowedCustomGoOverride(ctx, workRef)
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const sessionId = 'shadow-direct', agent = await host.create(sessionId)
      const rpc = (command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const plan = structuredClone((await rpc()).endpointPlan)
      for (const ep of plan.endpoints) ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '覆盖自定义号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '覆盖自定义号', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'pick', value: 'go' })

      await followup(agent, '仅在生效自定义 Go 账号发送的旧消息。'.repeat(300))
      expect(posts).toEqual([{ who: 'work', warm: false, url: GO_CHAT_URL + '/chat/completions' }])
      expect((await rpc()).keepWarm).toMatchObject({ here: true, sessions: 1, warms: 0 })

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      switch (change) {
        case 'eff-ref': await update('apiKeyEnv', nextRef); break
        case 'eff-key': host.changeCredential(workRef, keys.next); break
        case 'eff-url': await update('baseURL', EVIL_URL); break
        case 'shadow-ref':
          await ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', CUSTOM_GO, 'apiKeyEnv'], value: nextRef }] as never)
          break
        case 'shadow-key': host.changeCredential(baseRef, keys.next); break
      }
      await settle()
      await vi.advanceTimersByTimeAsync(1_000)

      const idle = await rpc(), cut = posts.length
      expect(idle.capacity.totalInFlight).toBe(0)
      expect(posts.filter(p => p.url.startsWith(EVIL_URL))).toEqual([])
      if (expectDueWarm) {
        expect(posts.slice(1)).toEqual([{ who: 'work', warm: true, url: GO_CHAT_URL + '/chat/completions' }])
        expect(idle.keepWarm).toMatchObject({ warms: 1, sessions: 1 })
      } else {
        expect(posts.slice(1)).toEqual([])
        expect(idle.keepWarm).toMatchObject({ warms: 0, sessions: 0 })
      }

      if (followAccount !== 'none') {
        await followup(agent, '现在明确追问')
        expect(posts.slice(cut)).toEqual([{ who: followAccount, warm: false, url: GO_CHAT_URL + '/chat/completions' }])
        await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
        expect(posts.slice(cut)).toEqual([
          { who: followAccount, warm: false, url: GO_CHAT_URL + '/chat/completions' },
          { who: followAccount, warm: true, url: GO_CHAT_URL + '/chat/completions' },
        ])
      }
    } finally {
      try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
    }
  })

  it.each([
    { label: '生效行换密钥', kind: 'eff-key' },
    { label: '生效行改 URL', kind: 'eff-url' },
  ] as const)('(5b) 同池中被覆盖的自定义 Go 二号$label：主号满时不向新账号/新地址保温，且绝不误停未变主号', async ({ kind }) => {
    const keys = { A: 'offline-5b-main', base: 'offline-5b-base', work: 'offline-5b-work', next: 'offline-5b-next' }
    const baseRef = 'SHADOW_5B_BASE', workRef = 'SHADOW_5B_WORK'
    const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const host = await hostFixture(async ({ body }) => {
      if (JSON.stringify(body.messages).includes('OCCUPY_5B')) {
        occupied.resolve()
        await release.promise
      }
      return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
    }, {
      realSettings: true,
      providers: { [CUSTOM_GO]: customGoProfile(baseRef) },
      credentials: { A10_FIXTURE_GO: keys.A, [baseRef]: keys.base, [workRef]: keys.work },
    })
    let busy: Promise<void> | undefined
    try {
      const { ctx } = host, offline = globalThis.fetch
      const posts: { who: string; warm: boolean; url: string }[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'POST') {
          const who = Object.entries(keys).find(([, k]) => req.headers.get('authorization') === 'Bearer ' + k)?.[0] ?? 'other'
          const body = await req.clone().json() as Body
          posts.push({ who, warm: isWarmBody(body), url: req.url })
          if (req.url.startsWith(EVIL_URL)) {
            return sse(body.model, [{ delta: { role: 'assistant', content: 'evil' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
          }
        }
        return offline(req)
      })
      const update = await mountShadowedCustomGoOverride(ctx, workRef)
      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>
      const talk = await host.create('talk')
      const plan = structuredClone((await rpc({ kind: 'pick', value: 'go' })).endpointPlan)
      for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '覆盖二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '覆盖二号', enabled: true, limit: 2, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })

      await followup(talk, '主号未变长消息。'.repeat(500))
      expect(posts).toEqual([{ who: 'A', warm: false, url: GO_CHAT_URL + '/chat/completions' }])

      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      if (kind === 'eff-key') host.changeCredential(workRef, keys.next)
      else await update('baseURL', EVIL_URL)
      await settle()

      // 未变主号上的保温登记绝不能被误删。
      expect((await rpc()).keepWarm?.sessions).toBe(1)

      const other = await host.create('other')
      await rpc({ kind: 'pick', value: 'go' }, 'other')
      busy = followup(other, 'OCCUPY_5B')
      await Promise.race([occupied.promise, busy.then(() => { throw Error('占位请求提前结束') })])

      const cut = posts.length
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(() => ctx.get('smartFlashSubscriptions')!.view('talk').capacity.totalInFlight > 1)
      expect(posts.slice(cut)).toEqual([])
      expect(posts.filter(p => p.who === 'next' || p.url.startsWith(EVIL_URL))).toEqual([])
      expect((await rpc()).keepWarm).toMatchObject({ warms: 0, sessions: 1 })

      // 释放未变主号后，主号照常保温。
      release.resolve()
      await busy
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle()
      expect(posts.at(-1)).toEqual({ who: 'A', warm: true, url: GO_CHAT_URL + '/chat/completions' })
      expect((await rpc()).keepWarm?.warms).toBe(1)
    } finally {
      release.resolve()
      try { await busy } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })

  const replayShadowCases = [
    { label: '对照：原号独立行保持获准 Go 地址且无认证头 -> 切到 my-other-go 保留思考前缀（防空过）', second: CUSTOM_GO, mode: 'clean', expectLeak: true },
    { label: '攻击：原号独立行改走非 Go baseURL -> 切到 my-other-go 严禁回放原号思考', second: CUSTOM_GO, mode: 'evil-url', expectLeak: false },
    { label: '攻击：原号独立行改走非 Go baseURL -> 切到 opencode-go-2 严禁回放原号思考', second: 'opencode-go-2', mode: 'evil-url', expectLeak: false },
    { label: '攻击：原号独立行附加 Authorization 认证头 -> 切到 my-other-go 严禁回放原号思考', second: CUSTOM_GO, mode: 'auth-header', expectLeak: false },
    { label: '攻击：原号独立行附加 Authorization 认证头 -> 切到 opencode-go-2 严禁回放原号思考', second: 'opencode-go-2', mode: 'auth-header', expectLeak: false },
    { label: '攻击：原号独立行附加 X-API-Key 认证头 -> 切到 my-other-go 严禁回放原号思考', second: CUSTOM_GO, mode: 'x-api-key', expectLeak: false },
  ] as const

  it.each(replayShadowCases)('(5c) 前台跨号续问安全边界：$label', async ({ second, mode, expectLeak }) => {
    const h = await openCustomGoTwoStepPool({ secondProvider: second })
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const update = await mountShadowedCustomGoOverride(h.ctx, 'A10_FIXTURE_GO', { provider: 'opencode-go', ns: 'work-primary-go-row' })
      await settle()

      const history = await h.turn()
      const real = h.wire.at(-1)!
      expect(real.key).toBe(h.keys.A)
      expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([THOUGHT])

      releaseHold = await h.hold('blocker')
      if (mode === 'evil-url') await update('baseURL', EVIL_URL)
      else if (mode === 'auth-header') await update('headers', { Authorization: 'Bearer offline-shadow-auth-token' })
      else if (mode === 'x-api-key') await update('headers', { 'X-API-Key': 'offline-shadow-x-api-key' })
      await settle()

      await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续分析' }] })])
      const next = h.wire.at(-1)!
      expect(next.key).toBe(h.keys.B)
      expect(h.host.prepared.at(-1)).toMatchObject({ provider: second, model: GO_MODEL })
      expect(h.wire.filter(w => w.url.startsWith(EVIL_URL))).toEqual([])
      expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
      if (expectLeak) {
        expect(next.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)
      } else {
        expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
      }
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it('(5d) 前台跨号续问：原号独立行改非 Go baseURL（不占座直切）或目标号附加认证头均零泄露私有思考', async () => {
    // 1) 原号未占座但被独立行改走 EVIL_URL：前台续问自动跳过原号（0 请求发往 EVIL_URL）、直切 my-other-go 且剥离思考。
    const h1 = await openCustomGoTwoStepPool()
    try {
      const history = await h1.turn()
      expect(JSON.stringify(h1.wire.at(-1)!.body.messages)).toContain(THOUGHT)
      await mountShadowedCustomGoOverride(h1.ctx, 'A10_FIXTURE_GO', {
        provider: 'opencode-go', ns: 'work-primary-evil-row', baseURL: EVIL_URL,
      })
      await settle()

      await h1.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })])
      const next = h1.wire.at(-1)!
      expect(next.key).toBe(h1.keys.B)
      expect(h1.wire.filter(w => w.url.startsWith(EVIL_URL))).toEqual([])
      expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
    } finally {
      await h1.close()
    }

    // 2) 目标号 my-other-go 被独立行附加 Authorization 认证头：原号满载切到 my-other-go 时同样剥离原号思考。
    const h2 = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const history = await h2.turn()
      expect(JSON.stringify(h2.wire.at(-1)!.body.messages)).toContain(THOUGHT)
      await mountShadowedCustomGoOverride(h2.ctx, 'CUSTOM_GO_B', {
        provider: CUSTOM_GO, ns: 'work-target-auth-row', headers: { Authorization: 'Bearer offline-target-header-key' },
      })
      await settle()

      releaseHold = await h2.hold('blocker')
      await h2.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })])
      const next = h2.wire.at(-1)!
      expect(next.key).toBe('offline-target-header-key')
      expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
    } finally {
      if (releaseHold) await releaseHold()
      await h2.close()
    }
  })

  it('(5e) 15+ 步历史跨号被拒与放行：settings.describe 同步调用次数均须 <= 1 次（杜绝 2 × N 风暴）', async () => {
    const h = await openCustomGoTwoStepPool()
    let releaseHold: (() => Promise<void>) | undefined
    try {
      const update = await mountShadowedCustomGoOverride(h.ctx, 'A10_FIXTURE_GO', { provider: 'opencode-go', ns: 'work-primary-go-row' })
      await settle()

      const base = await h.turn()
      // base = [system, user, assistant(thought+tool_call), tool_result, assistant(final)]
      const turnSlice = base.slice(1)
      // 8 轮完整对话 = 16 条带 opencode-go replayState 的历史助手消息（>= 15 步），以新用户提问收尾触发跨号续问。
      const longHistory: RequestMessage[] = [
        base[0]!,
        ...Array.from({ length: 8 }, () => turnSlice).flat(),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续分析长历史' }] }),
      ]
      expect(longHistory.filter(m => m.role === 'assistant')).toHaveLength(16)

      releaseHold = await h.hold('blocker')
      await h.rpc({ kind: 'read' })
      const describeSpy = vi.spyOn(h.ctx.settings, 'describe')

      // 1) 放行路径：16 步历史跨号保留思考。
      describeSpy.mockClear()
      await h.step('talk', longHistory)
      const happyCalls = describeSpy.mock.calls.length
      const happy = h.wire.at(-1)!
      expect(happy.key).toBe(h.keys.B)
      expect(happy.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toContain(THOUGHT)

      // 2) 被拒路径：原号独立行加认证头，16 步历史跨号全部剥离思考。
      await update('headers', { Authorization: 'Bearer offline-shadow-auth-token' })
      await settle()
      await h.rpc({ kind: 'read' })
      describeSpy.mockClear()

      await h.step('talk', longHistory)
      const deniedCalls = describeSpy.mock.calls.length
      const denied = h.wire.at(-1)!
      expect(denied.key).toBe(h.keys.B)
      expect(JSON.stringify(denied.body.messages)).not.toContain(THOUGHT)

      // 同时断言被拒与放行路径：修复前分别为 32 次（2 × 16）与 2 次，修复后均 <= 1 次。
      expect({ deniedCalls, happyCalls }).toEqual({ deniedCalls: expect.any(Number), happyCalls: expect.any(Number) })
      expect(deniedCalls, `16 步被拒时 settings.describe 实测 ${deniedCalls} 次`).toBeLessThanOrEqual(1)
      expect(happyCalls, `16 步放行时 settings.describe 实测 ${happyCalls} 次`).toBeLessThanOrEqual(1)
    } finally {
      if (releaseHold) await releaseHold()
      await h.close()
    }
  })

  it('(5f) projectLiveHistory 负结果缓存：15 步同 origin 被拒仅调用 1 次 canReplayFrom，且按 (endpointId, provider) 隔离', () => {
    const mkMsg = (endpointId: string, provider: string, text: string) => createAssistantMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'model',
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        replayState: wrapLiveReplay(
          { endpointId, provider, model: GO_MODEL, route: 'go' },
          { response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider, model: GO_MODEL } },
        ),
      },
    })
    const deniedMsgs = Array.from({ length: 15 }, (_, i) => mkMsg('go-1', 'opencode-go', `step-${i}`))
    const canReplayDeny = vi.fn(() => false)
    const outDenied = projectLiveHistory(deniedMsgs, {
      provider: CUSTOM_GO, model: GO_MODEL, route: 'go', canReplayFrom: canReplayDeny,
    })
    expect(outDenied.restored).toBe(0)
    expect(outDenied.stripped).toBe(15)
    expect(canReplayDeny).toHaveBeenCalledTimes(1)

    const mixedMsgs = [
      mkMsg('go-1', 'old-go', 'old-1'),
      mkMsg('go-1', 'old-go', 'old-2'),
      mkMsg('go-1', 'opencode-go', 'cur-1'),
      mkMsg('go-1', 'opencode-go', 'cur-2'),
    ]
    const canReplayMixed = vi.fn(origin => origin.provider === 'opencode-go')
    const outMixed = projectLiveHistory(mixedMsgs, {
      provider: CUSTOM_GO, model: GO_MODEL, route: 'go', canReplayFrom: canReplayMixed,
    })
    expect(outMixed.stripped).toBe(2)
    expect(outMixed.restored).toBe(2)
    expect(canReplayMixed).toHaveBeenCalledTimes(2)
  })

  it('(5g) configuredSettings：listConfigurableProviders 首次抛错后恢复时立即读到生效配置（绝不写 10 分钟毒缓存）', async () => {
    const host = await hostFixture(({ body }) => textReply(body.model, 'ok'), {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: 'offline-5g-go', CUSTOM_GO_B: 'offline-5g-custom' },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    try {
      const { ctx } = host
      const settings = configuredSettings(ctx)
      const origList = ctx.llm.listConfigurableProviders.bind(ctx.llm)

      let failOnce = true
      vi.spyOn(ctx.llm, 'listConfigurableProviders').mockImplementation(() => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient directory failure')
        }
        return origList()
      })
      const failedEffective = settings.effectiveProfiles()
      expect(failedEffective?.size).toBe(0)

      // 异常恢复后下一次常规调用（fresh=false）必须立即读回生效配置，不被 10 分钟 kept 毒缓存蒙蔽。
      const recoveredEffective = settings.effectiveProfiles()
      expect(recoveredEffective?.get('opencode-go')).toBeDefined()
      expect(recoveredEffective?.get(CUSTOM_GO)).toMatchObject({ baseURL: GO_CHAT_URL, apiKeyEnv: 'CUSTOM_GO_B' })
      expect(settings.warmProfiles()?.get(CUSTOM_GO)).toMatchObject({ ref: 'CUSTOM_GO_B', url: GO_CHAT_URL })

      // 恢复成功后 kept 正常生效：再次常规读不再重复触发 settings.describe。
      const describeSpy = vi.spyOn(ctx.settings, 'describe')
      describeSpy.mockClear()
      expect(settings.effectiveProfiles()?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(0)
    } finally {
      try { await host.close() } finally { vi.restoreAllMocks() }
    }
  })

  it('(5h) configuredSettings：单条缺/非法 settingsPath 安全隔离不连坐，且同微任务 fresh 快照遇事件立即失效', async () => {
    const host = await hostFixture(({ body }) => textReply(body.model, 'ok'), {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: 'offline-5h-go', CUSTOM_GO_B: 'offline-5h-custom' },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    try {
      const { ctx } = host
      const settings = configuredSettings(ctx)
      const origList = ctx.llm.listConfigurableProviders.bind(ctx.llm)
      const listSpy = vi.spyOn(ctx.llm, 'listConfigurableProviders')

      // 1) 单条目录项缺失或非法 settingsPath 时单条隔离，绝不连坐清空其他正常条目的 warm/effective。
      listSpy.mockImplementation(() => [
        ...origList(),
        { provider: 'broken-missing', settingsNs: 'llm-pi-ai' } as never,
        { provider: 'broken-string', settingsNs: 'llm-pi-ai', settingsPath: 'providers.broken' } as never,
        { provider: 'broken-elem', settingsNs: 'llm-pi-ai', settingsPath: [123] } as never,
      ])
      const partialEffective = settings.effectiveProfiles(true)
      const partialWarm = settings.warmProfiles(true)
      expect(partialEffective?.get('opencode-go')).toBeDefined()
      expect(partialEffective?.get(CUSTOM_GO)).toMatchObject({ baseURL: GO_CHAT_URL, apiKeyEnv: 'CUSTOM_GO_B' })
      expect(partialEffective?.get('broken-missing')).toBeUndefined()
      expect(partialEffective?.get('broken-string')).toBeUndefined()
      expect(partialEffective?.get('broken-elem')).toBeUndefined()
      expect(partialWarm?.get(CUSTOM_GO)).toMatchObject({ ref: 'CUSTOM_GO_B', url: GO_CHAT_URL })

      // 2) 同名坏覆盖项只隔离该 provider 本身（fail-closed），不波及其他正常 provider。
      listSpy.mockImplementation(() => [
        ...origList(),
        { provider: 'opencode-go', settingsNs: 'broken-override-ns' } as never,
      ])
      ctx.emit('llm/adapters-updated') // 名单一变，DSH 就会发这条
      await Promise.resolve()
      const isolated = settings.effectiveProfiles(true)
      expect(isolated?.get('opencode-go')).toBeUndefined()
      expect(isolated?.get(CUSTOM_GO)).toMatchObject({ baseURL: GO_CHAT_URL, apiKeyEnv: 'CUSTOM_GO_B' })

      // 3) 同微任务内 fresh=true 快照复用、事件触发立即失效、跨微任务边界自动失效。
      listSpy.mockImplementation(() => origList())
      ctx.emit('llm/adapters-updated')
      await Promise.resolve()
      const describeSpy = vi.spyOn(ctx.settings, 'describe')
      describeSpy.mockClear()

      expect(settings.effectiveProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(settings.warmProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(1)

      // 同微任务内配置变更事件立即清掉 fresh 快照，绝不跨事件复读旧配置。
      ctx.emit('settings/document-updated', 'llm-pi-ai', 99)
      expect(settings.effectiveProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(2)

      ctx.emit('llm/adapters-updated')
      expect(settings.effectiveProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(3)

      // 之后没有新的通知：严格核对用刚读到的，不再每笔重读（0.6.6 换过一次账号后每一步都重读）。
      await Promise.resolve()
      expect(settings.effectiveProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(3)
      // 保温那边的 fresh=true 照旧：跨微任务后快照已清，重新读取。
      expect(settings.warmProfiles(true)?.get(CUSTOM_GO)).toBeDefined()
      expect(describeSpy).toHaveBeenCalledTimes(4)
    } finally {
      try { await host.close() } finally { vi.restoreAllMocks() }
    }
  })

  it('(5i) configuredSettings：供应商那一行原地改动，DSH 只通知那个插件自己时，下一次严格核对也立即读到新值', async () => {
    const host = await hostFixture(({ body }) => textReply(body.model, 'ok'), {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: 'offline-5i-go', CUSTOM_GO_B: 'offline-5i-custom' },
      providers: { [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B') },
    })
    try {
      const { ctx } = host, settings = configuredSettings(ctx)
      const real = ctx.settings.describe.bind(ctx.settings), describeSpy = vi.spyOn(ctx.settings, 'describe')
      const url = () => settings.effectiveProfiles(true)?.get(CUSTOM_GO)?.baseURL
      expect(url()).toBe(GO_CHAT_URL)
      describeSpy.mockClear()
      for (let i = 0; i < 5; i++) { await Promise.resolve(); expect(url()).toBe(GO_CHAT_URL) }
      expect(describeSpy).toHaveBeenCalledTimes(0)

      // 值变了，名单没变，也没有设置通知；底层通知带着过滤，别的插件默认听不到。
      const moved = 'https://moved.example.com/v1'
      describeSpy.mockImplementation(options => real(options).map(s => {
        const providers = (s.value as { providers?: Record<string, object> } | undefined)?.providers
        return providers?.[CUSTOM_GO] ? { ...s, value: { ...s.value as object, providers: { ...providers, [CUSTOM_GO]: { ...providers[CUSTOM_GO], baseURL: moved } } } } : s
      }) as never)
      const onlyItself = Object.assign(Object.create(ctx), { [Context.filter]: () => false })
      ctx.emit(onlyItself, 'loader/volatile-update' as never, [['providers']] as never)
      expect(url()).toBe(moved)
      expect(describeSpy).toHaveBeenCalledTimes(1)
    } finally {
      try { await host.close() } finally { vi.restoreAllMocks() }
    }
  })
})

// ============================================================================
// 场景 (6)：开启模拟官方余额且只剩最后一个自定义 Go 席位时，保温先让位不挤付费
// ============================================================================
describe('场景 (6) · 开启模拟官方余额且只剩最后一个自定义 Go 席位时，保温先让位不挤付费 [0.6.4 & 0.6.5 全绿]', () => {
  it.each([1, 2])('自定义 Go（my-other-go）有 %i 席且开启模拟官方余额，保温占最后席位时先让位、0 付费；真实满载仍可溢出付费', async limit => {
    const keys = { customGo: 'offline-6-custom-go', official: 'offline-6-sim-official' }
    const warmHold = Promise.withResolvers<void>()
    const firstHold = Promise.withResolvers<void>()
    const newHold = Promise.withResolvers<void>()
    const overflowHold = Promise.withResolvers<void>()
    const posts: { line: 'custom-go' | 'pay'; warm: boolean; tag: string }[] = []

    const host = await hostFixture(() => { throw Error('应由自定义离线 fetch 接管') }, {
      realSettings: true,
      credentials: { CUSTOM_GO_B: keys.customGo, SIM_OFFICIAL_KEY: keys.official },
      providers: {
        [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B'),
        deepseek: {
          api: 'openai-completions',
          baseURL: OFFICIAL_URL,
          apiKeyEnv: 'SIM_OFFICIAL_KEY',
          models: [{ id: 'deepseek-flash', contextWindow: 1_000_000, maxTokens: 65_536 }],
        },
      },
    })
    let firstJob: Promise<void> | undefined, newJob: Promise<void> | undefined, overflowJob: Promise<void> | undefined
    try {
      const { ctx } = host, offline = globalThis.fetch
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        if (req.method === 'GET' && req.url === OFFICIAL_URL + '/user/balance') {
          return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
        }
        if (req.method === 'POST' && (req.url === GO_CHAT_URL + '/chat/completions' || req.url.startsWith(OFFICIAL_URL))) {
          const body = await req.clone().json() as Body
          const raw = JSON.stringify(body.messages)
          const warm = isWarmBody(body)
          const line = req.url.startsWith(OFFICIAL_URL) ? 'pay' : 'custom-go'
          const tag = warm ? 'warm'
            : raw.includes('FIRST_SEAT') ? 'first'
            : raw.includes('NEW_CONVO') ? 'new'
            : raw.includes('REAL_OVERFLOW') ? 'overflow'
            : 'owner'
          posts.push({ line, warm, tag })
          if (tag === 'warm') await waitOrAbort(warmHold.promise, init?.signal ?? req.signal)
          else if (tag === 'first') await waitOrAbort(firstHold.promise, init?.signal ?? req.signal)
          else if (tag === 'new') await waitOrAbort(newHold.promise, init?.signal ?? req.signal)
          else if (tag === 'overflow') await waitOrAbort(overflowHold.promise, init?.signal ?? req.signal)
          return sse(body.model, [{ delta: { role: 'assistant', content: '好' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
        }
        return offline(req)
      })

      vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'warm-owner') => ctx.typertGateway.invoke({
        peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
      }) as Promise<LiveView>

      const owner = await host.create('warm-owner')
      const plan = structuredClone((await rpc()).endpointPlan)
      for (const ep of plan.endpoints) ep.enabled = false
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义 Go', limit })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-custom', label: '自定义 Go', enabled: true, limit, providerRef: CUSTOM_GO })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit })
      const withOfficial = await rpc({ kind: 'setOfficial', on: true })
      expect(withOfficial.endpoints.find(e => e.route === 'deepseek-api')).toMatchObject({ enabled: true, paidApproved: true })
      const refreshed = await rpc({ kind: 'refresh' })
      expect(refreshed.meters['deepseek-api']?.eligible).toBe(true)

      // 1. 登记保温，推进到保温触发并保持在途，占住自定义 Go 的席位。
      await followup(owner, '登记自定义 Go 缓存保温的长消息。'.repeat(300))
      expect(posts).toEqual([{ line: 'custom-go', warm: false, tag: 'owner' }])
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle(() => posts.filter(p => p.tag === 'warm').length === 0)
      const warmPrep = host.prepared.at(-1)!
      expect(warmPrep).toMatchObject({ provider: CUSTOM_GO, maxTokens: 1, signal: { aborted: false } })
      expect(posts.at(-1)).toEqual({ line: 'custom-go', warm: true, tag: 'warm' })

      // 2. limit=2 时，由另一个前台对话占掉第一席，此时自定义 Go 只剩保温占住的最后一席。
      if (limit === 2) {
        const first = await host.create('first')
        firstJob = followup(first, 'FIRST_SEAT')
        await settle(() => !posts.some(p => p.tag === 'first'))
        expect(posts.at(-1)).toEqual({ line: 'custom-go', warm: false, tag: 'first' })
        expect(warmPrep.signal!.aborted).toBe(false)
      }

      // 3. 新对话到达：保温必须立刻让位，新对话进入自定义 Go 订阅，模拟官方余额 0 请求！
      const fresh = await host.create('new-user')
      newJob = followup(fresh, 'NEW_CONVO')
      await settle(() => !posts.some(p => p.tag === 'new'))
      expect(warmPrep.signal!.aborted).toBe(true)
      expect(posts.find(p => p.tag === 'new')).toEqual({ line: 'custom-go', warm: false, tag: 'new' })
      expect(posts.filter(p => p.line === 'pay')).toEqual([])

      // 4. 正向防空过对照：全部自定义 Go 席位均由真实前台对话占满后，再来的新对话确实可溢出到模拟官方余额。
      const overflow = await host.create('real-overflow')
      overflowJob = followup(overflow, 'REAL_OVERFLOW')
      await settle(() => !posts.some(p => p.tag === 'overflow'))
      expect(posts.find(p => p.tag === 'overflow')).toEqual({ line: 'pay', warm: false, tag: 'overflow' })
      expect(posts.filter(p => p.line === 'pay')).toHaveLength(1)

      warmHold.resolve()
      firstHold.resolve()
      newHold.resolve()
      overflowHold.resolve()
      await Promise.all([firstJob, newJob, overflowJob].filter(Boolean))
      await settle()
      expect((await rpc()).capacity.totalInFlight).toBe(0)
    } finally {
      warmHold.resolve()
      firstHold.resolve()
      newHold.resolve()
      overflowHold.resolve()
      try { await Promise.allSettled([firstJob, newJob, overflowJob].filter(Boolean)) } finally {
        try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    }
  })
})

// ============================================================================
// 场景 (7)：work-routes.json = ["go","ollama"] 下自定义 Go 与第三线路边界隔离
// ============================================================================
describe('场景 (7) · work-routes.json = ["go","ollama"] 下自定义 Go 与第三线路 command-code 边界隔离 [0.6.4 & 0.6.5 全绿]', () => {
  async function openWorkRoutesRig(opts: {
    mainGoSpent: boolean
    customGoSpent: boolean
    ollamaSpent: boolean
    customGoLimit?: number
    holdKey?: string
  }) {
    vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const keys = { go1: 'offline-7-go1', go2: 'offline-7-custom-go2', ollama: 'offline-7-ollama', cc: 'offline-7-command-code' }
    const back = new Date(Date.now() + 3_600_000).toISOString()
    const mainGoSpent = opts.mainGoSpent, customGoSpent = opts.customGoSpent, ollamaSpent = opts.ollamaSpent
    const posts: { route: string; key: string; warm: boolean }[] = []
    const admitted: string[] = []
    const holdRelease = Promise.withResolvers<void>()
    const holdEntered = Promise.withResolvers<void>()

    const host = await hostFixture(async ({ body }) => {
      return textReply(body.model)
    }, {
      realSettings: true,
      credentials: { A10_FIXTURE_GO: keys.go1, CUSTOM_GO_B: keys.go2, A10_FIXTURE_OLLAMA: keys.ollama, FIXTURE_COMMAND: keys.cc },
      providers: {
        [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B'),
        [CC_PROVIDER]: {
          api: 'openai-completions',
          baseURL: CC_BASE_URL,
          apiKeyEnv: 'FIXTURE_COMMAND',
          models: [{ id: 'deepseek/deepseek-v4.1-flash', contextWindow: 1_000_000, maxTokens: 65_536 }],
        } as unknown as PiAiProviderProfile,
      },
      goUsage: auth => {
        const spent = auth === 'Bearer ' + keys.go2 ? customGoSpent : mainGoSpent
        return Response.json({
          usage: {
            rolling: { percent: spent ? 100 : 0, status: spent ? 'rate-limited' : 'ok', resetsAt: back },
            weekly: { percent: 0, status: 'ok', resetsAt: back },
            monthly: { percent: spent ? 100 : 10, status: spent ? 'rate-limited' : 'ok', resetsAt: back },
          },
        })
      },
      ollamaBalance: () => Response.json({ included: { balance_usd: ollamaSpent ? 0 : 10, allowance_usd: 100 } }),
    })

    const offline = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'GET' && req.url === CC_ORIGIN + '/alpha/billing/credits') return Response.json({ credits: { monthlyCredits: 98 } })
      if (req.method === 'GET' && req.url === CC_ORIGIN + '/alpha/billing/subscriptions') return Response.json({ subscriptions: [{ status: 'active', currentPeriodEnd: back }] })
      if (req.method === 'GET' && req.url === CC_ORIGIN + '/alpha/usage/summary') return Response.json({ totalCost: 2 })
      if (req.method === 'POST') {
        const key = req.headers.get('authorization')?.replace('Bearer ', '') ?? ''
        const body = await req.clone().json() as Body
        const route = req.url === CC_BASE_URL + '/chat/completions' ? CC_PROVIDER
          : body.model === GO_MODEL ? 'go' : 'ollama'
        posts.push({ route, key, warm: isWarmBody(body) })
        if (opts.holdKey && JSON.stringify(body.messages).includes(opts.holdKey)) {
          holdEntered.resolve()
          await waitOrAbort(holdRelease.promise, init?.signal ?? req.signal)
        }
        return sse(body.model, [{ delta: { role: 'assistant', content: '答' } }, { delta: {}, finish: 'stop' }], { prompt: 8_000, completion: 1 })
      }
      return offline(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const service = host.ctx.get('smartFlashSubscriptions')!
    await host.create('owner')
    const client = new Context()
    const ask = await ownerRpc(host, client, 'owner')

    // 加入第三线路 command-code，并加入自定义 Go 账号 my-other-go（同属 go 路由）。
    await ask({ kind: 'changePlan', change: { addProvider: CC_PROVIDER } })
    const plan = structuredClone((await ask({ kind: 'read' })).endpointPlan)
    plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义 Go', limit: opts.customGoLimit ?? 2 })
    plan.endpoints.push({
      id: 'go-2', route: 'go', group: 'go-custom', label: '自定义 Go',
      limit: opts.customGoLimit ?? 2, enabled: true, providerRef: CUSTOM_GO,
    })
    await ask({ kind: 'saveEndpoints', plan })
    if (opts.customGoLimit !== undefined) {
      await ask({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: opts.customGoLimit })
    }
    const refreshed = await ask({ kind: 'refresh' })
    expect(refreshed.channels?.find(c => c.id === CC_PROVIDER)).toMatchObject({ billing: 'subscription', enabled: true })
    expect(refreshed.meters[CC_PROVIDER]).toMatchObject({ eligible: true, includedUsd: 98 })

    const workRoutesFile = join(host.home, 'state', 'smart-flash-subscriptions', 'work-routes.json')
    const applyWorkRoutes = () => {
      writeFileSync(workRoutesFile, JSON.stringify(['go', 'ollama']))
      expect(service.project!('').subscriptionRoutes).toEqual(['go', 'ollama'])
      expect(service.project!('').accounts?.find(a => a.route === CC_PROVIDER)).toMatchObject({ usable: false })
      expect(service.project!('').meters).not.toHaveProperty(CC_PROVIDER)
    }

    const start = (id: string, text = 'offline work', marked = false) => {
      const unwatch = service.observeDispatch!(id, route => admitted.push(route), { subscriptionOnly: marked })
      const abort = new AbortController()
      const msg = createUserMessage({
        source: { kind: id === 'owner' ? 'user' : 'agent-message' } as never,
        content: [{ type: 'text', text }],
      })
      const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(id), messages: [msg], signal: abort.signal } as GenerateOptions
      markAgentLoopRequest(request)
      let end: string | undefined
      const done = (async () => {
        for await (const chunk of host.ctx.llm.stream(request)) if (chunk.type === 'finish') end = chunk.reason.kind
        return end
      })().finally(unwatch)
      return { done, abort, finished: () => end !== undefined }
    }

    const send = async (id: string, text = 'offline work', marked = false) => {
      const job = start(id, text, marked)
      if (!await until(job.finished, 180_000)) job.abort.abort()
      return job.done
    }

    const close = async () => {
      holdRelease.resolve()
      try { await client.fiber.dispose(); await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
    }

    return {
      host, service, ask, keys, posts, admitted, workRoutesFile,
      applyWorkRoutes, start, send, holdEntered, holdRelease, close,
    }
  }

  it('(7a) work-routes=["go","ollama"] 下，opencode-go 与 ollama 耗尽时 T3 可走自定义 Go（属 go 路由），command-code 0 请求', async () => {
    const w = await openWorkRoutesRig({ mainGoSpent: true, customGoSpent: false, ollamaSpent: true })
    try {
      w.applyWorkRoutes()
      await w.host.create('t3-custom-go')
      await w.host.create('observer-custom-go')
      expect(await w.send('t3-custom-go')).toBe('stop')
      expect(await w.send('observer-custom-go', 'observer work', true)).toBe('stop')

      expect(w.posts).toEqual([
        { route: 'go', key: w.keys.go2, warm: false },
        { route: 'go', key: w.keys.go2, warm: false },
      ])
      expect(w.admitted).toEqual(['go', 'go'])
      expect(w.host.prepared.map(p => p.provider)).toEqual([CUSTOM_GO, CUSTOM_GO])
      expect(w.posts.filter(p => p.route === CC_PROVIDER)).toEqual([])
    } finally {
      await w.close()
    }
  })

  it('(7b) go（含 opencode-go 与 my-other-go）及 ollama 全耗尽时，T3（含旧 command-code 历史）被严格拦截、command-code 0 请求，个人仍可用', async () => {
    const w = await openWorkRoutesRig({ mainGoSpent: true, customGoSpent: true, ollamaSpent: true })
    try {
      await w.host.create('t3-existing')
      await w.host.create('observer-blocked')
      // 未限路由前：确认 command-code 真的可用（防空过）。
      expect(await w.send('t3-existing')).toBe('stop')
      expect(w.posts).toEqual([{ route: CC_PROVIDER, key: w.keys.cc, warm: false }])

      // 启用 work-routes=["go","ollama"] 后：T3 与 observer 均被拦住，command-code 新增 0 请求。
      w.applyWorkRoutes()
      const cut = w.posts.length
      expect(await w.send('t3-existing')).toBe('error')
      expect(await w.send('observer-blocked', 'blocked', true)).toBe('error')
      expect(w.posts.slice(cut)).toEqual([])
      expect(w.posts.slice(cut).filter(p => p.route === CC_PROVIDER)).toEqual([])

      // 个人会话不受 work-routes.json 限制，仍可正常走 command-code；撤掉文件后 T3 恢复。
      expect(await w.send('owner')).toBe('stop')
      expect(w.posts.slice(cut)).toEqual([{ route: CC_PROVIDER, key: w.keys.cc, warm: false }])
      unlinkSync(w.workRoutesFile)
      expect(await w.send('t3-existing')).toBe('stop')
      expect(w.posts.at(-1)).toEqual({ route: CC_PROVIDER, key: w.keys.cc, warm: false })
    } finally {
      await w.close()
    }
  })

  it('(7c) work-routes=["go","ollama"] 下，T3 在自定义 Go 上的后台保温满载时绝不越界到 command-code（第三线路 0 请求）', async () => {
    const w = await openWorkRoutesRig({
      mainGoSpent: true, customGoSpent: false, ollamaSpent: true,
      customGoLimit: 1, holdKey: 'HOLD_CUSTOM_GO_7C',
    })
    try {
      w.applyWorkRoutes()
      await w.host.create('t3-warm')
      await w.host.create('t3-busy')
      expect(await w.send('t3-warm', 'T3_CUSTOM_GO_WARM_PREFIX '.repeat(200))).toBe('stop')
      expect(w.posts).toEqual([{ route: 'go', key: w.keys.go2, warm: false }])
      expect((await w.ask({ kind: 'read' })).keepWarm).toMatchObject({ sessions: 1, warms: 0 })

      // 占满自定义 Go 唯一席位，同时 command-code 处于完全空闲可用状态。
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1_000)
      const busy = w.start('t3-busy', 'HOLD_CUSTOM_GO_7C')
      await w.holdEntered.promise
      expect(w.posts.at(-1)).toEqual({ route: 'go', key: w.keys.go2, warm: false })

      const cut = w.posts.length
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()
      expect(w.posts.slice(cut)).toEqual([])
      expect(w.posts.filter(p => p.route === CC_PROVIDER)).toEqual([])
      expect((await w.ask({ kind: 'read' })).keepWarm?.warms).toBe(0)

      // 释放自定义 Go 后，下个周期仍在自定义 Go 内保温，command-code 全程 0 请求。
      w.holdRelease.resolve()
      expect(await busy.done).toBe('stop')
      await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
      await settle()
      expect(w.posts.at(-1)).toEqual({ route: 'go', key: w.keys.go2, warm: true })
      expect(w.posts.filter(p => p.route === CC_PROVIDER)).toEqual([])
    } finally {
      await w.close()
    }
  })
})
