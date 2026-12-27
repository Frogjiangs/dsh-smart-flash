/**
 * 主会话手选线路后，子任务、孙任务实际走哪条线，面板改选前报的人数是否就是会一起换的那些（记录现状，不代表都是想要的）。
 * 真实的插件入口、DSH 会话循环、子智能体管理器和落盘恢复；只有上游网络、凭据、额度是假的。
 * 默认只开一条订阅（Go，1 路）和官方余额，走官方就是付费；给了 seats 就开两条订阅、关官方。
 */
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { chatReply, hostFixture, textReply } from './host-fixture.ts'

const MAIN = 'main', CHILD = 'child', GRAND = 'grand', BUSY = 'busy-child', OTHER = 'other-main', WORK = 't3-work'
const OFFICIAL = 'deepseek-api', GO = 'opencode-go', PAID = 'deepseek', DS = 'https://api.deepseek.com'
const TOOL = 'look', USE_TOOL = '[请用工具]', REFUSED = '请从主会话修改线路'
const agentOptions = { provider: LIVE_PROVIDER, model: LIVE_MODEL }

const open: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of open.splice(0).reverse()) await close() })

async function until(check: () => unknown, what: string, ms = 6_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw Error('没等到：' + what)
}

type Body = { model: string; messages: Array<Record<string, unknown>> }

async function rig(seats?: { go: number; ollama: number }) {
  const sockets = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => { throw Error('offline only') })
  /** An upstream answer that waits: the request whose newest user message holds `mark` keeps its seat until released. */
  const holds: { mark: string; entered: boolean; gate: Promise<void>; release: () => void }[] = []
  const hold = (mark: string) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const h = { mark, entered: false, gate: promise, release: resolve }
    holds.push(h)
    return h
  }
  const answer = async ({ model, messages }: Body) => {
    const now = messages.slice(messages.findLastIndex(m => m.role === 'user'))
    const asked = JSON.stringify(now[0] ?? '')
    for (const h of holds) if (asked.includes(h.mark)) { h.entered = true; await h.gate }
    if (!asked.includes(USE_TOOL) || now.some(m => m.role === 'tool')) return textReply(model, 'answer')
    return chatReply(model, [
      { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_look', type: 'function', function: { name: TOOL, arguments: '{}' } }] } },
      { delta: {}, finish: 'tool_calls' },
    ])
  }
  const host = await hostFixture(({ body }) => answer(body), {
    providers: { [PAID]: {
      apiKeyEnv: 'FOLLOW_OFFICIAL', api: 'openai-completions', baseURL: DS + '/v1',
      models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
    } },
    credentials: { FOLLOW_OFFICIAL: 'offline-official' },
  })
  open.push(async () => {
    for (const h of holds) h.release()
    try { await host.close() } finally { sockets.mockRestore() }
  })
  const { ctx } = host
  /** Requests that really reached the (fake) paid upstream. */
  const paid: string[] = []
  const subscriptions = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === DS + '/user/balance') {
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    }
    if (req.method === 'POST' && req.url === DS + '/v1/chat/completions') {
      const body = await req.json() as Body
      paid.push(body.model)
      return answer(body)
    }
    return subscriptions(req)
  })

  // DSH's own subagent manager. The fixture's directory stand-in lacks `set`; session search is never used here.
  Object.assign(ctx.get('workingDirectory')!, { set: async () => {} })
  const near = createRequire(createRequire(join(process.cwd(), 'package.json')).resolve('@deepseek-ai/dsh-subagent'))
  const { default: SessionQuery } = await import(/* @vite-ignore */ pathToFileURL(near.resolve('@deepseek-ai/dsh-session-query')).href)
  await ctx.plugin(class OfflineSessionQuery extends SessionQuery {} as never, {} as never)
  await ctx.plugin(SubagentRuntime as never, {} as never)
  ctx.subagents.registerProvider({
    name: 'offline-local', inheritsParentContext: false, continuable: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
  } as never)

  const disposed: string[] = []
  ctx.on('session/disposed', session => { disposed.push(String(session.id)) })
  await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const flash = ctx.get('smartFlashSubscriptions')!
  const tool = { entered: false, ...Promise.withResolvers<void>() }
  open.push(async () => { tool.resolve() })
  ctx.tools.register(defineTool({
    name: TOOL, description: 'offline look', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute() { tool.entered = true; await tool.promise; return { ok: true } },
  } as never))

  const main = await host.create(MAIN)
  /** What a panel open on session `id` sends. */
  const rpc = (id: string, command: LiveCommand) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: id, command },
  }) as Promise<LiveView>
  const plan = structuredClone((await rpc(MAIN, { kind: 'read' })).endpointPlan)
  for (const e of plan.endpoints) if (e.route === 'ollama') e.enabled = seats !== undefined
  await rpc(MAIN, { kind: 'saveEndpoints', plan })
  for (const [route, limit] of Object.entries(seats ?? { go: 1 }))
    await rpc(MAIN, { kind: 'setLimitMode', groupId: plan.endpoints.find(e => e.route === route)!.group, mode: 'fixed', limit })
  await rpc(MAIN, { kind: 'setOfficial', on: !seats })
  await rpc(MAIN, { kind: 'refresh' })
  await until(async () => {
    const rows = (await rpc(MAIN, { kind: 'read' })).endpoints
    return rows.find(e => e.route === 'go')?.limit === (seats?.go ?? 1)
      && ['go', seats ? 'ollama' : OFFICIAL].every(route => rows.some(e => e.route === route && e.state === 'ready' && e.checkState === 'ok'))
  }, '开着的线路都可用')

  const message = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const fire = (agent: Agent, text: string) => { agent.followup(message(text)) }
  const say = async (agent: Agent, text: string) => {
    let end: string | undefined
    const off = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end') end = event.data.reason.kind
    })
    try { fire(agent, text); await agent.whenIdle() } finally { off() }
    expect(end).toBe('completed')
  }
  /** A child as DSH's manager creates it, kept open here instead of being released after its first turn. */
  const start = async (id: string, parent: string) => (await ctx.agents.create({
    sessionId: SessionId(id), agentOptions, meta: { cwd: host.home, origin: 'subagent', parentSession: SessionId(parent) },
  })).agent
  /** A child under DSH's own manager: released by itself once its turn is done. */
  const { signal } = new AbortController()
  const activate = (id: string, parent: Agent, text: string) => ctx.subagents.startActivation({
    provider: 'offline-local', label: 'offline', childId: SessionId(id), parent, signal, delivery: 'caller', prompt: [{ type: 'text', text }],
  })
  const nextEnd = (id: string) => new Promise<string>(resolve => {
    const off = ctx.on('subagent/end', info => { if (String(info.id) === id) { off(); resolve(info.stopReason) } })
  })
  const resend = (id: string, text: string) => ctx.subagents.sendMessage(main, SessionId(id), [{ type: 'text', text }], { signal })
  /** Main requests a session really sent, by DSH provider. */
  const sent = (id: string) => host.prepared.filter(o => String(o.sessionId) === id && o.purpose === undefined).map(o => o.provider)
  /** What the Host already tells the panel about one session. */
  const facts = (id: string) => {
    const view = flash.view(id)
    const last = view.receipts.findLast(r => !r.auxiliary)
    return { pick: view.pick, by: view.picked?.by, route: last?.route, why: last?.routeReason }
  }
  const waiting = (id: string) => flash.project!(id).waiting !== undefined
  return { ctx, flash, main, host, paid, sockets, disposed, tool, hold, rpc, fire, say, start, activate, nextEnd, resend, sent, facts, waiting }
}

describe('主会话手选线路，影响到谁', () => {
  it('改选官方：排队中的子、孙立刻各付一笔；已发出的不变；别的主会话不受影响', async () => {
    const r = await rig()
    const child = await r.start(CHILD, MAIN), grand = await r.start(GRAND, CHILD), busy = await r.start(BUSY, MAIN)
    const other = await r.host.create(OTHER)
    for (const agent of [child, grand, other]) await r.say(agent, '第一轮')
    const seat = r.hold('[占住]')
    r.fire(busy, '[占住] 已经发出的子任务')
    await until(() => seat.entered, 'Go 唯一一路被占住')
    for (const agent of [child, grand, other]) r.fire(agent, '第二轮')
    await until(() => [CHILD, GRAND, OTHER].every(r.waiting), '子、孙、别的主会话都在排队')
    expect(r.paid, '改选前没有付费').toEqual([])
    // Three subagents would follow: two queue, one has its request out. The other conversation is nobody's subagent.
    expect(r.flash.view(MAIN).followers).toMatchObject({ total: 3, waiting: 2, sending: 1 })
    expect([CHILD, GRAND, OTHER].map(id => r.flash.view(id).followers)).toEqual([undefined, undefined, undefined])

    await r.rpc(MAIN, { kind: 'pick', value: OFFICIAL })
    await Promise.all([child.whenIdle(), grand.whenIdle()])
    expect({ main: r.sent(MAIN), child: r.sent(CHILD), grand: r.sent(GRAND), busy: r.sent(BUSY), other: r.sent(OTHER) })
      .toEqual({ main: [], child: [GO, PAID], grand: [GO, PAID], busy: [GO], other: [GO] })
    expect(r.paid).toHaveLength(2)
    expect(r.waiting(OTHER)).toBe(true)
    // The child shows the official line as its pick, with neither "who picked" nor a reason on the paid request.
    expect(r.facts(MAIN)).toEqual({ pick: OFFICIAL, by: 'user', route: undefined, why: undefined })
    for (const id of [CHILD, GRAND]) expect(r.facts(id), id).toEqual({ pick: OFFICIAL, by: undefined, route: OFFICIAL, why: undefined })

    seat.release()
    await Promise.all([busy.whenIdle(), other.whenIdle()])
    expect([r.sent(BUSY), r.sent(OTHER), r.paid.length]).toEqual([[GO], [GO, GO], 2])
    expect(r.flash.view(MAIN).followers).toMatchObject({ total: 3, waiting: 0, sending: 0 })
    // The one that was not queued pays as well, from its next request on: that is why it is counted before the pick.
    await r.say(busy, '下一轮')
    expect([r.sent(BUSY), r.paid.length]).toEqual([[GO, PAID], 3])
    expect(r.sockets).not.toHaveBeenCalled()
  })

  it('官方开着时改回「自动」也会付费：订阅满了，排队的新子任务当场走官方', async () => {
    const r = await rig()
    await r.rpc(MAIN, { kind: 'pick', value: 'go' })
    const busy = await r.start(BUSY, MAIN), child = await r.start(CHILD, MAIN)
    const seat = r.hold('[占住]')
    r.fire(busy, '[占住] 已经发出的子任务')
    await until(() => seat.entered, 'Go 唯一一路被占住')
    r.fire(child, '第一轮')
    await until(() => r.waiting(CHILD), '新子任务在排队')
    expect(r.paid, '固定走 Go 时只等，不付费').toEqual([])
    expect(r.flash.view(MAIN).followers).toMatchObject({ total: 2, waiting: 1, sending: 1 })

    await r.rpc(MAIN, { kind: 'pick', value: 'auto' })
    await child.whenIdle()
    expect([r.sent(CHILD), r.paid.length]).toEqual([[PAID], 1])
    seat.release()
    await busy.whenIdle()
    expect(r.sockets).not.toHaveBeenCalled()
  })

  it('T3 工作会话也跟着换：桥接正替它干活时算一个，但主会话改官方也绝不付费，只走订阅（INV-04.3）；平时不算，也不付费', async () => {
    const r = await rig()
    const work = await r.host.create(WORK)
    r.flash.followPick!(WORK, MAIN)
    expect(r.flash.view(MAIN).followers, '没有在干活').toBeUndefined()
    // What the Bridge holds for the length of one turn it sends (harness-bridge desktop.ts `run`).
    const unmark = r.flash.observeDispatch!(WORK, () => {}, { subscriptionOnly: true })
    const unwatch = r.flash.observeWait!(WORK, () => {})
    await r.say(work, '第一轮')
    expect(r.flash.view(MAIN).followers).toMatchObject({ total: 1, waiting: 0, sending: 0 })
    await r.rpc(MAIN, { kind: 'pick', value: OFFICIAL })
    await r.say(work, '第二轮')
    expect([r.sent(WORK), r.paid.length]).toEqual([[GO, GO], 0])
    // 正对照：主会话自己选了官方确实会付费。
    await r.say(r.main, '主会话自己')
    expect([r.sent(MAIN), r.paid.length]).toEqual([[PAID], 1])

    unwatch()
    unmark()
    expect(r.flash.view(MAIN).followers, '这一轮做完了').toBeUndefined()
    await r.say(work, '第三轮')
    expect([r.sent(WORK).at(-1), r.paid.length]).toEqual([GO, 1])
    expect(r.sockets).not.toHaveBeenCalled()
  })

  it('子、孙的面板改不了线路；只有服务口能让子任务脱离，孙任务仍跟主会话，不跟子任务', async () => {
    const r = await rig()
    const child = await r.start(CHILD, MAIN), grand = await r.start(GRAND, CHILD)
    await r.rpc(MAIN, { kind: 'pick', value: OFFICIAL })
    for (const id of [CHILD, GRAND]) for (const value of ['auto', 'go'] as const) {
      await expect(r.rpc(id, { kind: 'pick', value })).rejects.toThrow(REFUSED)
    }
    expect([r.facts(CHILD).pick, r.facts(GRAND).pick]).toEqual([OFFICIAL, OFFICIAL])

    r.flash.pick(CHILD, 'auto', 'user')
    expect(r.facts(CHILD)).toMatchObject({ pick: 'auto', by: 'user' })
    expect(r.facts(GRAND)).toMatchObject({ pick: OFFICIAL, by: undefined })
    expect(r.flash.view(MAIN).followers, '已单独选过的不再算').toMatchObject({ total: 1 })
    await r.say(child, '子任务')
    await r.say(grand, '孙任务')
    expect({ child: r.sent(CHILD), grand: r.sent(GRAND), paid: r.paid.length }).toEqual({ child: [GO], grand: [PAID], paid: 1 })
    expect(r.sockets).not.toHaveBeenCalled()
  })
})

describe('主会话说得出每个任务在哪个账号', () => {
  /** What the panel gets, next to what the (fake) upstream really received: provider of each task's newest request. */
  const seen = (r: Awaited<ReturnType<typeof rig>>, ids: string[]) => {
    const { endpointPlan, followers } = r.flash.view(MAIN)
    const groupOf = (provider: string) => endpointPlan.endpoints.find(e => e.providerRef === provider)!.group
    const real: Record<string, number> = {}
    for (const id of ids) { const g = groupOf(r.sent(id).at(-1)!); real[g] = (real[g] ?? 0) + 1 }
    return { said: Object.fromEntries((followers?.accounts ?? []).map(a => [a.group, a.count])), real, groupOf, followers }
  }

  it('在途的按这一笔，跑工具的按会回去的账号，排队的单算；和真实发送一致，不带编号；做完就没有', async () => {
    const r = await rig({ go: 2, ollama: 1 })
    const tooling = await r.activate('tooling', r.main, USE_TOOL)
    await until(() => r.tool.entered, '一个在跑工具')
    const seat = r.hold('[占住]')
    const flying = [await r.activate('fly-1', r.main, '[占住] 一'), await r.activate('fly-2', r.main, '[占住] 二')]
    await until(() => ['fly-1', 'fly-2'].every(id => r.sent(id).length === 1), '两个在途')
    // The last free seat stays the owner's, so the next background task queues.
    const queued = await r.activate('queued', r.main, '[占住] 三')
    await until(() => r.waiting('queued'), '一个在排队')

    const now = seen(r, ['tooling', 'fly-1', 'fly-2'])
    expect(now.followers).toMatchObject({ total: 4, waiting: 1, sending: 2 })
    expect(now.said).toEqual(now.real)
    expect(Object.values(now.said).reduce((n, c) => n + c, 0)).toBe(3)
    expect(now.followers!.accounts!.every(a => Object.keys(a).sort().join() === 'count,group')).toBe(true)
    expect(JSON.stringify(now.followers)).not.toMatch(/tooling|fly-|queued/)

    seat.release()
    r.tool.resolve()
    await Promise.all([tooling, ...flying, queued].map(t => t.result))
    expect(r.flash.view(MAIN).followers).toBeUndefined()
    expect(r.sockets).not.toHaveBeenCalled()
  })

  it('改选之后：跑工具的那个先不算在任何账号上，下一笔发出后才写新账号', async () => {
    const r = await rig({ go: 2, ollama: 2 })
    const task = await r.activate('task', r.main, USE_TOOL)
    await until(() => r.tool.entered, '在跑工具')
    const first = seen(r, ['task'])
    expect(first.said).toEqual(first.real)
    const other = r.sent('task')[0] === GO ? 'ollama' : 'go'
    await r.rpc(MAIN, { kind: 'pick', value: other })
    expect(seen(r, ['task'])).toMatchObject({ said: {}, followers: { total: 1, waiting: 0, sending: 0 } })

    const seat = r.hold(USE_TOOL)
    r.tool.resolve()
    await until(() => r.sent('task').length === 2, '下一笔发出')
    const next = seen(r, ['task'])
    expect(next.said).toEqual(next.real)
    expect(next.said).not.toEqual(first.said)
    seat.release()
    await task.result
    expect(r.sockets).not.toHaveBeenCalled()
  })
})

describe('DSH 释放会话之后（真实的子智能体管理器）', () => {
  it('做完释放再派：跟主会话现在的选择，不回上次的订阅账号；服务口单独选过「自动」的，释放后还是自动，不付费', async () => {
    const r = await rig()
    expect((await (await r.activate(CHILD, r.main, '第一轮')).result).stopReason).toBe('completed')
    expect([r.sent(CHILD), r.disposed]).toEqual([[GO], [CHILD]])
    expect(r.flash.view(MAIN).followers, '做完释放的不再算').toBeUndefined()

    await r.rpc(MAIN, { kind: 'pick', value: OFFICIAL })
    const second = r.hold('[第二轮]'), secondEnd = r.nextEnd(CHILD)
    await r.resend(CHILD, '[第二轮] 接着做')
    await until(() => second.entered, '第二轮已发出')
    expect(r.sent(CHILD)).toEqual([GO, PAID])
    r.flash.pick(CHILD, 'auto', 'user')
    expect(r.facts(CHILD)).toMatchObject({ pick: 'auto', by: 'user' })
    second.release()
    expect(await secondEnd).toBe('completed')

    const thirdEnd = r.nextEnd(CHILD)
    await r.resend(CHILD, '第三轮')
    expect(await thirdEnd).toBe('completed')
    expect(r.sent(CHILD)).toEqual([GO, PAID, GO])
    expect(r.disposed).toEqual([CHILD, CHILD, CHILD])
    expect(r.sockets).not.toHaveBeenCalled()
  })

  it('中间的子任务先做完释放：还在跑的孙任务不再跟主会话，显示变成「自动」，只等订阅、不付费', async () => {
    const r = await rig()
    await r.rpc(MAIN, { kind: 'pick', value: OFFICIAL })
    const middle = r.hold('[中间层]')
    const child = await r.activate(CHILD, r.main, '[中间层] 派一个孙任务')
    await until(() => middle.entered, '子任务已发出')
    const grand = await r.activate(GRAND, r.ctx.agents.get(SessionId(CHILD))!, USE_TOOL)
    await until(() => r.tool.entered, '孙任务在跑工具')
    expect([r.sent(GRAND), r.facts(GRAND).pick]).toEqual([[PAID], OFFICIAL])

    middle.release()
    expect((await child.result).stopReason).toBe('completed')
    expect(r.disposed).toEqual([CHILD])
    expect([r.facts(MAIN).pick, r.facts(GRAND).pick]).toEqual([OFFICIAL, 'auto'])

    const other = await r.host.create(OTHER), seat = r.hold('[占住]')
    r.fire(other, '[占住] 别的主会话')
    await until(() => seat.entered, 'Go 唯一一路被占住')
    const before = r.paid.length
    r.tool.resolve()
    await until(() => r.waiting(GRAND), '孙任务在排队')
    expect(r.paid).toHaveLength(before)
    seat.release()
    expect((await grand.result).stopReason).toBe('completed')
    expect([r.sent(GRAND), r.paid.length]).toEqual([[PAID, GO], before])
    expect(r.sockets).not.toHaveBeenCalled()
  })
})
