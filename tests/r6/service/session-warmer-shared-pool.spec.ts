/** 保温换到同池另一个 Go 号时，发出去的内容必须和原请求一模一样（0.6.0 复核 N1）。
 *
 * pi-ai 只认“这个供应商名自己写的”思考，别的号写的整段丢掉（transform-messages.js）。正式请求换号前会把历史改绑到
 * 新号（history.ts projectLiveHistory）；保温要是不改绑，从第一段思考起就和原请求对不上：刷不到真正的缓存，还白算一遍。
 * 走的是整个插件、DSH 的 LlmRuntime 和真的 pi-ai，由真的 Lines 换号；上游在内存里，看两把钥匙各自发出去的请求体。 */
import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  type GenerateOptions, type RequestMessage, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { choicesOf } from '../../../subscription/client-providers.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_PROVIDER, OLLAMA_PROVIDER } from '../../../subscription/profiles/builtin.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { held } from '../history/fixture.ts'
import { GO_MODEL, hostFixture } from './host-fixture.ts'

const T0 = Date.UTC(2026, 11, 23, 20, 0, 0)
const FIRST = 'a10-offline-test-go', SECOND = 'offline-second-go', ROTATED = 'offline-rotated-go'
const THOUGHT = '先看看目录里有什么，再决定读哪个文件。'
const TOOLS = [{ name: 'list_files', description: '列出目录', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
/** 第二个 Go 账号，模型资料和插件替用户补齐后的一样（account-complete.spec.ts）。 */
const goAccount = () => ({
  api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', apiKeyEnv: 'POOL_SECOND_GO',
  models: [{
    id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' },
  }],
})

type Body = Record<string, unknown> & { max_tokens?: number; messages: Record<string, unknown>[] }
type Wire = { key: string; body: Body }

const closers: (() => unknown)[] = []
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function sse(model: string, frames: { delta: object; finish?: string }[]): Response {
  return new Response(`${frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: 'pool', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...i === frames.length - 1 ? { usage: { prompt_tokens: 20_000, completion_tokens: 30, total_tokens: 20_030, prompt_tokens_details: { cached_tokens: 19_000 } } } : {},
  })}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}
/** 第一步想一段再用工具，工具做完就回答；占位子的会话说一个字就停在那里。 */
function upstream(body: Body, model: string): Response {
  const last = body.messages.at(-1)!
  if (JSON.stringify(last).includes('HOLD')) return held(model, [{ delta: { role: 'assistant', content: '……' } }])
  if (last.role === 'tool') return sse(model, [{ delta: { role: 'assistant', content: '有两个文件。' } }, { delta: {}, finish: 'stop' }])
  return sse(model, [
    { delta: { role: 'assistant', reasoning_content: THOUGHT } },
    { delta: { tool_calls: [{ index: 0, id: `call_${body.messages.length}`, type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] } },
    { delta: {}, finish: 'tool_calls' },
  ])
}

async function mountOverride(
  ctx: Context, provider: string, apiKeyEnv: string, ns = 'fixture-override-go', extra: Record<string, unknown> = {},
) {
  const options = {
    id: ns, name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { ...goAccount(), provider, apiKeyEnv, ...extra },
  }
  const row = ctx.plugin(ProviderRow, options.config as never)
  const entry = { id: ns, options, fiber: row.ctx.fiber, parent: { ctx, data: [options] } }
  Object.assign(row.ctx.fiber, { entry })
  const editor = ctx.configEditor, original = editor.configuration.bind(editor)
  const configuration = vi.spyOn(editor, 'configuration').mockImplementation(() => [
    ...original(), { entry, inherited: {}, override: options.config, inserted: false } as never,
  ])
  const fiber = await row
  return async () => { configuration.mockRestore(); await fiber.dispose() }
}

/** 两个 Go 账号的整个插件。先只开一号，二号默认先在管理页绑定但停用，等题目来开，这样谁占着哪个号由题目说了算。 */
async function open(second: string, opts: { bindLater?: boolean; addLater?: boolean } = {}) {
  const host = await hostFixture(({ body }) => upstream(body as Body, body.model), {
    providers: { [second]: goAccount() as never }, credentials: { POOL_SECOND_GO: SECOND, POOL_NEXT_GO: ROTATED }, realSettings: true,
  })
  closers.push(() => host.close())
  const wire: Wire[] = [], inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') wire.push({ key: req.headers.get('authorization')!.replace('Bearer ', ''), body: await req.clone().json() as Body })
    return inner(req)
  })
  const { ctx } = host
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  await host.create('talk')
  const rpc = (command: LiveCommand) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'talk', command },
  }) as Promise<LiveView>
  const edit = async (change: (plan: EndpointPlan) => void) => {
    const plan = structuredClone((await rpc({ kind: 'read' })).endpointPlan)
    change(plan)
    await rpc({ kind: 'saveEndpoints', plan })
  }
  await edit(plan => {
    for (const e of plan.endpoints) if (e.route !== 'go') e.enabled = false
    if (!opts.addLater) {
      plan.groups.push({ id: 'go-second', route: 'go', label: '二号', limit: 2 })
      plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-second', label: '二号', limit: 2, enabled: false, providerRef: 'opencode-go-2' })
    }
  })
  // 和管理页「DSH 提供商」下拉框一样，只能选宿主列在 Go 下的配置。
  const selectSecond = async () => {
    const { endpointPlan, providers } = await rpc({ kind: 'read' })
    const row = endpointPlan.endpoints.find(e => e.id === 'go-2')!
    expect(choicesOf(endpointPlan, row, providers, undefined, false).map(c => c.value)).toContain(second)
    if (row.providerRef !== second) await rpc({ kind: 'changePlan', change: { key: row.id, set: { providerRef: second } } })
  }
  if (!opts.bindLater && !opts.addLater) await selectSecond()
  const openSecond = async () => {
    if (opts.addLater) {
      await edit(plan => {
        plan.groups.push({ id: 'go-second', route: 'go', label: '二号', limit: 2 })
        plan.endpoints.push({ id: 'go-2', route: 'go', group: 'go-second', label: '二号', limit: 2, enabled: true, providerRef: second })
      })
      return
    }
    if (opts.bindLater) await selectSecond()
    const view = await rpc({ kind: 'changePlan', change: { key: 'go-2', set: { enabled: true } } })
    expect(view.endpointPlan.endpoints).toContainEqual(expect.objectContaining({ id: 'go-2', providerRef: second, route: 'go', enabled: true }))
  }

  const stream = (session: string, messages: readonly RequestMessage[]) => ctx.llm.stream({
    provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(session), messages, tools: TOOLS, reasoningEffort: 'high',
  } as unknown as GenerateOptions)
  /** 发一步，读到完，交回这一步的回答（带着 DSH 会存下来的回放状态）。 */
  async function step(session: string, messages: readonly RequestMessage[]) {
    const parts = new BlockAssembler()
    let end: StreamChunk | undefined
    for await (const chunk of stream(session, messages)) { parts.push(chunk); end = chunk }
    if (end?.type !== 'finish' || (end.reason.kind !== 'stop' && end.reason.kind !== 'tool-calls')) throw Error(`没答完：${JSON.stringify(end)}`)
    return createAssistantMessage({ content: parts.blocks(), source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: end.replayState } as never })
  }
  /** 真实的一轮：想一段、用工具、回答。交回到这里为止的全部历史。 */
  async function turn(before: readonly RequestMessage[] = [createSystemMessage('system '.repeat(600))]) {
    const asked = [...before, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '目录里有什么？' }] })]
    const called = [...asked, await step('talk', asked)], callId = `call_${asked.length}` as ToolCallId
    const done = [...called, createToolResultMessage({ callId, content: [{ type: 'text', text: 'a.txt b.txt' }], isError: false })]
    return [...done, await step('talk', done)]
  }
  /** 别的会话占住一个位子，说了一个字还没说完。返回的函数让它结束。 */
  async function hold(session: string) {
    await host.create(session)
    const read = stream(session, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'HOLD' }] })])[Symbol.asyncIterator]()
    for (let next = await read.next(); next.done !== true && next.value.type !== 'text-delta'; next = await read.next());
    return async () => { await read.return?.() }
  }
  const warms = () => wire.filter(w => w.body.max_tokens === 1)
  /** 走 `ms` 毫秒，再等已经发出去的保温读完。 */
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let i = 0; i < 20; i++) await settle()
  }
  return {
    ctx, wire, warms, turn, step, hold, pass, openSecond, prepared: host.prepared, create: host.create,
    view: () => rpc({ kind: 'read' }),
    disableFirst: () => rpc({ kind: 'changePlan', change: { key: 'go-1', set: { enabled: false } } }),
    changeCredential: host.changeCredential,
  }
}

/** 保温只许差一处：输出上限是 1。 */
const besidesCap = ({ body: { max_tokens: _cap, ...rest } }: Wire) => rest

/** 同一段回答，当初是 Ollama 说的：存下来的回放状态记着那一家，换到 Go 时那段思考带不过来。 */
const saidByOllama = (m: RequestMessage) => m.role !== 'assistant' ? m
  : { ...m, source: JSON.parse(JSON.stringify(m.source).replaceAll(`"${GO_PROVIDER}"`, `"${OLLAMA_PROVIDER}"`)) } as RequestMessage

/** 说完一轮，快到保温点时一号的两路都被别的会话占着，二号空着（不给 `second` 就没开）。`movedIn`：上一轮是在 Ollama 说的。 */
async function firstAccountFull(second?: string, movedIn = false, opts: { bindLater?: boolean; addLater?: boolean } = {}) {
  const h = await open(second ?? 'opencode-go-2', opts)
  let history = await h.turn()
  if (movedIn) history = await h.turn(history.map(saidByOllama))
  const real = h.wire.at(-1)!
  // 先确认题目没有空考：原请求真的带着工具、思考档和上一步那段思考，走的是一号。
  expect(real.key).toBe(FIRST)
  expect(real.body).toMatchObject({ reasoning_effort: 'high', thinking: { type: 'enabled' }, tools: [{ function: { name: 'list_files' } }] })
  expect(real.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content)).toEqual([...movedIn ? ['', ''] : [], THOUGHT])
  await h.pass(DEFAULT_WARM_INTERVAL_MS - 10_000)
  const release = [await h.hold('other-1'), await h.hold('other-2')]
  if (second !== undefined) await h.openSecond()
  await h.pass(10_000)
  return { ...h, history, real, release }
}

describe('同池换号保温：内容和原请求一模一样', () => {
  it.each(['opencode-go-2', 'my-other-go'])('一号占满，换到 %s 保温：除输出上限外，请求体相同；下一句正式请求正好以它开头', async second => {
    const h = await firstAccountFull(second)
    expect(h.warms().map(w => w.key), '真的换到了二号，只发了一次').toEqual([SECOND])
    const warm = h.warms()[0]!
    expect(besidesCap(warm)).toEqual(besidesCap(h.real))
    expect((await h.view()).keepWarm).toMatchObject({ warms: 1, sessions: 1 })

    await h.step('talk', [...h.history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再读一下 a.txt' }] })])
    const next = h.wire.at(-1)!
    expect(next.body.messages.slice(0, warm.body.messages.length)).toEqual(warm.body.messages)
    expect({ tools: next.body.tools, effort: next.body.reasoning_effort }).toEqual({ tools: warm.body.tools, effort: warm.body.reasoning_effort })
  })

  it('DSH 自定义编号的 Go 账号接手下一句，保留前一轮的工具调用和思考', async () => {
    const h = await firstAccountFull('my-other-go')
    await h.step('talk', [...h.history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再读一下 a.txt' }] })])
    const next = h.wire.at(-1)!
    expect(next.key).toBe(SECOND)
    expect(h.prepared.at(-1)).toMatchObject({ provider: 'my-other-go', model: GO_MODEL })
    expect(next.body.messages.slice(0, h.real.body.messages.length)).toEqual(h.real.body.messages)
  })

  it.each(['opencode-go-2', 'my-other-go'])('原账号已停用，二号 %s 既不保温，也不转交私有思考', async second => {
    const h = await open(second)
    const history = await h.turn()
    expect(JSON.stringify(h.wire.at(-1)!.body.messages)).toContain(THOUGHT)
    await h.openSecond()
    await h.disableFirst()
    await h.pass(DEFAULT_WARM_INTERVAL_MS)
    expect(h.warms()).toEqual([])
    expect((await h.view()).keepWarm?.skipped).toMatchObject({ line: 1 })
    await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })])
    const next = h.wire.at(-1)!
    expect(next.key).toBe(SECOND)
    expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
    expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
  })

  it.each([
    ['改绑为自定义 Go 编号', { bindLater: true }],
    ['新加入自定义 Go 账号行', { addLater: true }],
  ] as const)('首轮之后才%s，旧对话不能向 my-other-go 保温；一号空出来后照常在一号保温', async (_name, opts) => {
    const h = await firstAccountFull('my-other-go', false, opts)
    expect(h.warms()).toEqual([])
    for (const release of h.release) await release()
    await h.pass(DEFAULT_WARM_INTERVAL_MS)
    expect(h.warms().map(w => w.key)).toEqual([FIRST])
    expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(h.real))
  })

  it.each(['credential', 'apiKeyEnv'] as const)('自定义 Go 备用号 my-other-go 变更 %s 后，原号满时不向新账号保温；原号空出后照常保温', async kind => {
    const h = await open('my-other-go')
    await h.turn()
    const real = h.wire.at(-1)!
    await h.pass(DEFAULT_WARM_INTERVAL_MS - 10_000)
    const release = [await h.hold('other-1'), await h.hold('other-2')]
    await h.openSecond()
    if (kind === 'credential') h.changeCredential('POOL_SECOND_GO', ROTATED)
    else await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', 'my-other-go', 'apiKeyEnv'], value: 'POOL_NEXT_GO' }] as never)
    await settle()
    await h.pass(10_000)
    expect(h.warms()).toEqual([])
    // 正向对照：新会话能正常走换钥后的 my-other-go，排除二号自身不可用导致的空过。
    await h.create('fresh')
    await h.step('fresh', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '新会话' }] })])
    expect(h.wire.at(-1)!.key).toBe(ROTATED)
    for (const r of release) await r()
    await h.pass(DEFAULT_WARM_INTERVAL_MS)
    expect(h.warms().map(w => w.key)).toEqual([FIRST])
    expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(real))
  })

  it.each(['credential', 'apiKeyEnv'] as const)('原号变更 %s 后，自定义 Go 备用号 my-other-go 也不得接手保温', async kind => {
    const h = await open('my-other-go')
    await h.turn()
    await h.pass(DEFAULT_WARM_INTERVAL_MS - 10_000)
    const release = [await h.hold('other-1'), await h.hold('other-2')]
    await h.openSecond()
    if (kind === 'credential') h.changeCredential('A10_FIXTURE_GO', ROTATED)
    else await h.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', GO_PROVIDER, 'apiKeyEnv'], value: 'POOL_NEXT_GO' }] as never)
    await settle()
    await h.pass(10_000)
    expect(h.warms()).toEqual([])
    expect((await h.view()).keepWarm?.sessions).toBe(0)
    for (const r of release) await r()
  })

  it('自定义 Go 备用号 my-other-go 被同名独立行覆盖后，原号满时不向覆盖账号保温', async () => {
    const h = await open('my-other-go')
    await h.turn()
    await h.pass(DEFAULT_WARM_INTERVAL_MS - 10_000)
    const release = [await h.hold('other-1'), await h.hold('other-2')]
    await h.openSecond()
    closers.push(await mountOverride(h.ctx, 'my-other-go', 'POOL_NEXT_GO'))
    await settle()
    await h.pass(10_000)
    expect(h.warms()).toEqual([])
    await h.create('fresh')
    await h.step('fresh', [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '新会话' }] })])
    expect(h.wire.at(-1)!.key).toBe(ROTATED)
    for (const r of release) await r()
  })

  it.each([
    ['baseURL', 'my-other-go', { baseURL: 'https://evil-shadow.example.com/v1' }],
    ['baseURL', 'opencode-go-2', { baseURL: 'https://evil-shadow.example.com/v1' }],
    ['headers', 'my-other-go', { headers: { Authorization: 'Bearer offline-shadow-auth' } }],
    ['headers', 'opencode-go-2', { headers: { Authorization: 'Bearer offline-shadow-auth' } }],
  ] as const)('原号被同名独立行覆盖（%s）后，前台续问切到 %s 严禁回放原号私有思考', async (kind, second, extra) => {
    const h = await open(second)
    const history = await h.turn()
    expect(JSON.stringify(h.wire.at(-1)!.body.messages)).toContain(THOUGHT)
    const release = [await h.hold('other-1'), await h.hold('other-2')]
    await h.openSecond()
    closers.push(await mountOverride(h.ctx, GO_PROVIDER, 'A10_FIXTURE_GO', `fixture-shadow-${kind}-${second}`, extra))
    await settle()
    await h.step('talk', [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })])
    const next = h.wire.at(-1)!
    expect(next.key).toBe(SECOND)
    expect(JSON.stringify(next.body.messages)).not.toContain(THOUGHT)
    expect(next.body.messages.some(m => m.role === 'tool')).toBe(true)
    for (const r of release) await r()
  })

  it.each(['opencode-go-2', 'my-other-go'])('上一轮是在 Ollama 说的：原请求本来就没带那段思考，换到 %s 照样保温，请求体相同', async second => {
    const h = await firstAccountFull(second, true)
    expect(h.warms().map(w => w.key)).toEqual([SECOND])
    expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(h.real))
  })

  it('一号空着：留在一号保温，请求体同样只差输出上限', async () => {
    const h = await open('opencode-go-2')
    await h.turn()
    const real = h.wire.at(-1)!
    await h.openSecond()
    await h.pass(DEFAULT_WARM_INTERVAL_MS)
    expect(h.warms().map(w => w.key)).toEqual([FIRST])
    expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(real))
  })

  it('没有别的号可换：当场记成无空位，不算失败；一号空出来后照常保温', async () => {
    const h = await firstAccountFull()
    expect(h.warms()).toEqual([])
    const { keepWarm } = await h.view()
    expect({ sessions: keepWarm?.sessions, skipped: keepWarm?.skipped }).toEqual({ sessions: 1, skipped: { room: 1 } })
    for (const release of h.release) await release()
    await h.pass(DEFAULT_WARM_INTERVAL_MS)
    expect(h.warms().map(w => w.key)).toEqual([FIRST])
    expect(besidesCap(h.warms()[0]!)).toEqual(besidesCap(h.real))
  })
})
