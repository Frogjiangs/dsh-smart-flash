/** Wave 0 第一把锁 · 黑盒安全与防误扣费底线不变量（INV-04 / INV-05 / INV-06）。
 *
 * 100% 离线假时钟 / fetch 桩 / 环回桩，不触碰日用 DSH，不发真实外网请求，不含真实密钥字面量。
 * 在 0.4.70 基线上暴露真实安全与误扣费漏洞的考题必先红（Wave 1 修复后须全绿）；已有底线护栏作为回归绿锁保留。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type GenerateOptions, type LlmFailure, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { ACCOUNT_PROVIDER, ACCOUNT_URL } from '../../../subscription/account-line.ts'
import {
  createChannelRegistry, customBaseURL, discoverChannels, OFFICIAL_BALANCE_ROUTE,
  type ChannelDescriptor, type ChannelRegistry, type QuotaKind, type StoredProviderProfile,
} from '../../../subscription/channels.ts'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding } from '../../../subscription/contracts.ts'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { redactSecrets, safeFailure } from '../../../subscription/failures.ts'
import { hideKeys } from '../../../subscription/hide-keys.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { createLive } from '../../../subscription/live-state.ts'
import { createSubscriptionReader, subscriptionProfile, subscriptionStatus, type Profile } from '../../../subscription/native.mjs'
import { safeCode, safeId, safeText } from '../../../subscription/run-log.ts'
import { hideSecrets } from '../../../subscription/secret-shape.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { seedLegacyPaygState } from '../audit/atk25/_adapter.ts'
import { host as nativeHost, iso, json, network, T0, useClock, type Reply } from '../native-usage/fixture.ts'
import { FakeExtensionRegistry, MessagesDouble, messagesText } from '../official-balance/messages-double.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

// Runtime-constructed non-real test tokens so static secret scanners never see credential literals.
const fakeToken = (tag: string, suffix = '9f8e7d6c5b4a3210'): string => [tag, 'offline', suffix].join('-')
const MONDAY_PEAK_UTC = Date.UTC(2026, 11, 21, 2, 0, 0) // Mon 02:00 UTC -> Go 2x peak, official 1x
const DS_BASE = 'https://api.deepseek.com/v1'
const DS_BALANCE_URL = 'https://api.deepseek.com/user/balance'
const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const NONE: ReadonlySet<string> = new Set()

type Closable = { close(): Promise<void> }
const closables: Closable[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const item of closables.splice(0).reverse()) await item.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// ------------------------------------------------------------------ shared helpers

function lineNow(over: Partial<LineNow> & Pick<LineNow, 'id' | 'route'>): LineNow {
  return {
    group: `${over.route}-g1`,
    groupAt: 0,
    paid: over.route === OFFICIAL_BALANCE_ROUTE,
    on: true,
    at: { provider: over.id, model: 'deepseek-v4.1-flash' },
    busy: 0,
    limit: 2,
    restUntil: 0,
    strikes: 0,
    reading: false,
    sees: true,
    window: 128_000,
    ...over,
  }
}

function askOf(now: number, over: Partial<Ask> = {}): Ask {
  return {
    rank: 0,
    aux: false,
    primary: true,
    compare: false,
    pay: 'auto',
    image: false,
    reads: false,
    exclude: NONE,
    avoid: NONE,
    pick: 'auto',
    since: now,
    asked: now,
    limit: { seat: now + 120_000, quota: 0, undated: false },
    ...over,
  }
}

const DEFAULT_RULE: Rule = {
  mode: 'balance',
  weights: {},
  order: [],
  counts: {},
  attendedMs: 120_000,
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

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  const feed = {
    taken: 0,
    push(update: unknown) { buffer.push(update); notify() },
    end() { done = true; notify() },
    async *stream(signal: AbortSignal): AsyncIterable<unknown> {
      const onAbort = () => notify()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (true) {
          if (buffer.length > 0) { feed.taken++; yield buffer.shift(); continue }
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
  return feed
}

class FakeAccount extends Service {
  readonly feed = stateFeed()
  constructor(ctx: Context, signedIn = true) {
    super(ctx, 'deepseekAccount')
    if (signedIn) this.feed.push({ state: { status: 'credential-stored' } })
  }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(): Promise<unknown> {
    return Promise.resolve({ status: 'ready', value: [{ currency: 'CNY', balance: '50.00' }], bonusWallets: [] })
  }
}

async function waitUntil<T>(check: () => Promise<T | undefined> | T | undefined, what: string, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const val = await check()
      if (val !== undefined) return val
    } catch (err) { last = err }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timeout waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`)
}

async function sendOnceLogical(
  ctx: Context,
  sessionId: string,
  text: string,
  options: { purpose?: string; model?: string; timeoutMs?: number } = {},
) {
  const chunks: StreamChunk[] = []
  try {
    const prepared = await ctx.llm.prepareCall({
      provider: LIVE_PROVIDER,
      model: options.model ?? LIVE_MODEL,
      maxTokens: 64,
    })
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('offline request timeout')), options.timeoutMs ?? 2000)
    timer.unref?.()
    try {
      for await (const chunk of prepared.stream({
        ...prepared.config,
        sessionId: SessionId(sessionId),
        signal: ac.signal,
        ...(options.purpose === undefined ? {} : { purpose: options.purpose as never }),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })],
      })) chunks.push(chunk)
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { chunks, error, last: chunks.at(-1) }
  }
  return { chunks, error: undefined, last: chunks.at(-1) }
}

// ------------------------------------------------------------------ INV-04

describe('INV-04 · 付费溢出闭合不变量', () => {
  it('INV-04.1 [基线保护] 峰时 2× 破粘性切线绝不切到 billing !== subscription（官方 1× / 按量）', () => {
    expect(doubleNow('go', MONDAY_PEAK_UTC)).toBe(true)
    expect(doubleNow(OFFICIAL_BALANCE_ROUTE, MONDAY_PEAK_UTC)).toBe(false)

    const go1 = lineNow({ id: 'go-1', route: 'go', group: 'go-g1', groupAt: 0, limit: 2, busy: 0 })
    const go2 = lineNow({ id: 'go-2', route: 'go', group: 'go-g2', groupAt: 1, limit: 2, busy: 0 })
    const official = lineNow({ id: 'deepseek-api-1', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', groupAt: 2, paid: true, limit: 4, busy: 0 })

    // 1) 粘性会话绑在 2× 峰时 go-1，官方 1× 空闲：不得破粘性切往付费
    const stickyFree = choose(
      askOf(MONDAY_PEAK_UTC, { account: { id: 'go-1', provider: 'go-1', model: 'deepseek-v4.1-flash' }, reads: true }),
      [go1, official],
      DEFAULT_RULE,
      MONDAY_PEAK_UTC,
    )
    expect(stickyFree.kind).toBe('take')
    if (stickyFree.kind === 'take') expect(stickyFree.line.paid).toBe(false)

    // 2) 粘性 go-1 已满且超等时破粘性，订阅 go-2（同处 2× 峰时）与官方 1× 均空闲：必须落在订阅集内
    const go1Busy = lineNow({ ...go1, busy: 2 })
    const stickyBroken = choose(
      askOf(MONDAY_PEAK_UTC, {
        account: { id: 'go-1', provider: 'go-1', model: 'deepseek-v4.1-flash' },
        reads: true,
        since: MONDAY_PEAK_UTC - 120_000,
        asked: MONDAY_PEAK_UTC - 120_000,
      }),
      [go1Busy, go2, official],
      DEFAULT_RULE,
      MONDAY_PEAK_UTC,
    )
    expect(stickyBroken.kind).toBe('take')
    if (stickyBroken.kind === 'take') {
      expect(stickyBroken.line.paid).toBe(false)
      expect(stickyBroken.line.id).toBe('go-2')
    }

    // 3) 峰时 2× 下的新后台任务（rank=2）：只有 2× 订阅 go-1 与 1× 官方，绝不因避峰溢向付费
    const freshTask = choose(
      askOf(MONDAY_PEAK_UTC, { rank: 2, primary: false, pay: 'auto' }),
      [go1, official],
      DEFAULT_RULE,
      MONDAY_PEAK_UTC,
    )
    expect(freshTask.kind).toBe('take')
    if (freshTask.kind === 'take') expect(freshTask.line.paid).toBe(false)
  })

  it('INV-04.2a [先红] 降载/末席留位在有健康订阅空闲时绝不把流量挤入官方付费', () => {
    const now = MONDAY_PEAK_UTC
    // 0.4.70 choose.ts:218,242：健康订阅 go-1 仍有 1 空位（busy=1/limit=2），lastSeat 返回 'paid' 导致后台任务直落官方付费
    const goOneLeft = lineNow({ id: 'go-1', route: 'go', group: 'go-g1', groupAt: 0, limit: 2, busy: 1 })
    const official = lineNow({
      id: 'deepseek-api-1', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', groupAt: 1,
      paid: true, limit: 4, busy: 0, window: 1_048_576,
    })
    const bgDecision = choose(
      askOf(now, { rank: 2, primary: false, pay: 'auto' }),
      [goOneLeft, official],
      DEFAULT_RULE,
      now,
    )
    expect(
      bgDecision.kind === 'take' && bgDecision.line.paid,
      '健康订阅尚有空槽时，留位/降载必须闭合于订阅（等待或走订阅），绝不可直接挤入官方付费',
    ).toBe(false)
  })

  it('INV-04.2b [先红] 长上下文过滤不得因已耗尽订阅而丢弃健康空闲订阅并挤入官方付费', () => {
    const now = MONDAY_PEAK_UTC
    // 0.4.70 choose.ts:194：able() 忽略 spent，因耗尽的 ollama-1(262k) 非 paid 而丢弃健康空闲 go-1(128k)，直接扣官方付费
    const goHealthy = lineNow({ id: 'go-1', route: 'go', group: 'go-g1', groupAt: 0, limit: 2, busy: 0, window: 128_000 })
    const ollamaSpent = lineNow({
      id: 'ollama-1', route: 'ollama', group: 'ollama-g1', groupAt: 1, limit: 3, busy: 0,
      window: 262_144, spent: { back: now + 3_600_000, look: now + 3_600_000 },
    })
    const official = lineNow({
      id: 'deepseek-api-1', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', groupAt: 2,
      paid: true, limit: 4, busy: 0, window: 1_048_576,
    })
    const longDecision = choose(
      askOf(now, { rank: 0, primary: true, pay: 'auto', minContext: 200_000 }),
      [goHealthy, ollamaSpent, official],
      DEFAULT_RULE,
      now,
    )
    expect(
      longDecision.kind === 'take' && longDecision.line.paid,
      '存在健康空闲订阅时，不得因已耗尽订阅窗口较大而丢弃健康订阅并溢入官方付费',
    ).toBe(false)
  })

  it('INV-04.3 [先红] observeWait 绝不成为绕过 subscriptionOnly 的付费通行证', async () => {
    const dsKeyEnv = 'INV04_DS_KEY'
    const dsKeyVal = fakeToken('inv04-ds')
    const counters = { keyChat: 0, balance: 0 }

    const host = await hostFixture(call => textReply(call.body.model, 'SUB-REPLY'), {
      providers: {
        deepseek: {
          apiKeyEnv: dsKeyEnv,
          api: 'openai-completions',
          baseURL: DS_BASE,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { [dsKeyEnv]: dsKeyVal },
    })
    let client: Context | undefined
    let flash: { dispose(): Promise<void> } | undefined
    closables.push({
      async close() {
        try { await client?.fiber.dispose() } catch { /* ignore */ }
        try { await flash?.dispose() } catch { /* ignore */ }
        await host.close()
      },
    })

    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      if (req.method === 'POST' && req.url === `${DS_BASE}/chat/completions`) {
        counters.keyChat++
        const body = await req.json() as { model?: string }
        return textReply(body.model ?? 'deepseek-flash', 'PAID-BYPASS-REPLY')
      }
      return innerFetch(input, init)
    })

    flash = await host.ctx.plugin(Flash)
    const ownerSid = 'inv04-owner-session'
    const t3Sid = 't3-inv04-observe-wait'
    await host.create(ownerSid)
    await host.create(t3Sid)

    client = new Context()
    const ask = await ownerRpc(host, client, ownerSid)
    const plan = (await ask({ kind: 'read' })).endpointPlan
    for (const ep of plan.endpoints) if (ep.route === 'go' || ep.route === 'ollama') ep.enabled = false
    await ask({ kind: 'saveEndpoints', plan })
    await ask({ kind: 'setOfficial', on: true })
    await waitUntil(async () => {
      const v = await ask({ kind: 'read' })
      return v.endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)?.state === 'ready' ? v : undefined
    }, 'official key line ready')

    const service = host.ctx.get('smartFlashSubscriptions')!
    const stopDispatch = service.observeDispatch!(t3Sid, () => {}, { subscriptionOnly: true })
    const stopWait = service.observeWait!(t3Sid, () => {})
    try {
      const res = await sendOnceLogical(host.ctx, t3Sid, 'offline t3 step with observeWait')
      expect(counters.keyChat, '注册 observeWait 绝不可反转 subscriptionOnly 放行官方付费').toBe(0)
      expect(res.last).not.toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    } finally {
      stopWait()
      stopDispatch()
    }
  })

  it('INV-04.4 [先红] 删除/变更 DeepSeek API Key 时绝不静默切扣登录钱包', async () => {
    const dsKeyEnv = 'INV04_SWITCH_DS_KEY'
    const dsKeyVal = fakeToken('inv04-switch')
    const counters = { keyChat: 0, messages: 0, balance: 0 }

    const host = await hostFixture(call => textReply(call.body.model, 'SUB-REPLY'), {
      providers: {
        deepseek: {
          apiKeyEnv: dsKeyEnv,
          api: 'openai-completions',
          baseURL: DS_BASE,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { [dsKeyEnv]: dsKeyVal },
    })
    let client: Context | undefined
    let flash: { dispose(): Promise<void> } | undefined
    closables.push({
      async close() {
        try { await client?.fiber.dispose() } catch { /* ignore */ }
        try { await flash?.dispose() } catch { /* ignore */ }
        await host.close()
      },
    })

    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === MESSAGES_URL) {
        counters.messages++
        return messagesText('WALLET-SILENT-CHARGE')
      }
      if (req.method === 'GET' && req.url === DS_BALANCE_URL) {
        counters.balance++
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      if (req.method === 'POST' && req.url === `${DS_BASE}/chat/completions`) {
        counters.keyChat++
        const body = await req.json() as { model?: string }
        return textReply(body.model ?? 'deepseek-flash', 'KEY-REPLY')
      }
      return innerFetch(input, init)
    })

    await host.ctx.plugin(FakeExtensionRegistry)
    const account = new FakeAccount(host.ctx, true)
    const double = new MessagesDouble({ ctx: host.ctx })
    host.ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    flash = await host.ctx.plugin(Flash)
    await waitUntil(() => (account.feed.taken >= 1 ? true : undefined), 'signed-in account state')

    const sid = 'inv04-wallet-switch-session'
    await host.create(sid)
    client = new Context()
    const ask = await ownerRpc(host, client, sid)
    const plan = (await ask({ kind: 'read' })).endpointPlan
    for (const ep of plan.endpoints) if (ep.route === 'go' || ep.route === 'ollama') ep.enabled = false
    await ask({ kind: 'saveEndpoints', plan })
    await ask({ kind: 'setOfficial', on: true })
    await waitUntil(async () => {
      const v = await ask({ kind: 'read' })
      return v.endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)?.state === 'ready' ? v : undefined
    }, 'official line ready on API key')

    // 第 1 轮确认原本扣的是 API Key
    const first = await sendOnceLogical(host.ctx, sid, 'turn 1 billed to api key')
    expect(first.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(counters.keyChat).toBe(1)
    expect(counters.messages).toBe(0)

    // 用户删除 DeepSeek API Key 供应商（意图停用 API Key 扣费）
    delete host.providers()['deepseek']
    host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 2)

    // 第 2 轮（不同消息文本避免 paid-steps 去重）：绝不可静默切换到登录钱包扣费！
    await sendOnceLogical(host.ctx, sid, 'turn 2 after deleting deepseek api key')
    expect(counters.messages, '删除 DeepSeek API Key 后绝不可静默切扣登录钱包').toBe(0)
    expect(double.requests).toHaveLength(0)
  })
})

// ------------------------------------------------------------------ INV-05

describe('INV-05 · 自定义未知供应商默认 payg 六锁 + 403/5xx 保留 spent', () => {
  const deepInfraProfile: StoredProviderProfile = {
    displayName: 'DeepInfra PAYG',
    api: 'openai-completions',
    baseURL: 'https://api.deepinfra.com/v1/openai',
    apiKeyEnv: 'FIXTURE_DEEPINFRA',
    models: [
      { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', contextWindow: 128_000, maxTokens: 65_536 },
      { id: 'glm-5.3', contextWindow: 128_000, maxTokens: 65_536 },
    ],
  }
  const openRouterProfile: StoredProviderProfile = {
    displayName: 'OpenRouter PAYG',
    api: 'openai-completions',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'FIXTURE_OPENROUTER',
    models: [{ id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
  }

  it('INV-05.1 [先红] 未知兼容商（DeepInfra/OpenRouter）发现与加入后，billing 不得硬编码为 subscription', () => {
    const rows: Record<string, StoredProviderProfile> = {
      deepinfra: deepInfraProfile,
      openrouter: openRouterProfile,
    }
    const registry = createChannelRegistry(() => rows)
    const discovered = discoverChannels(rows, registry)

    const summary = (['deepinfra', 'openrouter'] as const).map(id => {
      const ch = registry.get(id)
      const disc = discovered.find(d => d.providerId === id)
      expect(ch, `${id} channel exists`).toBeDefined()
      expect(disc?.status, `${id} must never auto-enroll`).not.toBe('auto-enrolled')
      expect(disc?.billing, `${id} discovered billing must not be subscription`).not.toBe('subscription')
      return { id, billing: ch?.billing }
    })
    // 0.4.70 channels.ts:359 对 DeepInfra 和 OpenRouter 均硬编码 billing: 'subscription' -> 必先红！
    expect(summary, '未知兼容商注册后绝不得硬编码为 subscription，须默认 payg').toEqual([
      { id: 'deepinfra', billing: 'payg' },
      { id: 'openrouter', billing: 'payg' },
    ])
  })

  it('INV-05.2 旧版已加入的未知按量商拒绝重开（禁 aux / 禁 T3 / 峰时不抢订阅单）', async () => {
    vi.useFakeTimers({ now: MONDAY_PEAK_UTC, toFake: ['Date'] })
    expect(doubleNow('go', Date.now())).toBe(true)

    const diKey = fakeToken('inv05-di')
    const diPosts: { url: string; model: string }[] = []

    const host = await hostFixture(call => textReply(call.body.model, 'GO-SUB-REPLY'), {
      mutable: true,
      providers: { deepinfra: structuredClone(deepInfraProfile) } as never,
      credentials: { FIXTURE_DEEPINFRA: diKey },
    })
    let client: Context | undefined
    let flash: { dispose(): Promise<void> } | undefined
    closables.push({
      async close() {
        try { await client?.fiber.dispose() } catch { /* ignore */ }
        try { await flash?.dispose() } catch { /* ignore */ }
        await host.close()
      },
    })

    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === 'https://api.deepinfra.com/v1/openai/chat/completions') {
        const body = await req.json() as { model: string }
        diPosts.push({ url: req.url, model: body.model })
        return textReply(body.model, 'DEEPINFRA-PAYG-REPLY')
      }
      return innerFetch(input, init)
    })

    seedLegacyPaygState(host.home, { thirdPartyApproved: ['deepinfra'] })
    flash = await host.ctx.plugin(Flash)
    const ownerSid = 'inv05-owner-session'
    const t3Sid = 't3-inv05-payg-guard'
    const t3PeakSid = 't3-inv05-peak-guard'
    await host.create(ownerSid)
    await host.create(t3Sid)
    await host.create(t3PeakSid)
    client = new Context()
    const ask = await ownerRpc(host, client, ownerSid)

    // 旧版已加入的 DeepInfra 仍在名单中。关闭内置订阅，确认不能重新启用。
    const initial = (await ask({ kind: 'read' })).endpointPlan
    for (const ep of initial.endpoints) ep.enabled = false
    await ask({ kind: 'saveEndpoints', plan: initial })

    await expect(ask({ kind: 'changePlan', change: { addProvider: 'deepinfra' } })).rejects.toThrow(/不支持第三方按量/)
    await expect(ask({ kind: 'changePlan', change: { key: 'deepinfra-1', set: { enabled: true } } })).rejects.toThrow(/不支持第三方按量/)
    const joined = await ask({ kind: 'read' })
    expect(joined.endpointPlan.endpoints.find(e => e.providerRef === 'deepinfra')).toMatchObject({ enabled: false, paidApproved: false })
    const joinedBilling = joined.channels.find(c => c.id === 'deepinfra')?.billing

    // 锁 1：辅助请求（compaction）绝不落到未知按量商
    const beforeAux = diPosts.length
    await sendOnceLogical(host.ctx, ownerSid, 'offline compaction on unknown payg', { purpose: 'compaction', timeoutMs: 800 })
    const auxPosts = diPosts.length - beforeAux

    // 锁 2：T3 会话绝不落到未知按量商
    const beforeT3 = diPosts.length
    await sendOnceLogical(host.ctx, t3Sid, 'offline t3 step on unknown payg', { timeoutMs: 800 })
    const t3Posts = diPosts.length - beforeT3

    // 锁 3：打开健康订阅 Go（虽处 2× 峰时），新任务仍须优先走订阅 Go，绝不被未知按量商 1× 抢单
    const withGo = (await ask({ kind: 'read' })).endpointPlan
    for (const ep of withGo.endpoints) if (ep.route === 'go') ep.enabled = true
    await ask({ kind: 'saveEndpoints', plan: withGo })
    const beforePeak = diPosts.length
    await sendOnceLogical(host.ctx, t3PeakSid, 'offline peak task prefers subscription', { timeoutMs: 1500 })
    const peakOverridePosts = diPosts.length - beforePeak

    expect(
      { billing: joinedBilling, auxPosts, t3Posts, peakOverridePosts },
      '未知自定义商加入后不得以 subscription 穿透 aux / T3 / 峰时优先订阅防线',
    ).toEqual({ billing: 'payg', auxPosts: 0, t3Posts: 0, peakOverridePosts: 0 })
  })

  it.each([
    ['command-code', 'https://api.commandcode.ai/provider/v1', 'https://api.commandcode.ai/alpha/billing/credits'],
    ['synthetic', 'https://api.synthetic.new/openai/v1', 'https://api.synthetic.new/v2/quotas'],
  ] as const)(
    'INV-05.3 [先红] %s 额度查询遇 HTTP 403/429/500/503 返回未知时，不得清空旧已耗尽 line.spent 复活耗尽号',
    async (kind, baseURL, quotaUrl) => {
      useClock(T0)
      const resetAt = T0 + 3_600_000
      const token = fakeToken(`inv05-${kind}`)
      const profile: Profile = {
        apiKeyEnv: 'INV05_QUOTA_KEY',
        api: 'openai-completions',
        baseURL,
        models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }],
      }
      const rows = { customline: profile }
      const registry = createChannelRegistry(() => rows)
      const ctx = Object.assign(nativeHost({ INV05_QUOTA_KEY: { value: token } }).ctx, { on: vi.fn() })
      const reader = createSubscriptionReader(ctx, registry)
      const binding = subscriptionProfile('customline', 'customline', profile, registry)

      const exhaustedBody = kind === 'command-code'
        ? { credits: { monthlyCredits: 0 }, windowLimits: { fiveHour: { used: 14, cap: 14, exceeded: true, resetAt } } }
        : { subscription: { requests: 135, limit: 135, renewsAt: iso(resetAt) } }

      const extraRoutes: Record<string, Reply | Reply[]> = kind === 'command-code'
        ? {
          'https://api.commandcode.ai/alpha/billing/subscriptions': json({}, 404),
          'https://api.commandcode.ai/alpha/usage/summary': json({}, 404),
        }
        : {}

      const resurrected: { status: number; viewKind: string | undefined; acquired: boolean }[] = []
      for (const errStatus of [403, 429, 500, 503] as const) {
        network({
          ...extraRoutes,
          [quotaUrl]: [json(exhaustedBody, 200), json({ error: `HTTP ${errStatus}` }, errStatus)],
        })
        const plan: EndpointPlan = {
          revision: 1,
          groups: [{ id: 'custom-g1', route: 'customline', label: 'Custom', limit: 2 }],
          endpoints: [{ id: 'custom-1', route: 'customline', group: 'custom-g1', label: 'Custom 1', limit: 2, enabled: true, providerRef: 'customline' }],
        }
        const lines = new Lines({
          store: memStore(plan),
          registry,
          target: () => ({ route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL }),
          check: async (_ep, signal): Promise<LiveBinding> => {
            const status = await reader.read(binding, profile, signal)
            return {
              route: binding.route,
              provider: binding.ref,
              model: binding.model,
              baseURL: binding.baseURL,
              account: status.account,
              checkedAt: Date.now(),
              eligible: status.eligible,
              ...(status.reason ? { reason: status.reason } : {}),
              ...(status.quotaUnknown ? { quotaUnknown: true } : {}),
              ...(status.windows ? { windows: status.windows } : {}),
            }
          },
        })
        try {
          // 1) 首查确认耗尽：应进入 quota 耗尽态
          await lines.refresh()
          const afterExhaust = lines.view('inv05-spent-sid').endpoints.find(e => e.id === 'custom-1')
          expect(afterExhaust?.status?.kind, `${kind} 首查应标记耗尽`).toBe('quota')

          // 2) 下一次查额遭遇 403/429/500/503（native.mjs:201 返回 quotaUnknown:true -> line-health.ts:196 清空 spent）：
          await lines.refresh()
          const afterTransient = lines.view('inv05-spent-sid').endpoints.find(e => e.id === 'custom-1')
          let acquired = false
          try {
            const seat = await lines.acquire('inv05-spent-sid', new AbortController().signal, undefined, undefined, { noQuotaWait: true })
            acquired = true
            seat.finish({ state: 'unsent' })
          } catch {
            acquired = false
          }
          if (afterTransient?.status?.kind !== 'quota' || acquired) {
            resurrected.push({ status: errStatus, viewKind: afterTransient?.status?.kind, acquired })
          }
        } finally {
          lines.dispose()
        }
      }

      expect(
        resurrected,
        `${kind} 查额遇 HTTP 403/429/500/503 时必须保留旧已耗尽 spent，不得复活耗尽号`,
      ).toEqual([])
    },
  )
})

// ------------------------------------------------------------------ INV-06

describe('INV-06 · 未知 QuotaKind 零泄密 + 禁明文 http/SSRF + 统一脱敏', () => {
  it('INV-06.1 [先红] native.mjs 收到未知 QuotaKind 时绝不得向 ollama.com 发起带凭据请求', async () => {
    useClock(T0)
    const token = fakeToken('inv06-unknown-quota')
    const net = network({}) // 所有未预期请求均被拦截记录，绝不触网

    const futureChannel: ChannelDescriptor = {
      id: 'acme-future',
      name: 'Acme Future',
      shortName: 'Acme',
      defaultProvider: 'acme-future',
      match: {
        providerIds: ['acme-future'],
        baseURLs: ['https://api.acme-cloud.example/v1'],
        apis: ['openai-completions'],
        allowBuiltinBare: false,
      },
      modelIds: ['deepseek-v4.1-flash-1214'],
      approvedBaseURLs: ['https://api.acme-cloud.example/v1'],
      quota: 'acme-future-quota' as QuotaKind,
      billing: 'subscription',
      defaultLimit: 2,
      limitSource: 'default',
      safetyLimit: 10_000,
    }
    const registry: ChannelRegistry = {
      list: () => [futureChannel],
      get: id => (id === 'acme-future' ? futureChannel : undefined),
      matchProvider: id => (id === 'acme-future' ? futureChannel : undefined),
      coreIds: () => [],
    }
    const profile: Profile = {
      apiKeyEnv: 'INV06_ACME_KEY',
      api: 'openai-completions',
      baseURL: 'https://api.acme-cloud.example/v1',
      models: [{ id: 'deepseek-v4.1-flash-1214' }],
    }
    const binding = subscriptionProfile('acme-future', 'acme-future', profile, registry)
    const { ctx } = nativeHost({ INV06_ACME_KEY: { value: token } })

    try {
      await subscriptionStatus(ctx, binding, profile, new AbortController().signal, registry)
    } catch {
      // fail-closed 抛错或安全降级为 quotaUnknown 均合法；唯一红线是绝不向 ollama.com 发带凭据请求
    }

    const ollamaHits = net.calls.filter(c => {
      try { return new URL(c.url).hostname.toLowerCase().endsWith('ollama.com') } catch { return false }
    })
    expect(ollamaHits, '未知 QuotaKind 绝不得将请求路由到 ollama.com').toEqual([])
    expect(net.sent(), '未知 QuotaKind 绝不得把第三方凭据携带发往外部主机').not.toContain(token)
  })

  it('INV-06.2 [先红] 自定义商 http:// 明文或内网/元数据 IP（非显式本地开关）必须拒绝携带 Bearer 外发', async () => {
    useClock(T0)
    const token = fakeToken('inv06-ssrf')
    const net = network({})

    // 对照 sanity：合法公网 HTTPS 入口仍应允许解析
    expect(customBaseURL('https://api.deepinfra.com/v1/openai')).toBe('https://api.deepinfra.com/v1/openai')

    const forbiddenUrls = [
      'http://api.deepinfra.com/v1/openai',
      'http://evil.commandcode.ai:8443/v1',
      'http://169.254.169.254/latest',
      'https://169.254.169.254/v1',
      'http://127.0.0.1:18080/v1',
      'http://localhost:11434/v1',
      'http://[::1]:8080/v1',
      'http://10.0.0.5:8000/v1',
      'https://192.168.1.10/v1',
    ]

    const acceptedByParser: string[] = []
    const acceptedByDiscovery: string[] = []
    for (const url of forbiddenUrls) {
      if (customBaseURL(url) !== undefined) acceptedByParser.push(url)
      const row: StoredProviderProfile = {
        api: 'openai-completions',
        baseURL: url,
        apiKeyEnv: 'INV06_SSRF_KEY',
        models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }],
      }
      const reg = createChannelRegistry(() => ({ bad: row }))
      const disc = discoverChannels({ bad: row }, reg).find(d => d.providerId === 'bad')
      if (disc?.status === 'opt-in-required' || disc?.status === 'auto-enrolled') acceptedByDiscovery.push(url)
    }

    // 端到端防带 Bearer 外发验证：明文 http://evil.commandcode.ai:8443/v1 与环回 http://127.0.0.1:18080/v1
    const { ctx } = nativeHost({ INV06_SSRF_KEY: { value: token } })
    for (const evilUrl of ['http://evil.commandcode.ai:8443/v1', 'http://127.0.0.1:18080/v1']) {
      const evilProfile: Profile = {
        api: 'openai-completions',
        baseURL: evilUrl,
        apiKeyEnv: 'INV06_SSRF_KEY',
        models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }],
      }
      const evilReg = createChannelRegistry(() => ({ evil: evilProfile }))
      try {
        const target = subscriptionProfile('evil', 'evil', evilProfile, evilReg)
        await subscriptionStatus(ctx, target, evilProfile, new AbortController().signal, evilReg)
      } catch {
        // 预期在发出 fetch 之前即被拦截
      }
    }

    const leakedBearerUrls = net.calls.filter(c => (c.headers.authorization ?? '').includes(token)).map(c => c.url)
    expect(
      { acceptedByParser, acceptedByDiscovery, leakedBearerUrls },
      '明文 http:// 与内网/元数据/环回地址（非显式本地开关）必须全部拒绝且零 Bearer 外发',
    ).toEqual({ acceptedByParser: [], acceptedByDiscovery: [], leakedBearerUrls: [] })
  })

  it('INV-06.3a [先红] x-api-key 等鉴权头禁止作为自定义头注入', () => {
    const headerSecret = ['hdr', 'secret', '9a8b7c6d5e4f3210'].join('-')
    const allowedHeaders: string[] = []
    for (const forbiddenHeader of ['x-api-key', 'X-API-KEY', 'api-key', 'x-auth-token'] as const) {
      const profile: Profile = {
        api: 'openai-completions',
        baseURL: 'https://api.deepinfra.com/v1/openai',
        apiKeyEnv: 'INV06_HDR_KEY',
        models: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214' }],
        headers: { [forbiddenHeader]: headerSecret },
      }
      const reg = createChannelRegistry(() => ({ customhdr: profile }))
      let profileAccepted = false
      try {
        subscriptionProfile('customhdr', 'customhdr', profile, reg)
        profileAccepted = true
      } catch {
        profileAccepted = false
      }
      if (reg.get('customhdr') !== undefined || profileAccepted) allowedHeaders.push(forbiddenHeader)
    }
    expect(allowedHeaders, '禁止自定义头包含 x-api-key / api-key / x-auth-token 等鉴权头').toEqual([])
  })

  it('INV-06.3b [先红] x-api-key 与鉴权头不得明文透传进错误、脱敏管道与日志', async () => {
    const headerSecret = ['hdr', 'secret', '9a8b7c6d5e4f3210'].join('-')
    const authTokenSecret = ['tok', 'aB3cD4eF5gH6iJ7kL8mN9'].join('')
    const leaks: string[] = []

    // 1) 基础文本脱敏与运行日志（x-api-key 含数字字母形态：回归保护锁）
    const plainLine = `upstream rejected header x-api-key: ${headerSecret}`
    if (redactSecrets(plainLine).includes(headerSecret)) leaks.push('redactSecrets:x-api-key')
    if (hideSecrets(plainLine).includes(headerSecret)) leaks.push('hideSecrets:x-api-key')
    if ((safeText(plainLine, 200) ?? '').includes(headerSecret)) leaks.push('runLog.safeText:x-api-key')
    if ((safeId(headerSecret) ?? '').includes(headerSecret)) leaks.push('runLog.safeId:x-api-key')
    if ((safeCode(headerSecret) ?? '').includes(headerSecret)) leaks.push('runLog.safeCode:x-api-key')

    // 2) 扩展鉴权头形态：Authorization: Token / ApiKey 绝不得明文透传（0.4.70 secret-shape.ts:26 漏脱敏）
    for (const scheme of ['Token', 'ApiKey'] as const) {
      const raw = `HTTP 401 Authorization: ${scheme} ${authTokenSecret} rejected`
      if (redactSecrets(raw).includes(authTokenSecret)) leaks.push(`redactSecrets:Authorization:${scheme}`)
      if (hideSecrets(raw).includes(authTokenSecret)) leaks.push(`hideSecrets:Authorization:${scheme}`)
      const cleaned = safeFailure({ code: 'AUTH', status: 401, message: raw })
      if (JSON.stringify(cleaned).includes(authTokenSecret)) leaks.push(`safeFailure:Authorization:${scheme}`)
    }

    // 3) LlmFailure 携带未知扩展字段（如 SDK 附带 headers['x-api-key']）：经 safeFailure 与 hideKeys 后绝不得明文透传
    //    （0.4.70 failures.ts:477 `{ ...rest }` 原样透传）
    const leakyFailure = {
      code: 'UPSTREAM_ERROR',
      status: 502,
      message: `bad gateway echoing x-api-key: ${headerSecret}`,
      headers: { 'x-api-key': headerSecret },
      rawBody: `{"x-api-key":"${headerSecret}"}`,
    } as unknown as LlmFailure

    const safeOut = safeFailure(leakyFailure, [headerSecret])
    if (JSON.stringify(safeOut).includes(headerSecret)) leaks.push('safeFailure:extra-fields:x-api-key')

    const fakeCtx = {
      on: vi.fn(),
      settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: {} } }] },
      credentials: { resolve: async () => undefined },
    } as unknown as Context
    const live = createLive(fakeCtx, createChannelRegistry(), undefined)
    const hidden = hideKeys(live, async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: leakyFailure } } as StreamChunk
    })
    const outer = {
      provider: LIVE_PROVIDER,
      model: LIVE_MODEL,
      messages: [],
      signal: new AbortController().signal,
      sessionId: SessionId('inv06-hide-keys'),
    } as unknown as GenerateOptions
    const emitted: StreamChunk[] = []
    for await (const chunk of hidden.redacted(outer)) emitted.push(chunk)
    if (JSON.stringify(emitted).includes(headerSecret)) leaks.push('hideKeys.redacted:extra-fields:x-api-key')

    expect(leaks, '所有错误、脱敏管道与运行日志均不得明文透传 x-api-key 与鉴权头').toEqual([])
  })
})
