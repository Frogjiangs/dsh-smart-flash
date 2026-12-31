/** 真实的 Smart Flash 插件入口、DSH 会话循环、子智能体管理器和落盘恢复；只有上游网络、凭据、额度是假的。
 * 两个 Ollama 账号余额相同，新对话按「用得少的先」轮着分：第一个新对话落在甲，第二个落在乙。 */
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { OLLAMA_MODEL, chatReply, hostFixture, textReply } from './host-fixture.ts'
import { settle, within } from '../clock.ts'

export const [A, B, C] = ['ollama-cloud', 'ollama-cloud-2', 'ollama-cloud-3'] as const
const KEYS: Record<string, string> = { 'offline-a': A, 'offline-b': B, 'offline-c': C }
export const PARENT = 'parent', CHILD = 'child', ROW_B = 'ollama-2', USE_TOOL = '[请用工具]'
const TOOL = 'look'
const agentOptions = { provider: LIVE_PROVIDER, model: LIVE_MODEL }

const open: Array<() => Promise<void>> = []
export const closeAll = async () => { for (const close of open.splice(0).reverse()) await close() }

export async function rig() {
  const sockets = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => { throw Error('offline only') })
  // A busy machine must not make one account look 3x slower than the other: speed is not what is tested here.
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
  const left: Record<string, number> = { [A]: 12, [B]: 12, [C]: 12 }
  const account = (authorization: string | null) => KEYS[authorization?.replace('Bearer ', '') ?? ''] ?? 'unknown'
  const profile = (apiKeyEnv: string) => ({
    apiKeyEnv, api: 'openai-completions' as const, baseURL: 'https://ollama.com/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
  })
  const host = await hostFixture(({ body }, index) => {
    const now = body.messages.slice(body.messages.findLastIndex(m => m.role === 'user'))
    if (!JSON.stringify(now[0]).includes(USE_TOOL) || now.some(m => m.role === 'tool')) return textReply(body.model, `answer ${index}`)
    return chatReply(body.model, [
      { delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: { name: TOOL, arguments: '{}' } }] } },
      { delta: {}, finish: 'tool_calls' },
    ])
  }, {
    providers: { [A]: profile('A10_FIXTURE_OLLAMA'), [B]: profile('AFFINITY_B'), [C]: profile('AFFINITY_C') },
    credentials: { A10_FIXTURE_OLLAMA: 'offline-a', AFFINITY_B: 'offline-b', AFFINITY_C: 'offline-c' },
    ollamaBalance: auth => Response.json({ included: { balance_usd: left[account(auth)], allowance_usd: 14 } }),
  })
  open.push(async () => { try { await host.close() } finally { clock.mockRestore(); sockets.mockRestore() } })
  const { ctx } = host
  /** The account whose key each inference request really carried, in order. */
  const wire: string[] = []
  const upstream = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST') wire.push(account(req.headers.get('authorization')))
    return upstream(req)
  })

  // DSH's own subagent manager. The fixture's directory stand-in lacks `set`; session search is never used here.
  Object.assign(ctx.get('workingDirectory')!, { set: async () => {} })
  const near = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-subagent'))
  const { default: SessionQuery } = await import(/* @vite-ignore */ pathToFileURL(near.resolve('@deepseek-ai/dsh-session-query')).href)
  await ctx.plugin(class OfflineSessionQuery extends SessionQuery {} as never, {} as never)
  await ctx.plugin(SubagentRuntime as never, {} as never)

  const disposed: string[] = []
  ctx.on('session/disposed', session => { disposed.push(String(session.id)) })
  const load = () => ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  let plugin = await load()
  /** 重启 DSH 或升级插件之后的那一份：每次现取。 */
  const flash = { view: (id: string) => ctx.get('smartFlashSubscriptions')!.view(id) }
  /** 插件卸载再加载，状态目录不变。对话要先 release，再 resume，才是一次完整的重启。 */
  const reload = async () => {
    await plugin.dispose()
    plugin = await load()
    await rpc({ kind: 'refresh' })
  }
  /** Seats taken on all lines, seen from inside the running tool. */
  const seatsInTool: (number | undefined)[] = []
  ctx.tools.register(defineTool({
    name: TOOL, description: 'offline look', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute() { seatsInTool.push(flash.view(PARENT).capacity?.totalInFlight); return { ok: true } },
  } as never))

  const parent = await host.create(PARENT)
  const rpc = (command: LiveCommand) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: PARENT, command },
  }) as Promise<LiveView>
  const edit = async (change: (plan: EndpointPlan) => void) => {
    const plan = structuredClone((await rpc({ kind: 'read' })).endpointPlan)
    change(plan)
    await rpc({ kind: 'saveEndpoints', plan })
    return rpc({ kind: 'refresh' })
  }
  const ready = await edit(plan => {
    const first = plan.endpoints.find(e => e.route === 'ollama')!
    for (const e of plan.endpoints) if (e.route !== 'ollama') e.enabled = false
    plan.groups.push({ id: 'ollama-second', route: 'ollama', label: '乙', limit: 3 })
    plan.endpoints.push({ ...first, id: ROW_B, group: 'ollama-second', label: '乙', providerRef: B })
  })
  expect(ready.accounts?.map(a => a.meter?.includedUsd), '两个账号余额相同').toEqual([12, 12])

  /** Main requests a session sent, by account. */
  const sent = (id: string) => host.prepared.filter(o => String(o.sessionId) === id && o.purpose === undefined).map(o => o.provider)
  /** One turn, start to end. */
  const say = async (agent: Agent, text: string) => {
    let end: string | undefined
    const off = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end') end = event.data.reason.kind
    })
    try {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
    } finally { off() }
    expect(end).toBe('completed')
  }
  /** The three registry calls DSH's subagent manager makes for a local child: create, dispose, resume. */
  const start = (id: string, meta: object = { origin: 'subagent', parentSession: SessionId(PARENT) }) =>
    ctx.agents.create({ sessionId: SessionId(id), agentOptions, meta: { cwd: host.home, ...meta } })
  /** 从 `from` 已写完的轮次分出一个对话，和 DSH 的子智能体管理器、侧对话、普通分叉、回退一样：整段事件抄过去。 */
  const fork = async (id: string, from: Agent, meta: object) => {
    const events = await from.session.readEvents()
    const last = events.findLast(e => e.type === 'turn/end')!.seq, cut = SessionLogOffset(last + 1)
    // DSH 0.4 起，带着前文的对话由原对话的数据分出来，不再从 create 传整段事件。
    const agents = ctx.agents as unknown as { createFromData?(data: unknown, options: object): ReturnType<typeof ctx.agents.create> }
    if (agents.createFromData) {
      const source = (from.session as unknown as { readonlyView(): { fork(id: SessionId, o: object): Promise<unknown> } }).readonlyView()
      return agents.createFromData(await source.fork(SessionId(id), { at: last, meta: { cwd: host.home, ...meta } }), { agentOptions })
    }
    return ctx.agents.create({
      sessionId: SessionId(id), agentOptions, meta: { cwd: host.home, ...meta, isSeeded: true },
      seed: events.slice(0, cut), inheritedEventCount: cut, parentSource: { sessionId: from.session.id, endSeq: cut },
    })
  }
  /** DSH 自己的管理器派出一批带着父对话前文的子任务（它的 fork 派法），同时跑，各自做完就被放掉。 */
  ctx.subagents.registerProvider({
    name: 'offline-fork', inheritsParentContext: true, continuable: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
  } as never)
  const forkTasks = async (ids: readonly string[], from: Agent) => {
    const runs = []
    for (const id of ids) runs.push(await ctx.subagents.startActivation({
      provider: 'offline-fork', label: id, childId: SessionId(id), parent: from, signal: new AbortController().signal, delivery: 'caller',
      prompt: [{ type: 'text', text: '各做各的' }],
    }))
    for (const run of runs) expect((await run.result).stopReason).toBe('completed')
    await within(8_000, () => ids.every(id => disposed.includes(id)))
    for (const id of ids) expect(disposed).toContain(id)
  }
  /** DSH 说“放掉了”以后，才在后台写完剩下的、松开文件：它自己读会等，重新打开不等。电脑一忙就报“还被占着”，所以重开前先等它。 */
  const letGo = async (id: string) => {
    await (await ctx.sessionPersistence.open(SessionId(id), 'read')).close()
    // DSH 0.4 can finish a read while the old writer is still closing its file descriptor.
    await settle()
  }
  /** 主对话给做完的子任务再派一句话。 */
  const sendOn = async (id: string, from: Agent) => {
    await letGo(id)
    const ended = new Promise<string>(resolve => { ctx.on('subagent/end', info => { if (String(info.id) === id) resolve(info.stopReason) }) })
    await ctx.subagents.sendMessage(from, SessionId(id), [{ type: 'text', text: '再做一件' }], { signal: new AbortController().signal })
    expect(await ended).toBe('completed')
    await from.whenIdle()
  }
  const release = async (child: { agent: Agent; dispose(): Promise<void> }) => {
    const id = child.agent.session.id
    await child.dispose()
    expect(disposed).toContain(String(id))
    expect(ctx.sessions.get(id)).toBeUndefined()
  }
  const resume = async (id: string) => {
    await letGo(id)
    const key = SessionId(id), before = disposed.length
    // 0.4 的内核写锁和读句柄彼此独立。只在本台架已释放、尚未重新登记的对话上等锁。
    // 打开写句柄发生在会话发布之前，发送、恢复后的断言和任何其他错误都只执行一次。
    for (let ms = 1; ; ms *= 2) {
      let child
      try {
        child = await ctx.agents.resume({ resumeSessionId: key, agentOptions })
      } catch (error) {
        if (!(error instanceof SessionAlreadyOwnedError) || error.sessionId !== key || ms > 64
          || !disposed.includes(id) || disposed.length !== before || ctx.sessions.get(key)) throw error
        await delay(ms)
        continue
      }
      if (id === CHILD) expect(child.agent.session.header).toMatchObject({ id, origin: 'subagent', parentSession: PARENT })
      return child
    }
  }
  /** What a failure prints: every request, how often each account was chosen, and the account in the child's stored answers. */
  const trace = (id = CHILD) => JSON.stringify({
    requests: host.prepared.map(o => `${String(o.sessionId)}→${o.provider}`),
    chosen: flash.view(PARENT).sharePolicy?.counts,
    stored: ctx.sessions.get(SessionId(id))?.deriveMessages().flatMap(m => m.role === 'assistant'
      ? [(m.source.replayState as { response?: { provider?: string } } | undefined)?.response?.provider] : []),
  })
  /** Every request went out once, with the key of the account the router chose, and no seat is left taken. */
  const settled = () => {
    expect(wire).toEqual(host.prepared.map(o => o.provider))
    expect(sockets).not.toHaveBeenCalled()
    expect(flash.view(PARENT).capacity?.totalInFlight).toBe(0)
  }
  return { ctx, flash, host, left, parent, disposed, seatsInTool, edit, reload, sent, say, start, fork, forkTasks, sendOn, letGo, release, resume, trace, settled }
}
