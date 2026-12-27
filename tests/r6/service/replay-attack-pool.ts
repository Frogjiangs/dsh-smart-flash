/** 审阅用双号 Go 池：同 shared-go-security.spec.ts 的装配，另外能模拟“整个 DSH 重启”（新进程、新设置服务、同一份状态目录）。 */
import { cpSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  BlockAssembler, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  type GenerateOptions, type RequestMessage, type StreamChunk, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_CHAT_URL } from '../../../subscription/profiles/builtin.ts'
import { settle } from '../clock.ts'
import { held, sse } from '../history/fixture.ts'
import { GO_MODEL, hostFixture } from './host-fixture.ts'

export const CUSTOM_GO = 'my-other-go', THIRD_GO = 'my-third-go', THOUGHT = '先核对目录与权限，再决定只读哪个文件。'
const T0 = Date.UTC(2026, 11, 24, 18, 0, 0)
const TOOLS = [{ name: 'list_files', description: '列出目录', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
type Body = Record<string, unknown> & { model: string; max_tokens?: number; max_completion_tokens?: number; messages: Record<string, unknown>[] }
export type Wire = { key: string; body: Body }
const goModelDef = () => ({
  id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'] as ('text' | 'image')[],
  reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: 'max_tokens' as const, requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' as const },
})
export const customGo = (apiKeyEnv: string): PiAiProviderProfile => ({ api: 'openai-completions', baseURL: GO_CHAT_URL, apiKeyEnv, models: [goModelDef()] })
const cached = (model: string, frames: { delta: object; finish?: string }[]) => sse(model, frames, { prompt: 20_000, completion: 30, cached: 19_000 })
function upstream(body: Body): Response {
  const last = body.messages.at(-1)!, model = body.model
  if (JSON.stringify(last).includes('HOLD_SEAT')) return held(model, [{ delta: { role: 'assistant', content: '……' } }])
  if (last.role === 'tool') return cached(model, [{ delta: { role: 'assistant', content: '有两个文件。' } }, { delta: {}, finish: 'stop' }])
  return cached(model, [
    { delta: { role: 'assistant', reasoning_content: THOUGHT } },
    { delta: { tool_calls: [{ index: 0, id: `call_${body.messages.length}`, type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] } },
    { delta: {}, finish: 'tool_calls' },
  ])
}
export const KEYS = { A: 'offline-go-primary', A2: 'offline-go-primary-rotated', B: 'offline-custom-go-b', B2: 'offline-custom-go-b-rotated', C: 'offline-custom-go-c' }
export const ask = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

export async function openPool(opts: {
  /** 上一次运行留下的状态目录：给了就是整个 DSH 重启后的新进程。 */ state?: string
  /** 重启时的设置与密钥。 */ providers?: Record<string, PiAiProviderProfile>; credentials?: Record<string, string>
  /** 设置服务在本插件装上之前已经被别人读过一次。 */ described?: boolean
  third?: boolean; fixture?: 'real' | 'mutable'
} = {}) {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  const host = await hostFixture(({ body }) => upstream(body as Body), {
    ...opts.fixture === 'mutable' ? { mutable: true } : { realSettings: true },
    providers: { [CUSTOM_GO]: customGo('CUSTOM_GO_B'), ...opts.third ? { [THIRD_GO]: customGo('CUSTOM_GO_C') } : {}, ...opts.providers },
    credentials: { A10_FIXTURE_GO: KEYS.A, CUSTOM_GO_B: KEYS.B, CUSTOM_GO_B_NEXT: KEYS.B2, CUSTOM_GO_C: KEYS.C, ...opts.credentials },
  })
  const wire: Wire[] = [], inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') wire.push({ key: req.headers.get('authorization')?.replace('Bearer ', '') ?? '', body: await req.clone().json() as Body })
    return inner(req)
  })
  const { ctx } = host
  if (opts.state) cpSync(opts.state, join(host.home, 'state'), { recursive: true })
  if (opts.described) ctx.settings.describe()
  let fiber = await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  await settle()
  await host.create('talk')
  const rpc = (command: LiveCommand = { kind: 'read' }, sessionId = 'talk') => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
  }) as Promise<LiveView>
  const edit = async (change: (plan: EndpointPlan) => void) => {
    const plan = structuredClone((await rpc()).endpointPlan)
    change(plan)
    await rpc({ kind: 'saveEndpoints', plan })
  }
  const addGo = (id: string, group: string, ref: string, limit = 2) => edit(plan => {
    plan.groups.push({ id: group, route: 'go', label: group, limit })
    plan.endpoints.push({ id, route: 'go', group, label: group, limit, enabled: true, providerRef: ref })
  })
  if (!opts.state) {
    await edit(plan => { for (const e of plan.endpoints) if (e.route !== 'go') e.enabled = false })
    await addGo('go-2', 'go-custom', CUSTOM_GO)
    await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await rpc({ kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 2 })
    await rpc({ kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom'] } })
  }
  const stream = (session: string, messages: readonly RequestMessage[]) => ctx.llm.stream({
    provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(session), messages, tools: TOOLS, reasoningEffort: 'high',
  } as unknown as GenerateOptions)
  async function step(session: string, messages: readonly RequestMessage[]) {
    const parts = new BlockAssembler()
    let end: StreamChunk | undefined
    for await (const chunk of stream(session, messages)) { parts.push(chunk); end = chunk }
    if (end?.type !== 'finish' || (end.reason.kind !== 'stop' && end.reason.kind !== 'tool-calls')) throw Error(`步骤未正常完成：${JSON.stringify(end)}`)
    return createAssistantMessage({ content: parts.blocks(), source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: end.replayState } as never })
  }
  async function turn(before: readonly RequestMessage[] = [createSystemMessage('system '.repeat(600))]) {
    const asked = [...before, ask('目录里有什么？')], called = [...asked, await step('talk', asked)]
    const done = [...called, createToolResultMessage({ callId: `call_${asked.length}` as ToolCallId, content: [{ type: 'text', text: 'a.txt b.txt' }], isError: false })]
    return [...done, await step('talk', done)]
  }
  let holds = 0
  async function hold() {
    const session = `hold-${++holds}`
    await host.create(session)
    const read = stream(session, [ask('HOLD_SEAT')])[Symbol.asyncIterator]()
    for (let next = await read.next(); next.done !== true && next.value.type !== 'text-delta'; next = await read.next());
    return async () => { await read.return?.() }
  }
  const thoughts = (w = wire.at(-1)!) => w.body.messages.filter(m => m.role === 'assistant').map(m => m.reasoning_content).filter(t => t === THOUGHT).length
  /** 不占座，在原号上接着问：上游收到的旧思考条数和所用密钥。 */
  const same = async (history: readonly RequestMessage[]) => { await step('talk', [...history, ask('接着说')]); return { key: wire.at(-1)!.key, thoughts: thoughts() } }
  /** 占满主号，让它去二号接着问。 */
  const cross = async (history: readonly RequestMessage[], seats = 1) => {
    const free: (() => Promise<void>)[] = []
    for (let i = 0; i < seats; i++) free.push(await hold())
    try { return await same(history) } finally { for (const f of free) await f() }
  }
  const save = (path: string[], value: unknown) => ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'set', path: ['providers', ...path], value }] as never).then(settle)
  const restartPlugin = async () => { await fiber.dispose(); fiber = await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } }); await settle() }
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 20; i++) await settle() }
  const warms = () => wire.filter(w => (w.body.max_tokens ?? w.body.max_completion_tokens) === 1)
  /** 停掉本插件（写完状态文件），把状态目录留到 `to`，再关掉整个宿主。 */
  const quit = async (to?: string) => {
    if (to) { await fiber.dispose(); const from = join(host.home, 'state'); if (existsSync(from)) cpSync(from, to, { recursive: true }) }
    try { await host.close() } finally { vi.useRealTimers(); vi.restoreAllMocks() }
  }
  return { host, ctx, wire, rpc, edit, addGo, step, turn, hold, same, cross, save, restartPlugin, pass, warms, thoughts, quit }
}
