/** 0.6.6 · 重启冷启动 `spent` 持久化防漏回归锁（Command Code 套餐耗尽后重启防误扣充值 + 严防误伤 + 0.6.1 兼容）。
 * 100% 离线：真实 Flash 插件 + hostFixture / Lines + 假 fetch 替身，不触网、不写日用 DSH、不含真实密钥。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { ownerRpc } from './owner-rpc.ts'

const CC_ORIGIN = 'https://api.commandcode.ai'
const CC_BASE = `${CC_ORIGIN}/provider/v1`
const CC_CHAT = `${CC_BASE}/chat/completions`
const CC_CREDITS = `${CC_ORIGIN}/alpha/billing/credits`
const CC_SUBS = `${CC_ORIGIN}/alpha/billing/subscriptions`
const CC_SUMMARY = `${CC_ORIGIN}/alpha/usage/summary`
const CC_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
const CC_KEY_ENV = 'COLD_SPENT_CC_KEY'
const keyOf = (tag: string) => ['cc', 'offline', tag, '9f8e7d6c5b4a'].join('-')

const FIVE_HOUR_OK = { used: 2, cap: 14, exceeded: false, resetAt: 0 }
const WEEKLY_OK = { used: 10, cap: 35, exceeded: false, resetAt: 0 }
const STATE_LINES = (home: string) => join(home, 'state', 'smart-flash-subscriptions', 'lines.json')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function tempDir(prefix = 'sf-cold-spent-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

function memStore(initial: EndpointPlan): EndpointStore {
  let plan = structuredClone(initial)
  return {
    read: () => structuredClone(plan),
    save: next => {
      plan = structuredClone({ ...next, revision: plan.revision + 1 })
      return structuredClone(plan)
    },
  }
}

async function sendLogical(ctx: Context, sessionId: string, text: string, timeoutMs = 400, prior: unknown[] = []) {
  const chunks: StreamChunk[] = []
  try {
    const prepared = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('offline send timeout')), timeoutMs)
    timer.unref?.()
    try {
      for await (const chunk of prepared.stream({
        ...prepared.config,
        sessionId: SessionId(sessionId),
        signal: ac.signal,
        messages: [...prior as never[], createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })],
      })) chunks.push(chunk)
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { chunks, error, last: chunks.at(-1) }
  }
  return { chunks, error: undefined, last: chunks.at(-1) }
}

type CreditsBehavior =
  | { kind: 'exhausted'; withPeriodEnd?: number }
  | { kind: 'ok'; monthly?: number }
  | { kind: 'status'; status: number }
  | { kind: 'hold'; withPeriodEnd?: number }

async function setupCommandCodeHost(opts: { keepGo?: boolean } = {}) {
  const initialKey = keyOf('spent-1')
  const host = await hostFixture(call => textReply(call.body.model, 'GO-FALLBACK-REPLY'), {
    mutable: true,
    providers: {
      commandcode: {
        displayName: 'Command Code',
        api: 'openai-completions',
        baseURL: CC_BASE,
        apiKeyEnv: CC_KEY_ENV,
        models: [{ id: CC_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
      },
    },
    credentials: { [CC_KEY_ENV]: initialKey },
  })
  let behavior: CreditsBehavior = { kind: 'exhausted' }
  const heldResolvers: Array<() => void> = []
  const hitWaiters: Array<() => void> = []
  const ccChats: Array<{ auth: string | null; model: string }> = []
  const creditHits: Array<{ auth: string | null }> = []
  let byKey: Record<string, CreditsBehavior> = {}

  const innerFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.url === CC_CHAT && req.method === 'POST') {
      const body = await req.json() as { model: string }
      ccChats.push({ auth: req.headers.get('authorization'), model: body.model })
      return textReply(body.model, 'CC-REPLY')
    }
    if (req.url === CC_CREDITS && req.method === 'GET') {
      const auth = req.headers.get('authorization')
      creditHits.push({ auth })
      for (const wake of hitWaiters.splice(0)) wake()
      const tok = auth?.replace(/^Bearer\s+/i, '') ?? ''
      const cur = byKey[tok] ?? behavior
      if (cur.kind === 'hold') {
        await new Promise<void>((resolve, reject) => {
          heldResolvers.push(resolve)
          req.signal.addEventListener('abort', () => reject(req.signal.reason ?? new Error('aborted')), { once: true })
        })
        return Response.json({ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour: FIVE_HOUR_OK, weekly: WEEKLY_OK } })
      }
      if (cur.kind === 'status') return Response.json({ error: `HTTP ${cur.status}` }, { status: cur.status })
      if (cur.kind === 'ok') {
        return Response.json({ credits: { monthlyCredits: cur.monthly ?? 25, purchasedCredits: 50 }, windowLimits: { fiveHour: FIVE_HOUR_OK, weekly: WEEKLY_OK } })
      }
      return Response.json({ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour: FIVE_HOUR_OK, weekly: WEEKLY_OK } })
    }
    if (req.url === CC_SUBS && req.method === 'GET') {
      const tok = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
      const cur = byKey[tok] ?? behavior
      if ((cur.kind === 'exhausted' || cur.kind === 'hold') && cur.withPeriodEnd !== undefined) {
        return Response.json({ subscription: { status: 'active', planId: 'pro', currentPeriodEnd: new Date(cur.withPeriodEnd).toISOString() } })
      }
      return Response.json({}, { status: 404 })
    }
    if (req.url === CC_SUMMARY && req.method === 'GET') {
      const tok = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
      const cur = byKey[tok] ?? behavior
      if ((cur.kind === 'exhausted' || cur.kind === 'hold') && cur.withPeriodEnd !== undefined) return Response.json({ totalCost: 40 })
      return Response.json({}, { status: 500 })
    }
    return innerFetch(input, init)
  })

  let flash = await host.ctx.plugin(Flash)
  const sid = 'cold-spent-session'
  await host.create(sid)
  let client = new Context()
  let ask = await ownerRpc(host, client, sid)

  cleanups.push(async () => {
    for (const r of heldResolvers.splice(0)) r()
    try { await client.fiber.dispose() } catch { /* ignore */ }
    try { await flash.dispose() } catch { /* ignore */ }
    await host.close()
  })

  // Join Command Code and disable Ollama (and optionally Go).
  await ask({ kind: 'changePlan', change: { addProvider: 'commandcode' } })
  const plan = structuredClone((await ask({ kind: 'read' })).endpointPlan)
  for (const ep of plan.endpoints) {
    if (ep.route === 'ollama') ep.enabled = false
    if (ep.route === 'go' && !opts.keepGo) ep.enabled = false
  }
  await ask({ kind: 'saveEndpoints', plan })
  const ccEndpointId = (await ask({ kind: 'read' })).endpointPlan.endpoints.find(e => e.providerRef === 'commandcode')!.id

  const restart = async (whileStopped?: () => void | Promise<void>) => {
    await client.fiber.dispose()
    await flash.dispose()
    await whileStopped?.()
    flash = await host.ctx.plugin(Flash)
    client = new Context()
    ask = await ownerRpc(host, client, sid)
  }

  const waitForCreditHit = async (count: number, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (creditHits.length < count) {
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timed out waiting for ${count} credit hit(s), got ${creditHits.length}`)
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, Math.min(left, 50))
        hitWaiters.push(() => { clearTimeout(t); resolve() })
      })
    }
  }

  return {
    host, sid, ccEndpointId, initialKey, ccChats, creditHits,
    get ask() { return ask },
    setBehavior: (b: CreditsBehavior) => { behavior = b },
    setKeyBehavior: (k: string, b: CreditsBehavior) => { byKey[k] = b },
    releaseHeld: () => { for (const r of heldResolvers.splice(0)) r() },
    waitForCreditHit,
    restart,
  }
}

describe('0.6.6 · 重启冷启动 spent 持久化防漏（Command Code 防误扣充值）', () => {
  it.each([
    ['无重置日期（/subscriptions 404 + /summary 500）', false],
    ['有月重置日期（currentPeriodEnd 在 20 天后）', true],
  ] as const)('Command Code 耗尽(%s) → 重启 → 首读未返回前连发 3 笔，0 请求发往 Command Code', async (_label, dated) => {
    const env = await setupCommandCodeHost()
    env.setBehavior({ kind: 'exhausted', ...(dated ? { withPeriodEnd: Date.now() + 20 * 86_400_000 } : {}) })
    await env.ask({ kind: 'refresh' })

    const beforeView = await env.ask({ kind: 'read' })
    expect(beforeView.endpoints.find(e => e.id === env.ccEndpointId)?.status?.kind).toBe('quota')

    // 重启后挂起首读（模拟首读尚未返回前直接发 3 条消息，且未先打开面板）
    env.setBehavior({ kind: 'hold' })
    await env.restart()
    env.ccChats.length = 0

    for (const msg of ['msg-1', 'msg-2', 'msg-3']) {
      await sendLogical(env.host.ctx, env.sid, msg, 120)
    }
    env.releaseHeld()
    expect(env.ccChats, '重启后首读回来之前绝不得向已耗尽 Command Code 发请求').toEqual([])

    // lines.json 必须记录最小未过期 spent，且零密钥/零正文。
    const rawText = readFileSync(STATE_LINES(env.host.home), 'utf8')
    expect(rawText).not.toContain(env.initialKey)
    const saved = JSON.parse(rawText) as { version: number; lines: Record<string, { limit: number; spent?: { back?: number; until?: number } }> }
    expect(saved.version).toBe(1)
    expect(Object.keys(saved).sort()).toEqual(['lines', 'version'])
    expect(saved.lines[env.ccEndpointId]?.spent).toBeDefined()
  })

  it('Go 同时开着且原对话曾用 Command Code：Command Code 耗尽 → 重启 → 首读前直接转 Go，0 笔发往 Command Code', async () => {
    const env = await setupCommandCodeHost({ keepGo: true })
    // 先让会话在 Command Code 成功 1 轮，保存 replayState 以在重启后真实触发原账号亲和
    env.setBehavior({ kind: 'ok', monthly: 10 })
    await env.ask({ kind: 'refresh' })
    const ccRoute = (await env.ask({ kind: 'read' })).endpointPlan.endpoints.find(e => e.id === env.ccEndpointId)!.route
    await env.ask({ kind: 'pick', value: ccRoute })
    const warm = await sendLogical(env.host.ctx, env.sid, 'seed cc home', 2000)
    expect(warm.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const replayState = (warm.last as { replayState?: unknown } | undefined)?.replayState
    expect(replayState).toBeDefined()
    expect(env.ccChats).toHaveLength(1)
    await env.ask({ kind: 'pick', value: 'auto' })

    // 套餐归零（仍有充值 50）
    env.setBehavior({ kind: 'exhausted' })
    await env.ask({ kind: 'refresh' })
    expect((await env.ask({ kind: 'read' })).endpoints.find(e => e.id === env.ccEndpointId)?.status?.kind).toBe('quota')

    // 重启并挂起 Command Code 首读，带着原对话历史直接发消息：立刻转 Go，0 笔发往 Command Code
    env.setBehavior({ kind: 'hold' })
    await env.restart()
    env.ccChats.length = 0
    env.host.requests.length = 0

    const prior = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed cc home' }] }),
      { role: 'assistant', id: 'm-cc-1', source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState }, content: [{ type: 'text', text: 'CC-REPLY' }] },
    ]
    const res = await sendLogical(env.host.ctx, env.sid, 'after restart with go enabled', 2000, prior)
    env.releaseHeld()
    expect(env.ccChats, '原账号为已耗尽 Command Code 时，重启后首笔不得误打 Command Code').toEqual([])
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(env.host.requests.length).toBeGreaterThanOrEqual(1)
  })

  it('Command Code 耗尽 → 重启 → /credits 持续返回 503：连发 3 笔仍 0 请求发往 Command Code', async () => {
    const env = await setupCommandCodeHost()
    env.setBehavior({ kind: 'exhausted', withPeriodEnd: Date.now() + 10 * 86_400_000 })
    await env.ask({ kind: 'refresh' })

    env.setBehavior({ kind: 'status', status: 503 })
    await env.restart()
    env.ccChats.length = 0
    env.creditHits.length = 0

    for (const msg of ['503-1', '503-2', '503-3']) {
      await sendLogical(env.host.ctx, env.sid, msg, 300)
    }
    expect(env.ccChats, '重启后 /credits 持续 503 绝不得放行已耗尽 Command Code').toEqual([])

    // 即使面板刷新触发 503，也必须保持 spent 隔离
    await env.ask({ kind: 'refresh' })
    expect(env.creditHits.length).toBeGreaterThanOrEqual(1)
    expect((await env.ask({ kind: 'read' })).endpoints.find(e => e.id === env.ccEndpointId)?.status?.kind).toBe('quota')
  })

  it.each([
    ['无重置日期（until）· 离线升级/重置', false, false],
    ['有月重置日期（+20d）· 离线升级/重置', true, false],
    ['有月重置日期（+20d）· 离线换密钥', true, true],
  ] as const)('严防误伤(%s)：重启后不开面板直发首条消息，额度读回 eligible:true 立刻恢复可用并清除 lines.json 中的 spent', async (_label, dated, swapKey) => {
    const env = await setupCommandCodeHost()
    const freshKey = keyOf('offline-fresh-3')
    env.setKeyBehavior(env.initialKey, { kind: 'exhausted', ...(dated ? { withPeriodEnd: Date.now() + 20 * 86_400_000 } : {}) })
    env.setKeyBehavior(freshKey, { kind: 'ok', monthly: 45 })
    await env.ask({ kind: 'refresh' })
    const before = JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]?.spent as { back?: number; until?: number } | undefined
    expect(before).toBeDefined()
    if (dated) expect(before?.back).toBeTypeOf('number')
    else expect(before?.until).toBeTypeOf('number')

    if (!swapKey) env.setKeyBehavior(env.initialKey, { kind: 'ok', monthly: 30 })
    await env.restart(swapKey ? () => env.host.changeCredential(CC_KEY_ENV, freshKey) : undefined)
    env.ccChats.length = 0

    // 未打开面板直接发送首条消息：无论有无未来重置日期，都等待首读返回 eligible:true 并一次成功
    const res = await sendLogical(env.host.ctx, env.sid, 'recovered quota message', 2000)
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(env.ccChats).toEqual([{ auth: `Bearer ${swapKey ? freshKey : env.initialKey}`, model: CC_MODEL }])
    const after = JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')) as { lines: Record<string, { spent?: unknown }> }
    expect(after.lines[env.ccEndpointId]?.spent, '额度恢复后必须立刻清除持久化 spent').toBeUndefined()
  })

  it.each([
    ['无重置日期（until）', false],
    ['有月重置日期（+15d）', true],
  ] as const)('P2-1 竞态锁(%s)：旧密钥 read() 在途时换密钥，丢弃陈旧耗尽读数且不抢在 recheck 前误拒排队消息', async (_label, dated) => {
    const env = await setupCommandCodeHost()
    const freshKey = keyOf('race-fresh-4')
    const periodEnd = Date.now() + 15 * 86_400_000
    env.setKeyBehavior(env.initialKey, { kind: 'exhausted', ...(dated ? { withPeriodEnd: periodEnd } : {}) })
    env.setKeyBehavior(freshKey, { kind: 'ok', monthly: 45 })
    await env.ask({ kind: 'refresh' })

    // 重启后挂起旧密钥首读，使发出的首条消息在旧密钥 read() 在途期间进入排队等待
    env.setKeyBehavior(env.initialKey, { kind: 'hold', ...(dated ? { withPeriodEnd: periodEnd } : {}) })
    await env.restart()
    env.ccChats.length = 0
    env.creditHits.length = 0

    const queued = sendLogical(env.host.ctx, env.sid, 'queued during in-flight old-key read', 2500)
    await env.waitForCreditHit(1)
    expect(env.creditHits[0]?.auth).toBe(`Bearer ${env.initialKey}`)

    // 旧密钥 read() 尚未返回前替换密钥（触发 invalidateProviders），再放行旧密钥陈旧耗尽响应
    env.host.changeCredential(CC_KEY_ENV, freshKey)
    env.releaseHeld()

    // 排队消息不得被旧密钥读数误拒，必须等待新密钥 read() 返回 eligible:true 后一次成功
    const res = await queued
    expect(res.last, '旧密钥在途读数绝不得抢在新密钥 recheck 前误拒排队消息').toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(env.ccChats).toEqual([{ auth: `Bearer ${freshKey}`, model: CC_MODEL }])
    expect(env.creditHits.some(h => h.auth === `Bearer ${freshKey}`)).toBe(true)
    expect(JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]?.spent).toBeUndefined()
  })

  it('严防误伤：更换密钥或删除重建后立刻清除持久化 spent 并恢复可用', async () => {
    const env = await setupCommandCodeHost()
    const freshKey = keyOf('fresh-2')
    env.setKeyBehavior(env.initialKey, { kind: 'exhausted', withPeriodEnd: Date.now() + 15 * 86_400_000 })
    env.setKeyBehavior(freshKey, { kind: 'ok', monthly: 40 })
    await env.ask({ kind: 'refresh' })
    expect(JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]?.spent).toBeDefined()

    // 1) 重启后仍在耗尽态，随后更换密钥：立刻探测新密钥并清除持久化 spent
    await env.restart()
    env.ccChats.length = 0
    env.host.changeCredential(CC_KEY_ENV, freshKey)

    const afterKey = await sendLogical(env.host.ctx, env.sid, 'after key replacement', 2000)
    expect(afterKey.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(env.ccChats).toEqual([{ auth: `Bearer ${freshKey}`, model: CC_MODEL }])
    expect(JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]?.spent).toBeUndefined()

    // 2) 再次耗尽后删除绑定并重新加入：旧 spent 立即清空，不传染新绑定
    env.setKeyBehavior(freshKey, { kind: 'exhausted' })
    await env.ask({ kind: 'refresh' })
    expect(JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]?.spent).toBeDefined()
    await env.ask({ kind: 'changePlan', change: { remove: [env.ccEndpointId], seen: ['commandcode'] } })
    // 删掉以后只留换密钥的时刻（上面第 1 步换过），用完的记录不留。
    expect(JSON.parse(readFileSync(STATE_LINES(env.host.home), 'utf8')).lines[env.ccEndpointId]).toEqual({ rekeyed: expect.any(Number) })

    env.setKeyBehavior(freshKey, { kind: 'ok', monthly: 50 })
    await env.ask({ kind: 'changePlan', change: { addProvider: 'commandcode' } })
    const readded = await sendLogical(env.host.ctx, env.sid, 'after remove and re-add', 2000)
    expect(readded.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })
})

describe('0.6.6 · 过期重置周期、损坏文件与 0.6.1 向后兼容（Lines 单元锁）', () => {
  const ccProfile = {
    api: 'openai-completions' as const,
    baseURL: CC_BASE,
    apiKeyEnv: CC_KEY_ENV,
    models: [{ id: CC_MODEL }],
  }
  const makePlan = (): EndpointPlan => ({
    revision: 1,
    groups: [{ id: 'cc-g1', route: 'commandcode', label: 'Command Code', limit: 2 }],
    endpoints: [{ id: 'cc-1', route: 'commandcode', group: 'cc-g1', label: 'Command Code', limit: 2, enabled: true, providerRef: 'commandcode' }],
  })
  const makeTarget = () => ({ route: 'commandcode', provider: 'commandcode', model: CC_MODEL, baseURL: CC_BASE })

  it('back 已过且进入正常新周期：重启不再卡死，首次成功读额后立即可用并清盘', async () => {
    const T0 = Date.UTC(2026, 11, 26, 10, 0, 0)
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const dir = tempDir()
    const file = join(dir, 'lines.json')
    const registry = createChannelRegistry(() => ({ commandcode: ccProfile }))
    const store = memStore(makePlan())
    let eligible = false
    const check = async (): Promise<LiveBinding> => ({
      ...makeTarget(), account: 'cc-acct', checkedAt: Date.now(), eligible,
      ...(eligible ? {} : {
        reason: 'INSUFFICIENT_CREDITS',
        windows: [{ key: 'monthly', percent: 100, status: 'rate-limited', resetsAt: new Date(T0 + 2 * 3_600_000).toISOString() }],
      }),
    })

    const run1 = new Lines({ store, registry, target: makeTarget, check, file })
    await run1.refresh()
    const crashSnapshot = readFileSync(file, 'utf8')
    expect(JSON.parse(crashSnapshot).lines['cc-1'].spent).toEqual({ back: T0 + 2 * 3_600_000 })
    run1.dispose()

    // 模拟崩溃残留过期 back，并在 3 小时后（新周期已开始）重启
    writeFileSync(file, crashSnapshot)
    vi.setSystemTime(T0 + 3 * 3_600_000)
    eligible = true

    const run2 = new Lines({ store, registry, target: makeTarget, check, file })
    try {
      expect(run2.view('s').endpoints.find(e => e.id === 'cc-1')?.status?.kind).not.toBe('quota')
      await run2.refresh()
      const seat = await run2.acquire('s', new AbortController().signal, undefined, undefined, { noQuotaWait: true })
      expect(seat.endpointId).toBe('cc-1')
      expect(seat.admit()).toBe(true)
      seat.finish({ state: 'ok' })
    } finally {
      run2.dispose()
    }
  })

  it('0.6.1 风格旧解析器可忽略新增可选 spent 字段；损坏/非法 spent 字段安全忽略不阻塞启动', async () => {
    const T0 = Date.UTC(2026, 11, 26, 12, 0, 0)
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const dir = tempDir()
    const file = join(dir, 'lines.json')
    const registry = createChannelRegistry(() => ({ commandcode: ccProfile }))
    const store = memStore(makePlan())
    const check = async (): Promise<LiveBinding> => ({
      ...makeTarget(), account: 'cc-acct', checkedAt: Date.now(), eligible: false, reason: 'INSUFFICIENT_CREDITS',
      windows: [{ key: 'monthly', percent: 100, status: 'rate-limited', resetsAt: new Date(T0 + 5 * 3_600_000).toISOString() }],
    })

    const run = new Lines({ store, registry, target: makeTarget, check, file })
    await run.refresh()
    run.dispose()

    // 模拟 0.6.1/0.6.5 解析逻辑：只读 version===1 及每条线的 limit/score/scoreAt，完全忽略额外可选字段
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      version: unknown; lines?: Record<string, { limit?: unknown; score?: unknown; scoreAt?: unknown }>
    }
    expect(raw.version).toBe(1)
    const legacyParsed = Object.fromEntries(Object.entries(raw.lines ?? {}).map(([id, row]) => [id, {
      limit: typeof row.limit === 'number' && Number.isFinite(row.limit) ? Math.round(row.limit) : 2,
      ...(typeof row.score === 'number' && Number.isFinite(row.score) ? { score: row.score } : {}),
    }]))
    expect(legacyParsed['cc-1']).toEqual({ limit: 2 })

    // 各种损坏 / 非法 lines.json 均不得阻塞启动
    const malformed = [
      '{truncated',
      JSON.stringify({ version: 1, lines: { 'cc-1': { limit: 2, spent: 'bad' } } }),
      JSON.stringify({ version: 1, lines: { 'cc-1': { limit: 2, spent: null } } }),
      JSON.stringify({ version: 1, lines: { 'cc-1': { limit: 2, spent: { back: 'not-a-number', until: -1 } } } }),
      JSON.stringify({ version: 1, lines: { 'cc-1': { limit: 2, spent: {} } } }),
    ]
    for (const body of malformed) {
      writeFileSync(file, body)
      const recovered = new Lines({
        store, registry, target: makeTarget,
        check: async () => ({ ...makeTarget(), account: 'cc-acct', checkedAt: Date.now(), eligible: true }),
        file,
      })
      try {
        const seat = await recovered.acquire('s', new AbortController().signal, undefined, undefined, { noQuotaWait: true })
        expect(seat.endpointId).toBe('cc-1')
        seat.finish({ state: 'cancelled' })
      } finally {
        recovered.dispose()
      }
    }
  })

  it('开机时设置库正被占用：解锁后账号重新出现，仍记得已用完，读到新余量前一笔不发；存下的记录只用这一次', async () => {
    const T0 = Date.UTC(2026, 11, 26, 14, 0, 0), back = T0 + 3 * 86_400_000
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const file = join(tempDir(), 'lines.json')
    writeFileSync(file, JSON.stringify({ version: 1, lines: { 'cc-1': { limit: 1, spent: { back } } } }))
    const full = memStore(makePlan()), empty: EndpointPlan = { revision: 1, groups: [], endpoints: [] }
    let locked = true, plan: EndpointPlan | undefined
    const store: EndpointStore = { read: () => locked ? structuredClone(empty) : plan ?? full.read(), save: next => full.save(next), get unreadable() { return locked } }
    const kind = () => lines.view('s').endpoints.find(e => e.id === 'cc-1')?.status?.kind
    const lines = new Lines({ store, registry: createChannelRegistry(() => ({ commandcode: ccProfile })), target: makeTarget, check: () => new Promise<LiveBinding>(() => {}), file })
    try {
      expect(kind()).toBeUndefined()
      lines.reload() // 还占着：记录不能在这时候用掉
      locked = false
      lines.reload()
      expect(kind()).toBe('quota')
      await expect(lines.acquire('s', new AbortController().signal, undefined, undefined, { noQuotaWait: true })).rejects.toBeDefined()
      // 之后删掉再加回来的是新账号，不再套用开机那份记录。
      plan = empty; lines.reload()
      plan = undefined; lines.reload()
      expect(kind()).not.toBe('quota')
    } finally {
      lines.dispose()
    }
  })
  it('P2-1 单元锁：编辑无关供应商遇 503 仍保留 spent.back 不降级为 until；在途旧密钥 401 丢弃不污染新密钥', async () => {
    const T0 = Date.UTC(2026, 11, 26, 14, 0, 0)
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const dir = tempDir()
    const file = join(dir, 'lines.json')
    const otherProfile = { api: 'openai-completions' as const, baseURL: 'https://other.example/v1', apiKeyEnv: 'OTHER_KEY', models: [{ id: CC_MODEL }] }
    const registry = createChannelRegistry(() => ({ commandcode: ccProfile, otherA: otherProfile, otherB: otherProfile }))
    const resetAt = T0 + 20 * 86_400_000
    const twoLinePlan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'cc-g1', route: 'commandcode', label: 'Command Code', limit: 2 },
        { id: 'other-g1', route: 'otherA', label: 'Other', limit: 2 },
      ],
      endpoints: [
        { id: 'cc-1', route: 'commandcode', group: 'cc-g1', label: 'Command Code', limit: 2, enabled: true, providerRef: 'commandcode' },
        { id: 'other-1', route: 'otherA', group: 'other-g1', label: 'Other', limit: 2, enabled: true, providerRef: 'otherA' },
      ],
    }
    const store = memStore(twoLinePlan)
    const targetOf = (ep: EndpointPlan['endpoints'][number]) => ep.id === 'cc-1'
      ? makeTarget()
      : { route: ep.route, provider: ep.providerRef ?? ep.route, model: CC_MODEL, baseURL: 'https://other.example/v1' }

    let mode: 'exhausted' | '503' | 'hold401' | 'ok' = 'exhausted'
    let rejectHold: ((e: Error) => void) | undefined
    let ccChecks = 0
    const check = async (ep: EndpointPlan['endpoints'][number]): Promise<LiveBinding> => {
      if (ep.id !== 'cc-1') return { ...targetOf(ep), account: 'other-acct', checkedAt: Date.now(), eligible: true }
      ccChecks++
      if (mode === '503') throw new Error('SERVICE_HTTP_503')
      if (mode === 'hold401') return new Promise<LiveBinding>((_r, reject) => { rejectHold = reject })
      if (mode === 'ok') return { ...makeTarget(), account: 'cc-acct', checkedAt: Date.now(), eligible: true }
      return {
        ...makeTarget(), account: 'cc-acct', checkedAt: Date.now(), eligible: false, reason: 'INSUFFICIENT_CREDITS',
        windows: [{ key: 'monthly', percent: 100, status: 'rate-limited', resetsAt: new Date(resetAt).toISOString() }],
      }
    }

    // 1) 编辑无关供应商触发 invalidateProviders() 且 cc-1 恰逢 503：cc-1 保留 spent.back，再落盘仍为 { back: resetAt } 而非 { until }
    const run = new Lines({ store, registry, target: targetOf, check, file })
    try {
      await run.refresh()
      expect(JSON.parse(readFileSync(file, 'utf8')).lines['cc-1'].spent).toEqual({ back: resetAt })

      mode = '503'
      run.invalidateProviders()
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      expect(run.view('s').endpoints.find(e => e.id === 'cc-1')?.retryAtMs).toBe(T0 + 7 * 86_400_000)
      // 换绑无关端点 other-1 触发 save(state, 'lines')，验证磁盘上 cc-1 的 { back: resetAt } 未被降级为 { until }
      const nextPlan = run.endpointPlan()
      nextPlan.endpoints.find(e => e.id === 'other-1')!.providerRef = 'otherB'
      run.save(nextPlan)
      expect(JSON.parse(readFileSync(file, 'utf8')).lines['cc-1'].spent).toEqual({ back: resetAt })
    } finally {
      run.dispose()
    }

    // 2) 单订阅 cc-1 冷启动遇旧密钥 401 在途期间换新密钥：丢弃旧 401（不置 paused='auth'），立刻探测新密钥并放行排队请求
    mode = 'hold401'
    ccChecks = 0
    const singleStore = memStore(makePlan())
    const run2 = new Lines({ store: singleStore, registry, target: makeTarget, check, file })
    try {
      const seatP = run2.acquire('s', new AbortController().signal)
      expect(ccChecks).toBe(1)
      expect(rejectHold).toBeDefined()

      mode = 'ok'
      run2.invalidateProviders()
      rejectHold!(new Error('SERVICE_HTTP_401'))

      const seat = await seatP
      expect(seat.endpointId).toBe('cc-1')
      expect(run2.view('s').endpoints.find(e => e.id === 'cc-1')?.status?.kind).not.toBe('key')
      expect(ccChecks).toBe(2)
      seat.finish({ state: 'ok' })
      expect(JSON.parse(readFileSync(file, 'utf8')).lines['cc-1'].spent).toBeUndefined()
    } finally {
      run2.dispose()
    }
  })
})
