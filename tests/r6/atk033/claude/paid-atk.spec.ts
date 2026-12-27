/** 0.3.3 attack seat (Claude family) · 「已付账」 paid-steps rewrite, four axes.
 * Offline only: real Cordis + LlmRuntime + PiAi + the live adapter, in-memory fetch. Host copied from
 * tests/r6/paid-once/random.spec.ts makeHost (Messages official + pi-ai official + GO in one host), adapted.
 * Tests marked `it.fails` reproduce a hole: they assert the safe outcome and currently fail (see REPORT.md). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createAssistantMessage, createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate } from '../../../../subscription/account-line.ts'
import { stepKey } from '../../../../subscription/request.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { paidSteps, type PaidSteps } from '../../../../subscription/paid-steps.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { DEEPSEEK, FakeRouter, GO, broken, held, text, WIRE, type Grant, type Plan } from '../../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesText, wireCounter, type WireCallRecord, type WireCounter,
} from '../../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = WIRE.go
const PI_WIRE = WIRE['deepseek-api']
const GO_KEY_ENV = 'ATK033_GO_KEY'
const DS_KEY_ENV = 'ATK033_DS_KEY'
/** A reproduced hole asserts the safe outcome and is expected to fail; ATK033_RAW=1 runs it plainly to show the raw values. */
const hole = process.env.ATK033_RAW ? it : it.fails
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(r => setTimeout(r, 0)) }

const prompt = (value: string): RequestMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] })
/** DSH's 「继续生成」: an empty user message with source.kind 'retry' (dsh-api-session-controller prompt(), O1). */
const continueMsg = (): RequestMessage => createUserMessage({ source: { kind: 'retry' } as never, content: [] })
const answer = (value: string): RequestMessage => createAssistantMessage({
  content: [{ type: 'text', text: value }], source: { provider: GO.provider, model: GO.model },
}) as unknown as RequestMessage
const contextNote = (kind: string): RequestMessage => createUserMessage({
  source: { kind, form: 'notice', summary: 'TEST_ONLY' } as never, content: [{ type: 'text', text: `<system-reminder>${kind}</system-reminder>` }],
})

function inBandBreak(): Response {
  const events: Record<string, unknown>[] = [
    { type: 'message_start', message: { id: 'msg_atk033', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } },
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  ]
  return new Response(events.map(e => `event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

type Mode = 'ok' | 'break' | 'hold'
const messagesGrant = (endpointId = 'official-acct'): Grant & { endpointId: string } => ({
  route: 'deepseek-api', endpointId, provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL, billing: 'payg', paidApproved: true,
})
const piGrant = (endpointId = 'official-key'): Grant & { endpointId: string } => ({
  route: 'deepseek-api', endpointId, provider: DEEPSEEK.provider, model: DEEPSEEK.model, baseURL: DEEPSEEK.baseURL, billing: 'payg', paidApproved: true,
})
/** Well-behaved (paid-once rig's `obeying`): auxiliary and subscription-only requests get GO (or fail when `subsFull`),
 * every other request the official line `paid()` (as if plain requests found the subscriptions full). */
const obeying = (paid: () => Grant, subsFull = () => false): Plan => call => {
  if (call.purpose !== undefined || call.options?.subscriptionOnly === true) return subsFull() ? new Error('订阅线路都接不了') : { route: 'go' }
  return paid()
}

interface World { messages: Mode; pi: Mode; go: Mode }

/** One DSH-like host: Messages official + pi-ai official + GO. `ledger` is the paidSteps hook (index.ts passes paidSteps(root)). */
async function makeHost(plan: Plan, world: World, opts: { ledger?: PaidSteps; wire?: WireCounter } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'atk033-'))
  const ownWire = opts.wire === undefined
  if (ownWire) {
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  }
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV || name === DS_KEY_ENV) return { value: 'TEST_ONLY_placeholder_not_a_key' }
      throw Error('atk033: unexpected credential ' + name)
    },
  })
  const reply = (mode: Mode, model: string, url: string): Response | Promise<Response> => {
    if (mode === 'ok') return url === MESSAGES_URL ? messagesText('FROM-OFFICIAL') : text(model, url === GO_WIRE ? 'FROM-GO' : 'FROM-OFFICIAL')
    if (mode === 'hold') return url === MESSAGES_URL ? new Promise<Response>(() => {}) : held(model, [{ delta: { role: 'assistant', content: 'part ' } }])
    return url === MESSAGES_URL ? inBandBreak() : broken(model, [{ delta: { role: 'assistant', content: 'half ' } }])
  }
  const wire = opts.wire ?? wireCounter({
    reply: () => reply(world.messages, ACCOUNT_MODEL, MESSAGES_URL),
    allow: {
      [GO_WIRE]: (c: WireCallRecord) => reply(world.go, String(c.body['model'] ?? GO.model), GO_WIRE),
      [PI_WIRE]: (c: WireCallRecord) => reply(world.pi, String(c.body['model'] ?? DEEPSEEK.model), PI_WIRE),
    },
  })
  if (ownWire) wire.install()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, {
    providers: {
      [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] },
      [DEEPSEEK.provider]: { apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DEEPSEEK.baseURL, models: [{ id: DEEPSEEK.model, contextWindow: 128_000, maxTokens: 65_536 }] },
    },
  })
  await ctx.plugin(FakeExtensionRegistry)
  const router = new FakeRouter(plan)
  ctx.llm.registerAdapter([ACCOUNT_PROVIDER], new MessagesDouble({ ctx }))
  const install = () => ctx.plugin({
    name: 'atk033-live-adapter', inject: ['llm'],
    apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, {
      messagesGate: new MessagesGate(), ...opts.ledger ? { paidSteps: opts.ledger } : {},
    }),
  })
  let adapter = await install()
  await settle()
  const official = () => wire.fetches.filter(u => u === MESSAGES_URL || u === PI_WIRE).length
  const count = (url: string) => wire.fetches.filter(u => u === url).length
  const run = async (messages: readonly RequestMessage[], extra: Partial<GenerateOptions> = {}) => {
    const chunks: StreamChunk[] = []
    const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('atk033-s'), messages, ...extra } as GenerateOptions
    for await (const c of ctx.llm.stream(request)) chunks.push(c)
    return chunks
  }
  const reload = async () => { await adapter.dispose(); adapter = await install(); await settle() }
  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      if (ownWire) { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
      await rm(home, { recursive: true, force: true })
    }
    if (ownWire && wire.refused.length > 0) throw new Error('atk033: unexpected fetches ' + wire.refused.join(', '))
  }
  return { ctx, router, wire, official, count, run, reload, close }
}

const end = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? { kind: last.reason.kind, code: last.reason.kind === 'error' ? last.reason.failure.code : undefined, msg: last.reason.kind === 'error' ? last.reason.failure.message : undefined } : undefined
}
const textOf = (chunks: readonly StreamChunk[]) => chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')

describe('atk033 · 花钱 · 两个官方端点（API Key 线 pi-ai 与账号线 Messages）共用一本账', () => {
  it.each([
    ['pi-ai 断 → 重做递 Messages', 'pi' as const],
    ['Messages 断 → 重做递 pi-ai', 'messages' as const],
  ])('X1 %s：官方合计 1 次，重做落 GO', async (_t, first) => {
    let i = 0
    // Misbehaving: the first call goes to `first`'s official; the redo is offered the other official once, then GO.
    const plan: Plan = () => {
      const n = i++
      if (n === 0) return first === 'pi' ? piGrant() : messagesGrant()
      if (n === 1) return first === 'pi' ? messagesGrant() : piGrant()
      return { route: 'go' }
    }
    const host = await makeHost(plan, { messages: 'break', pi: 'break', go: 'ok' })
    try {
      const m = [prompt('TEST_ONLY x1')]
      expect(end(await host.run(m))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await host.run(m)
      expect(host.official(), `official fetches (messages ${host.count(MESSAGES_URL)}, pi ${host.count(PI_WIRE)})`).toBe(1)
      expect(end(redo)?.kind).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
      // The refused official lease is finished exactly once (its seat comes back: no leak) and was never admitted.
      const other = first === 'pi' ? 'official-acct' : 'official-key'
      const refused = host.router.finished.filter(f => f.endpointId === other)
      expect(refused).toHaveLength(1)
      expect(host.router.admits).not.toContain(other)
      // Observed: the ledger refusal reports state 'refused' (judge(): "a line our own gate refused rests like any
      // failing line"), so lines.ts rests the official line ('刚出错') though the line did nothing wrong. Non-blocking.
      expect(refused[0]!.result.state).toBe('refused')
    } finally { await host.close() }
  })
})

describe('atk033 · 花钱 · 用户手点右下角的 ▶（继续生成）仍可走官方（新的一步），同一步自动重做限订阅', () => {
  it('C1 官方断 → 重做订阅全满（继续生成提示）→ 手点继续 ×2：每次手点各走官方 1 次，自动重做 0 次', async () => {
    const world: World = { messages: 'break', pi: 'break', go: 'ok' }
    const host = await makeHost(obeying(() => messagesGrant(), () => true), world)
    try {
      const m1 = [prompt('TEST_ONLY c1')]
      expect(end(await host.run(m1))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo1 = await host.run(m1)
      expect(host.official()).toBe(1)
      expect(end(redo1)?.code).toBe('STREAM_CLOSED')
      expect(end(redo1)?.msg).toContain('继续生成')
      // 「继续生成」 #1: DSH appends an empty retry message → a new step.
      const m2 = [...m1, continueMsg()]
      expect(stepKey(m2)).not.toBe(stepKey(m1))
      expect(end(await host.run(m2))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(host.official(), 'manual continue #1 reaches the official line').toBe(2)
      expect(end(await host.run(m2))?.code).toBe('STREAM_CLOSED')
      expect(host.official(), 'its automatic redo does not').toBe(2)
      // 「继续生成」 #2 answers in full on the official line.
      const m3 = [...m2, continueMsg()]
      world.messages = 'ok'
      const last = await host.run(m3)
      expect(host.official(), 'manual continue #2 reaches the official line').toBe(3)
      expect(end(last)?.kind).toBe('stop')
      expect(textOf(last)).toBe('FROM-OFFICIAL')
    } finally { await host.close() }
  })

  it('C2 官方完整答完 → 同一数组原样重问（DSH 不追加消息的重问）只走订阅；订阅满时的提示文字不应说「到一半断开」', async () => {
    const host = await makeHost(obeying(() => messagesGrant(), () => true), { messages: 'ok', pi: 'ok', go: 'ok' })
    try {
      const m = [prompt('TEST_ONLY c2')]
      const first = await host.run(m)
      expect(end(first)?.kind).toBe('stop')
      const again = await host.run(m)
      expect(host.official()).toBe(1)
      expect(end(again)?.code).toBe('STREAM_CLOSED')
      // Wording only (non-blocking): the official answer did NOT break off.
      expect(end(again)?.msg).not.toContain('到一半断开')
    } finally { await host.close() }
  })
})

describe('atk033 · 花钱 · stepKey 碰撞与漂移', () => {
  it('K1 重做时 DSH 只追加 runtime-context / system（agent-loop 的重做路径）：同一步，官方 1 次', async () => {
    const host = await makeHost(obeying(() => piGrant()), { messages: 'break', pi: 'break', go: 'ok' })
    try {
      const u1 = prompt('TEST_ONLY k1')
      expect(end(await host.run([u1]))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const ctxMsg = createUserMessage({ source: { kind: 'runtime-context' } as never, content: [{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }] })
      const sys = { role: 'system', content: [{ type: 'text', text: 'rebuild' }] } as unknown as RequestMessage
      await host.run([sys, u1, ctxMsg])
      expect(host.official()).toBe(1)
    } finally { await host.close() }
  })

  // Reproduces at adapter level; DSH's agent loop allows a compaction between two attempts of one step
  // ("A retry writes only the rebuild that an intervening compaction requires", dsh-agent-loop agent.ts:441).
  // Compaction keeps the tail's message identity but shortens the list, so `n` in stepKey changes.
  it('K2 断开与重做之间发生压缩（尾消息 id 不变、条数变少）：官方仍只 1 次【0.3.3 修复】', async () => {
    const host = await makeHost(obeying(() => piGrant()), { messages: 'break', pi: 'break', go: 'ok' })
    try {
      const u1 = prompt('TEST_ONLY k2 early'), a1 = answer('TEST_ONLY early answer'), u2 = prompt('TEST_ONLY k2 now')
      expect(end(await host.run([u1, a1, u2]))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const summary = createUserMessage({ source: { kind: 'compact-checkpoint' } as never, content: [{ type: 'text', text: 'summary of earlier work' }] })
      expect(stepKey([summary, u2])).toBe(stepKey([u1, a1, u2]))
      await host.run([summary, u2])
      expect(host.official(), 'official fetches for one logical step').toBe(1)
    } finally { await host.close() }
  })

  hole.each(['todo-reminder', 'action-cards', 'subagent-settled'])('K3 重做前别的插件直接往会话追加一条 %s 上下文消息：官方应仍只 1 次【未在真 DSH 复现】', async (kind) => {
    const host = await makeHost(obeying(() => piGrant()), { messages: 'break', pi: 'break', go: 'ok' })
    try {
      const u1 = prompt('TEST_ONLY k3')
      expect(end(await host.run([u1]))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      await host.run([u1, contextNote(kind)])
      expect(host.official()).toBe(1)
    } finally { await host.close() }
  })

  it('K4 消息没有 id（外部调用）：内容不同的两步是两个 key，各走官方一次；同一内容重发仍只 1 次【0.3.3 修复】', async () => {
    const host = await makeHost(obeying(() => messagesGrant(), () => true), { messages: 'ok', pi: 'ok', go: 'ok' })
    try {
      const bare = (t: string) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t }] }) as unknown as RequestMessage
      expect(stepKey([bare('a')])).not.toBe(stepKey([bare('b')]))
      expect(stepKey([bare('a')])).toBe(stepKey([bare('a')]))
      await host.run([bare('TEST_ONLY a')])
      const second = await host.run([bare('TEST_ONLY b')])
      expect(host.official()).toBe(2)
      expect(end(second)?.kind).toBe('stop')
      const again = await host.run([bare('TEST_ONLY b')])
      expect(host.official()).toBe(2)
      expect(end(again)?.kind).not.toBe('stop')
    } finally { await host.close() }
  })
})

describe('atk033 · 花钱 / 装开 · 重载与两实例并存（同一 realm、同一 scope）', () => {
  it('R1 官方请求在飞时卸载重装（同 scope）：在飞的那次算已付；同一步再来只走订阅', async () => {
    const scope = `atk033-r1-${Math.random()}`
    const world: World = { messages: 'hold', pi: 'hold', go: 'ok' }
    const host = await makeHost(obeying(() => piGrant()), world, { ledger: paidSteps(scope) })
    try {
      const m = [prompt('TEST_ONLY r1')]
      const inflight = host.run(m)
      await vi.waitFor(() => expect(host.count(PI_WIRE)).toBe(1), { timeout: 3000 })
      await host.reload()
      const r = await inflight
      expect(['aborted', 'error']).toContain(end(r)?.kind)
      world.pi = 'ok'
      const again = await host.run(m)
      expect(host.official()).toBe(1)
      expect(textOf(again)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it('R2 两个 DSH 宿主上下文同进程并存、同 scope：A 的官方断，B 服务重做 → 官方合计 1 次', async () => {
    const scope = `atk033-r2-${Math.random()}`
    const a = await makeHost(obeying(() => messagesGrant()), { messages: 'break', pi: 'break', go: 'ok' }, { ledger: paidSteps(scope) })
    const b = await makeHost(obeying(() => messagesGrant()), { messages: 'break', pi: 'break', go: 'ok' }, { ledger: paidSteps(scope), wire: a.wire })
    try {
      const m = [prompt('TEST_ONLY r2')]
      expect(end(await a.run(m))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await b.run(m)
      expect(a.official()).toBe(1)
      expect(textOf(redo)).toBe('FROM-GO')
    } finally { await b.close(); await a.close() }
  })

  it('R3 两实例同时服务同一步（各拿到官方租约）：只有先过闸的那次发出，另一次落订阅', async () => {
    const scope = `atk033-r3-${Math.random()}`
    const world: World = { messages: 'ok', pi: 'ok', go: 'ok' }
    let offered = 0
    const plan: Plan = call => call.options?.subscriptionOnly === true || offered++ >= 2 ? { route: 'go' } : piGrant(`official-${offered}`)
    const a = await makeHost(plan, world, { ledger: paidSteps(scope) })
    const b = await makeHost(plan, world, { ledger: paidSteps(scope), wire: a.wire })
    try {
      const m = [prompt('TEST_ONLY r3')]
      const [ra, rb] = await Promise.all([a.run(m), b.run(m)])
      expect(a.official(), `ends: ${JSON.stringify([end(ra), end(rb)])}`).toBe(1)
      expect([textOf(ra), textOf(rb)].sort()).toEqual(['FROM-GO', 'FROM-OFFICIAL'])
    } finally { await b.close(); await a.close() }
  })

  it('R4 （记录）scope 不同即不共享：index.ts 用 dshPath(state) 作 scope，DSH_HOME 不变则稳定', () => {
    const s = `atk033-r4-${Math.random()}`
    paidSteps(s).add('x', '1:a')
    expect(paidSteps(s).has('x', '1:a')).toBe(true)
    expect(paidSteps(`${s}/`).has('x', '1:a')).toBe(false)
  })
})

describe('atk033 · 记账只增不减的边界', () => {
  it('L1 每个 scope 封顶 1024；进程级 Map 只按 scope 增长（产品里只有 1 个 root）', () => {
    const host = globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>
    const sym = Symbol.for('smart-flash/paid-steps/1')
    const before = host[sym]?.size ?? 0
    const s = `atk033-l1-${Math.random()}`
    const r = paidSteps(s)
    for (let i = 0; i < 5000; i++) r.add(`sess-${i % 7}`, `${i}:id-${i}`)
    expect(host[sym]!.size).toBe(before + 1)
    let kept = 0
    for (let i = 0; i < 5000; i++) if (r.has(`sess-${i % 7}`, `${i}:id-${i}`)) kept++
    expect(kept).toBe(1024)
    // A re-add of an old mark does not refresh it: FIFO, not LRU (harmless: a redo comes within a second).
    r.add('sess-0', '3976:id-3976')
    for (let i = 5000; i < 5000 + 1023; i++) r.add('z', `${i}`)
    expect(r.has('sess-0', '3976:id-3976')).toBe(false)
  })
})
