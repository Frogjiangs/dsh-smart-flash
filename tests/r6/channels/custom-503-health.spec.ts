/** 0.6.6 · 观察 A + 观察 B 统一回归测试：
 * - 观察 A：Command Code / Synthetic 健康线遇 503/429/500/断网时经 host-providers -> line-health 保留上次有效读数与 checkedAt，
 *   准确置 readFailed/stale/lastAttemptAt（与 Go/Ollama 读失败语义完全一致），lostAt()/backOn()/reach() 均准确，
 *   同时保持添加新账号 verified:false + 断网提示；
 * - 观察 B：belowThreshold 耗尽线（无窗口，includedUsd=2 及 includedUsd=0.5）遇 503/断网/超时/403 保持 spent 且保持
 *   status:{kind:'quota'}，绝不误显 floor（剩不到 $1），同时保持 Ollama <$1 真 floor 零退步。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { runAccountCommand } from '../../../subscription/accounts.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { monthlyAllowanceOf } from '../../../subscription/allowance.ts'
import type { LiveBinding, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { invalidateProviders, read, refresh, verify } from '../../../subscription/line-health.ts'
import { Lines, type LinesDeps } from '../../../subscription/lines.ts'
import { WAIT, lostAt, type Line, type LinesState } from '../../../subscription/lines-state.ts'
import { createSubscriptionReader, subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { statusOf } from '../../../subscription/panel-view.ts'
import { T0, host as nativeHost, iso, json, network, useClock, type Reply } from '../native-usage/fixture.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const CC_CREDITS = 'https://api.commandcode.ai/alpha/billing/credits'
const CC_SUBS = 'https://api.commandcode.ai/alpha/billing/subscriptions'
const CC_SUMMARY = 'https://api.commandcode.ai/alpha/usage/summary'
const SYN_BASE = 'https://api.synthetic.new/openai/v1'
const SYN_QUOTAS = 'https://api.synthetic.new/v2/quotas'
const CC_MODEL = 'deepseek/deepseek-v4.1-flash'
const SYN_MODEL = 'hf:deepseek-ai/DeepSeek-V4.1-Flash'
const FIVE_HOUR = { used: 2.17, cap: 14, exceeded: false, resetAt: 0 }
const WEEKLY = { used: 13.91, cap: 35, exceeded: false, resetAt: 0 }
const UNTIL = T0 + 20 * 86_400_000

type Host = Awaited<ReturnType<typeof hostFixture>>
const opened: Host[] = []

afterEach(async () => {
  for (const h of opened.splice(0).reverse()) await h.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function customProfile(baseURL: string, model: string): Profile {
  return { baseURL, api: 'openai-completions', apiKeyEnv: 'FIXTURE_CUSTOM_503', models: [{ id: model }] }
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

function makeDirect(kind: 'command-code' | 'synthetic') {
  const baseURL = kind === 'command-code' ? CC_BASE : SYN_BASE
  const model = kind === 'command-code' ? CC_MODEL : SYN_MODEL
  const row = customProfile(baseURL, model)
  const registry = createChannelRegistry(() => ({ [kind]: row }))
  const ctx = Object.assign(nativeHost({ FIXTURE_CUSTOM_503: { value: 'offline-custom-503-key' } }).ctx, { on: vi.fn() })
  const reader = createSubscriptionReader(ctx, registry)
  const binding = subscriptionProfile(kind, kind, row, registry)
  const check = async (_ep: unknown, signal: AbortSignal): Promise<LiveBinding> => {
    const st = await reader.read(binding, row, signal)
    return {
      route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL,
      account: st.account, checkedAt: Date.now(), eligible: st.eligible,
      ...(st.reason ? { reason: st.reason } : {}),
      ...(st.quotaUnknown ? { quotaUnknown: true } : {}),
      ...(st.transientError ? { transientError: true } : {}),
      ...(st.windows ? { windows: st.windows } : {}),
      ...(st.includedUsd === undefined ? {} : { includedUsd: st.includedUsd }),
      ...(st.allowanceUsd === undefined ? {} : { allowanceUsd: st.allowanceUsd }),
    }
  }
  const makeLine = (): Line => ({
    ep: { id: `${kind}-1`, label: kind, route: kind, group: `${kind}-g1`, limit: 2, enabled: true, providerRef: kind },
    others: new Map(), slots: { busy: 0, admitted: 0 }, open: new Set(), limit: 2,
    restUntil: 0, strikes: 0, samples: 0, speedAt: 0, decAt: 0, readAt: 0,
  })
  const makeState = (line: Line, customCheck?: LinesDeps['check']): LinesState => ({
    current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
    queue: [], lines: new Map([[line.ep.id, line]]),
    d: { check: customCheck ?? (check as LinesDeps['check']), registry },
    wake: vi.fn(), changed: vi.fn(), lifts: 0,
  }) as unknown as LinesState
  return { row, registry, reader, binding, check, makeLine, makeState }
}

async function rpc(host: Host, id: string, command: unknown) {
  return host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId: id, command },
  }) as Promise<Record<string, unknown>>
}

describe('观察 A · 健康自定义线遇 503 / 断网保留 prevMeter、置 readFailed 并对齐 Go/Ollama 语义', () => {
  it.each([
    ['503', json({ error: 'unavailable' }, 503), 'SERVICE_HTTP_503', false],
    ['429', json({ error: 'too many' }, 429), 'SERVICE_HTTP_429', false],
    ['500', json({ error: 'internal' }, 500), 'SERVICE_HTTP_500', false],
    ['断网', new TypeError('fetch failed'), 'QUOTA_UNAVAILABLE', true],
  ] as [string, Reply, string, boolean][])(
    'Command Code 健康线遇 %s：保留 3 窗口与 includedUsd/checkedAt，置 readFailed+stale，silent/lostAt 与 Go/Ollama 一致',
    async (_label, failReply, expectedReason, expectLostFinite) => {
      useClock(T0)
      network({
        [CC_CREDITS]: [
          json({ credits: { monthlyCredits: 26.6 }, windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } }),
          failReply,
          json({ credits: { monthlyCredits: 25.2 }, windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } }),
        ],
        [CC_SUBS]: json({ subscriptions: [{ status: 'active', planId: 'goat', currentPeriodEnd: iso(UNTIL) }] }),
        [CC_SUMMARY]: json({ totalCost: 43.4 }),
      })
      const { makeLine, makeState } = makeDirect('command-code')
      const line = makeLine(), state = makeState(line)

      await read(state, line)
      expect(line.meter).toMatchObject({ eligible: true, checkedAt: T0, includedUsd: 26.6, allowanceUsd: 70 })
      expect(line.meter?.windows).toHaveLength(3)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'ok' })

      // 推进时钟后遇瞬时故障，模拟前置静默
      const tFail = T0 + 30_000
      vi.setSystemTime(tFail)
      line.silent = true
      await read(state, line)

      expect(line.spent).toBeUndefined()
      expect(line.meter).toMatchObject({
        eligible: true,
        checkedAt: T0,
        includedUsd: 26.6,
        allowanceUsd: 70,
        reason: expectedReason,
        readFailed: true,
        stale: true,
        lastAttemptAt: tFail,
      })
      expect(line.meter?.quotaUnknown).toBeUndefined()
      expect(line.meter?.windows).toHaveLength(3)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, tFail)).toEqual({ kind: 'unread' })
      // 保留有效窗口，balance 配速分不归空
      expect(monthlyAllowanceOf(line.meter, tFail)?.remainPct).toBeCloseTo(38)
      // HTTP 响应证明网络未断（清 silent，防 5s 追问），真断网保留 silent 使 lostAt 有限
      expect(Number.isFinite(lostAt(line))).toBe(expectLostFinite)
      if (expectLostFinite) expect(lostAt(line)).toBe(tFail)

      // 恢复正常后清除 readFailed/stale 并回到 ok
      const tRecover = tFail + 5_000
      vi.setSystemTime(tRecover)
      await read(state, line)
      expect(line.meter?.readFailed).toBeUndefined()
      expect(line.meter?.stale).toBeUndefined()
      expect(line.meter?.includedUsd).toBe(25.2)
      expect(line.meter?.checkedAt).toBe(tRecover)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, tRecover)).toEqual({ kind: 'ok' })
    },
  )

  it.each(['command-code', 'synthetic'] as const)('%s 断网与 503 时 reach() 严格返回 false；断网恢复时 backOn() 立即解除退避并派单', async kind => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    const { registry, binding, check } = makeDirect(kind)
    const mainUrl = kind === 'command-code' ? CC_CREDITS : SYN_QUOTAS
    let mode: 'ok' | 'offline' | '503' = 'ok'
    const okBody = kind === 'command-code'
      ? { credits: { monthlyCredits: 26.6 }, windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } }
      : { subscription: { requests: 12, limit: 135, renewsAt: iso(UNTIL) } }
    network({
      ...(kind === 'command-code' ? {
        [CC_SUBS]: json({ subscriptions: [{ status: 'active', planId: 'goat', currentPeriodEnd: iso(UNTIL) }] }),
        [CC_SUMMARY]: json({ totalCost: 43.4 }),
      } : {}),
      [mainUrl]: () => {
        if (mode === 'offline') throw new TypeError('fetch failed')
        if (mode === '503') return json({ error: 'busy' }, 503).response()
        return json(okBody).response()
      },
    })

    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: `${kind}-g1`, route: kind, label: kind, limit: 2 }],
      endpoints: [{ id: `${kind}-1`, route: kind, group: `${kind}-g1`, label: kind, limit: 2, enabled: true, providerRef: kind }],
    }
    const lines = new Lines({
      store: memStore(plan),
      registry,
      target: () => ({ route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL }),
      check: check as LinesDeps['check'],
    })
    try {
      // 1) 首查正常：reach() 为 true
      expect(await lines.reach(`${kind}-1`)).toBe(true)

      // 2) 遇 503：reach() 必须返回 false
      mode = '503'
      expect(await lines.reach(`${kind}-1`)).toBe(false)

      // 3) 遇断网：reach() 必须返回 false
      mode = 'offline'
      expect(await lines.reach(`${kind}-1`)).toBe(false)

      // 4) 连续 5 次断网发送拒收 -> 退避升至 32s 且 silent=true；此时有等待请求
      vi.spyOn(Math, 'random').mockReturnValue(0.5)
      mode = 'ok'
      expect(await lines.reach(`${kind}-1`)).toBe(true)
      mode = 'offline'
      for (const wait of [0, 2_500, 4_500, 8_500, 16_500]) {
        const seatP = lines.acquire('s-backon', new AbortController().signal, undefined, undefined, { unattended: true })
        await vi.advanceTimersByTimeAsync(wait)
        ;(await seatP).finish({ state: 'refused', reason: 'connect' })
      }
      // 此时线路正在 32s 退避中，队列里新请求被挂起
      await vi.advanceTimersByTimeAsync(1_000)
      let got = 0
      const waiting = lines.acquire('s-backon', new AbortController().signal, undefined, undefined, { unattended: true })
        .then(seat => { got++; seat.finish({ state: 'ok' }) }, () => {})
      await vi.advanceTimersByTimeAsync(500)
      expect(got).toBe(0)

      // 网络恢复：尚余 ~30s 退避，但 5s 断网快探自动触发 read() -> backOn() 立即解除退避并派单！
      mode = 'ok'
      await vi.advanceTimersByTimeAsync(5_500)
      expect(got).toBe(1)
      await waiting
    } finally {
      lines.dispose()
    }
  })

  it.each(['command-code', 'synthetic'] as const)('真实宿主端到端：%s 经 host-providers.ts 透传 transientError，健康线遇 503/断网保留旧读数且状态为 unread', async kind => {
    const baseURL = kind === 'command-code' ? CC_BASE : SYN_BASE
    const model = kind === 'command-code' ? CC_MODEL : SYN_MODEL
    const origin = new URL(baseURL).origin
    const row = { api: 'openai-completions', baseURL, apiKeyEnv: 'FIXTURE_HOST_503', models: [{ id: model }] }
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { [kind]: row } as never,
      credentials: { FIXTURE_HOST_503: 'offline-host-503-key' },
    })
    opened.push(host)

    let mode: 'ok' | '503' | 'offline' = 'ok'
    const upstream = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (new URL(req.url).origin !== origin) return upstream(req)
      if (req.url.endsWith('/subscriptions')) {
        return mode === 'ok'
          ? Response.json({ subscriptions: [{ status: 'active', planId: 'goat', currentPeriodEnd: iso(Date.now() + 20 * 86_400_000) }] })
          : Response.json({}, { status: 404 })
      }
      if (req.url.endsWith('/summary')) {
        return mode === 'ok' ? Response.json({ totalCost: 43.4 }) : Response.json({}, { status: 404 })
      }
      if (mode === 'offline') throw new TypeError('fetch failed')
      if (mode === '503') return new Response('service unavailable', { status: 503 })
      return kind === 'command-code'
        ? Response.json({ credits: { monthlyCredits: 26.6 }, windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } })
        : Response.json({ subscription: { limit: 135, requests: 27, renewsAt: iso(Date.now() + 3_600_000) } })
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('host-503-s1')
    await rpc(host, 'host-503-s1', { kind: 'changePlan', change: { addProvider: kind } })

    const vOk = await rpc(host, 'host-503-s1', { kind: 'refresh' }) as unknown as LiveView
    const okMeter = vOk.meters[kind]!
    expect(okMeter.readFailed).toBeUndefined()
    expect(okMeter.windows?.length).toBe(kind === 'command-code' ? 3 : 1)
    if (kind === 'command-code') expect(okMeter.includedUsd).toBe(26.6)
    const okCheckedAt = okMeter.checkedAt

    for (const nextMode of ['503', 'offline'] as const) {
      mode = nextMode
      const vFail = await rpc(host, 'host-503-s1', { kind: 'refresh' }) as unknown as LiveView
      const failMeter = vFail.meters[kind]!
      const failEp = vFail.endpoints.find(e => e.route === kind)!
      expect(failMeter.readFailed).toBe(true)
      expect(failMeter.stale).toBe(true)
      expect(failMeter.quotaUnknown).toBeUndefined()
      expect(failMeter.checkedAt).toBe(okCheckedAt)
      expect(failMeter.windows?.length).toBe(kind === 'command-code' ? 3 : 1)
      if (kind === 'command-code') expect(failMeter.includedUsd).toBe(26.6)
      expect(failEp).toMatchObject({ enabled: true, state: 'ready', status: { kind: 'unread' } })
    }

    mode = 'ok'
    const vBack = await rpc(host, 'host-503-s1', { kind: 'refresh' }) as unknown as LiveView
    expect(vBack.meters[kind]?.readFailed).toBeUndefined()
    expect(vBack.endpoints.find(e => e.route === kind)?.status).toEqual({ kind: 'ok' })
  })
})

describe('观察 B · belowThreshold 耗尽线遇 503/断网/超时/403 保持 spent 且保持 quota，不误显 floor', () => {
  it.each([
    ['includedUsd=2 (高余额门槛耗尽)', 2],
    ['includedUsd=0.5 (低余额门槛耗尽)', 0.5],
  ] as const)('Command Code belowThreshold (%s) 遇 503/断网/超时/403/无 transientError 透传均保持 spent 且 status.kind=quota', async (_label, usd) => {
    useClock(T0)
    const { makeLine, makeState, check } = makeDirect('command-code')

    for (const [caseName, expectedReason, nextCheck] of [
      ['503 (transientError:true)', 'SERVICE_HTTP_503', async () => {
        network({ [CC_CREDITS]: json({ error: '503' }, 503), [CC_SUBS]: json({}, 404), [CC_SUMMARY]: json({}, 404) })
        return check(undefined, new AbortController().signal)
      }],
      ['断网 (transientError:true)', 'QUOTA_UNAVAILABLE', async () => {
        network({ [CC_CREDITS]: new TypeError('fetch failed'), [CC_SUBS]: json({}, 404), [CC_SUMMARY]: json({}, 404) })
        return check(undefined, new AbortController().signal)
      }],
      ['超时抛错 (.catch)', 'Timeout', async () => {
        throw Object.assign(new Error('Timeout'), { name: 'TimeoutError' })
      }],
      ['403 (quotaUnknown:true)', 'INSUFFICIENT_CREDITS', async () => {
        network({ [CC_CREDITS]: json({}, 403), [CC_SUBS]: json({}, 404), [CC_SUMMARY]: json({}, 404) })
        return check(undefined, new AbortController().signal)
      }],
      ['未透传 transientError 的 quotaUnknown + SERVICE_HTTP_503', 'SERVICE_HTTP_503', async () => ({
        route: 'command-code', provider: 'command-code', model: CC_MODEL, baseURL: CC_BASE, account: 'a1',
        checkedAt: Date.now(), eligible: false, quotaUnknown: true, reason: 'SERVICE_HTTP_503',
      })],
    ] as [string, string, () => Promise<LiveBinding>][]) {
      network({
        [CC_CREDITS]: json({ credits: { monthlyCredits: usd, belowThreshold: true } }),
        [CC_SUBS]: json({}, 404),
        [CC_SUMMARY]: json({}, 404),
      })
      const line = makeLine()
      let step = 0
      const state = makeState(line, async (_ep, sig) => (step++ === 0 ? check(_ep, sig) : nextCheck()))

      await read(state, line)
      expect(line.spent, `${caseName}: 首查须标 spent`).toBeDefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0), `${caseName}: 首查须为 quota`).toEqual({ kind: 'quota' })

      vi.setSystemTime(T0 + 15_000)
      await read(state, line)
      expect(line.spent, `${caseName}: 故障后绝不可清 spent (INV-05.3)`).toBeDefined()
      expect(line.meter?.reason, `${caseName}: 准确记录故障原因而不绑死 floor`).toBe(expectedReason)
      expect(line.meter?.includedUsd).toBe(usd)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0 + 15_000), `${caseName}: 绝不可误显 floor`).toEqual({ kind: 'quota' })
    }
  })

  it('对照：Ollama 真 <$1 保护线遇 503 仍保持 spent 且保持 status:{kind:"floor"}（零退步）', async () => {
    useClock(T0)
    const line: Line = {
      ep: { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      others: new Map(), slots: { busy: 0, admitted: 0 }, open: new Set(), limit: 3,
      restUntil: 0, strikes: 0, samples: 0, speedAt: 0, decAt: 0, readAt: 0,
    }
    let fail = false
    const state = {
      current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
      queue: [], lines: new Map([[line.ep.id, line]]),
      d: {
        check: async () => {
          if (fail) throw Error('SERVICE_HTTP_503')
          return {
            route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1',
            account: 'ol-1', checkedAt: Date.now(), eligible: false, includedUsd: 0.5, allowanceUsd: 20,
          }
        },
        registry: createChannelRegistry(() => ({})),
      },
      wake: vi.fn(),
    } as unknown as LinesState

    await read(state, line)
    expect(line.spent).toBeDefined()
    expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'floor' })

    fail = true
    vi.setSystemTime(T0 + 15_000)
    await read(state, line)
    expect(line.spent).toBeDefined()
    expect(line.meter?.readFailed).toBe(true)
    expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0 + 15_000)).toEqual({ kind: 'floor' })
  })

  it('对照：belowThreshold 耗尽线遇 401 仍按 READ_REFUSED 暂停为 key；spent 线 401 后遇 403 不残留旧 readFailed', async () => {
    useClock(T0)
    const { makeLine, makeState, check } = makeDirect('command-code')
    network({
      [CC_CREDITS]: [
        json({ credits: { monthlyCredits: 2, belowThreshold: true } }),
        json({}, 401),
        json({}, 403),
      ],
      [CC_SUBS]: json({}, 404),
      [CC_SUMMARY]: json({}, 404),
    })
    const line = makeLine(), state = makeState(line)

    await read(state, line)
    expect(line.spent).toBeDefined()

    // 401 仍暂停为 auth（status: key）
    await read(state, line)
    expect(line.paused).toBe('auth')
    expect(line.meter?.readFailed).toBe(true)
    expect(line.meter?.reason).toBe('SERVICE_HTTP_401')
    expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'key' })

    // 换密钥后清除 paused，查额遇 403 降级为 quotaUnknown：不残留旧 readFailed/SERVICE_HTTP_401，verify() 正常返回而非误抛 401
    line.paused = undefined
    const verified = await verify(state, line.ep.id)
    expect(verified.quotaUnknown).toBe(true)
    expect(verified.readFailed).toBeUndefined()
    expect(verified.reason).not.toBe('SERVICE_HTTP_401')
    expect(line.spent).toBeDefined()
  })

  it('transientError.reason 若夹带凭据片段，写入 line.meter 前须经脱敏', async () => {
    useClock(T0)
    const fakeSecret = ['sk', 'audit', 'transient503secret99'].join('-')
    const { makeLine, makeState } = makeDirect('command-code')
    const line = makeLine()
    const state = makeState(line, async () => ({
      route: 'command-code', provider: 'command-code', model: CC_MODEL, baseURL: CC_BASE, account: 'a1',
      checkedAt: Date.now(), eligible: false, quotaUnknown: true, transientError: true, reason: `upstream ${fakeSecret}`,
    }))
    await read(state, line)
    expect(line.meter?.readFailed).toBe(true)
    expect(line.meter?.reason).not.toContain(fakeSecret)
  })
})

describe('v2 回归 · P1-2 floor 解耦 / P3-1 verify 503 原因 / P2-1 过重置 403 状态一致', () => {
  it('P1-2: belowThreshold ($0.5) 耗尽线经 401->invalidateProviders->403、401->refresh+503、INVALID_CREDENTIAL/NOT_CONFIGURED 绝不误显 floor', async () => {
    useClock(T0)

    // 路径 1: belowThreshold($0.5) -> 401 -> invalidateProviders() -> 403
    {
      network({
        [CC_CREDITS]: [
          json({ credits: { monthlyCredits: 0.5, belowThreshold: true } }),
          json({}, 401),
          json({}, 403),
        ],
        [CC_SUBS]: json({}, 404),
        [CC_SUMMARY]: json({}, 404),
      })
      const { makeLine, makeState } = makeDirect('command-code')
      const line = makeLine(), state = makeState(line)

      await read(state, line)
      expect(line.spent).toBeDefined()
      expect(line.spent?.floor).toBeUndefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })

      await read(state, line)
      expect(line.paused).toBe('auth')
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'key' })

      invalidateProviders(state)
      expect(line.paused).toBeUndefined()
      expect(line.spent).toBeDefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })

      await read(state, line)
      expect(line.spent).toBeDefined()
      expect(line.meter?.reason).toBeUndefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })
    }

    // 路径 2: belowThreshold($0.5) -> 401 -> refresh() + 503
    {
      network({
        [CC_CREDITS]: [
          json({ credits: { monthlyCredits: 0.5, belowThreshold: true } }),
          json({}, 401),
          json({ error: '503' }, 503),
        ],
        [CC_SUBS]: json({}, 404),
        [CC_SUMMARY]: json({}, 404),
      })
      const { makeLine, makeState } = makeDirect('command-code')
      const line = makeLine(), state = makeState(line)
      await read(state, line)
      await read(state, line)
      expect(line.paused).toBe('auth')

      await refresh(state)
      expect(line.paused).toBeUndefined()
      expect(line.spent).toBeDefined()
      expect(line.meter?.reason).toBe('SERVICE_HTTP_503')
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })
    }

    // 路径 3: belowThreshold($0.5) -> INVALID_CREDENTIAL / NOT_CONFIGURED
    for (const errCode of ['INVALID_CREDENTIAL', 'NOT_CONFIGURED'] as const) {
      network({
        [CC_CREDITS]: json({ credits: { monthlyCredits: 0.5, belowThreshold: true } }),
        [CC_SUBS]: json({}, 404),
        [CC_SUMMARY]: json({}, 404),
      })
      const { makeLine, makeState, check } = makeDirect('command-code')
      const line = makeLine()
      let step = 0
      const state = makeState(line, async (ep, sig) => {
        if (step++ === 0) return check(ep, sig)
        throw Error(errCode)
      })
      await read(state, line)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })
      await read(state, line)
      expect(line.spent).toBeDefined()
      expect(line.meter?.reason).toBe(errCode)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })
    }
  })

  it('P1-2 对照：Ollama 真 <$1 保护线遇 503/429/断网/403/401/INVALID_CREDENTIAL 始终保持 floor，归零后切换为 quota', async () => {
    useClock(T0)
    const makeOllamaLine = (): Line => ({
      ep: { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      others: new Map(), slots: { busy: 0, admitted: 0 }, open: new Set(), limit: 3,
      restUntil: 0, strikes: 0, samples: 0, speedAt: 0, decAt: 0, readAt: 0,
    })

    for (const errCode of ['SERVICE_HTTP_503', 'SERVICE_HTTP_429', 'QUOTA_UNAVAILABLE', 'SERVICE_HTTP_403', 'SERVICE_HTTP_401', 'INVALID_CREDENTIAL'] as const) {
      const line = makeOllamaLine()
      let mode: 'floor' | 'fail' | 'zero' = 'floor'
      const state = {
        current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
        queue: [], lines: new Map([[line.ep.id, line]]), lifts: 0,
        d: {
          check: async () => {
            if (mode === 'fail') throw Error(errCode)
            return {
              route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1',
              account: 'ol-1', checkedAt: Date.now(), eligible: false, includedUsd: mode === 'zero' ? 0 : 0.5, allowanceUsd: 20,
            }
          },
          registry: createChannelRegistry(() => ({})),
        },
        wake: vi.fn(),
      } as unknown as LinesState

      await read(state, line)
      expect(line.spent?.floor, `${errCode}: 首查须标记 floor`).toBe(true)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'floor' })

      mode = 'fail'
      vi.setSystemTime(T0 + 15_000)
      await read(state, line)
      expect(line.spent?.floor, `${errCode}: 故障后须保持 floor`).toBe(true)
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0 + 15_000)).toEqual({ kind: 'floor' })

      mode = 'zero'
      vi.setSystemTime(T0 + 30_000)
      await read(state, line)
      expect(line.spent?.floor, `${errCode}: 归零后须清除 floor`).toBeUndefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0 + 30_000)).toEqual({ kind: 'quota' })
    }
  })

  it('P3-1: 已耗尽 belowThreshold 线重绑/再核验遇 503 或断网，verify() 准确返回 SERVICE_HTTP_503 / QUOTA_UNAVAILABLE 且保持 spent + quota', async () => {
    useClock(T0)
    for (const [usd, reply, expectedReason] of [
      [2, json({ error: '503' }, 503), 'SERVICE_HTTP_503'],
      [0.5, json({ error: '503' }, 503), 'SERVICE_HTTP_503'],
      [0.5, new TypeError('fetch failed'), 'QUOTA_UNAVAILABLE'],
    ] as [number, Reply, string][]) {
      network({
        [CC_CREDITS]: [
          json({ credits: { monthlyCredits: usd, belowThreshold: true } }),
          reply,
        ],
        [CC_SUBS]: json({}, 404),
        [CC_SUMMARY]: json({}, 404),
      })
      const { makeLine, makeState } = makeDirect('command-code')
      const line = makeLine(), state = makeState(line)
      await read(state, line)
      expect(line.spent).toBeDefined()

      const out = await runAccountCommand(
        { kind: 'bindAccount', route: 'command-code', ref: 'command-code', label: 'CC', source: 'command-code', share: false },
        {
          read: () => ({ revision: 1, groups: [{ id: 'command-code-g1', route: 'command-code', label: 'CC', limit: 2 }], endpoints: [line.ep] }),
          check: vi.fn(),
          save: vi.fn(),
          verify: ep => verify(state, ep.id),
        },
      )
      expect(out).toEqual({ endpointId: 'command-code-1', verified: false, reason: expectedReason })
      expect(line.spent).toBeDefined()
      expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })
    }
  })

  it.each(['synthetic', 'command-code'] as const)('P2-1: %s 窗口耗尽越过重置时刻再遇 403/503/断网，面板与路由一致保持 quota（绝不翻绿 ok），恢复后回到 ok', async kind => {
    useClock(T0)
    const resetAt = T0 + 3_600_000
    const mainUrl = kind === 'synthetic' ? SYN_QUOTAS : CC_CREDITS
    const spentBody = kind === 'synthetic'
      ? { subscription: { requests: 135, limit: 135, renewsAt: iso(resetAt) } }
      : { credits: { monthlyCredits: 20 }, windowLimits: { fiveHour: { used: 14, cap: 14, exceeded: true, resetAt } } }
    const okBody = kind === 'synthetic'
      ? { subscription: { requests: 10, limit: 135, renewsAt: iso(resetAt + 3_600_000) } }
      : { credits: { monthlyCredits: 20 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: resetAt + 3_600_000 } } }

    for (const [label, failReply] of [
      ['403 (quotaUnknown)', json({}, 403)],
      ['503 (readFailed)', json({ error: '503' }, 503)],
      ['断网 (readFailed)', new TypeError('fetch failed')],
    ] as [string, Reply][]) {
      vi.setSystemTime(T0)
      network({
        ...(kind === 'command-code' ? { [CC_SUBS]: json({}, 404), [CC_SUMMARY]: json({}, 404) } : {}),
        [mainUrl]: [json(spentBody), failReply, json(okBody)],
      })
      const { registry, binding, check } = makeDirect(kind)
      const plan: EndpointPlan = {
        revision: 1,
        groups: [{ id: `${kind}-g1`, route: kind, label: kind, limit: 2 }],
        endpoints: [{ id: `${kind}-1`, route: kind, group: `${kind}-g1`, label: kind, limit: 2, enabled: true, providerRef: kind }],
      }
      const lines = new Lines({
        store: memStore(plan),
        registry,
        target: () => ({ route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL }),
        check: check as LinesDeps['check'],
      })
      try {
        await lines.refresh()
        expect(lines.view('s-p2').endpoints[0]?.status, `${kind} ${label}: 首查须 quota`).toEqual({ kind: 'quota', until: resetAt })

        // 对照：过了重置时刻但尚未重读时，仍按既有契约显示 stale（待更新）
        vi.setSystemTime(resetAt + 10_000)
        expect(lines.view('s-p2').endpoints[0]?.status, `${kind} ${label}: 过重置未重读须为 stale`).toEqual({ kind: 'stale' })

        // 过重置后重读遇 403/503/断网：路由守住 INV-05.3 保持 cooldown/usable=false，面板必须一致保持 quota（绝不可翻绿 ok）
        await lines.refresh()
        const vFail = lines.view('s-p2')
        expect(vFail.endpoints[0], `${kind} ${label}: 过重置后故障须与路由一致保持 quota`).toMatchObject({
          state: 'cooldown',
          reason: '额度用完',
          status: { kind: 'quota', until: resetAt },
        })
        expect(vFail.accounts[0]?.usable).toBe(false)
        await expect(
          lines.acquire('s-p2', new AbortController().signal, undefined, undefined, { until: resetAt + 10_000, noQuotaWait: true }),
        ).rejects.toThrow(/额度/)

        // 上游恢复后重读：清除 spent 并回到 ok
        vi.setSystemTime(resetAt + 20_000)
        await lines.refresh()
        const vOk = lines.view('s-p2')
        expect(vOk.endpoints[0]?.status, `${kind} ${label}: 恢复后须为 ok`).toEqual({ kind: 'ok' })
        expect(vOk.accounts[0]?.usable).toBe(true)
      } finally {
        lines.dispose()
      }
    }
  })

  it('P2-1 边界：窗口耗尽线在重置前遇 403(quotaUnknown) 后再跨过重置时刻未重读，仍保持 quota 绝不翻绿 ok', async () => {
    useClock(T0)
    const resetAt = T0 + 3_600_000
    network({
      [SYN_QUOTAS]: [
        json({ subscription: { requests: 135, limit: 135, renewsAt: iso(resetAt) } }),
        json({}, 403),
        json({ subscription: { requests: 10, limit: 135, renewsAt: iso(resetAt + 3_600_000) } }),
      ],
    })
    const { registry, binding, check } = makeDirect('synthetic')
    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'syn-g1', route: 'synthetic', label: 'Synthetic', limit: 2 }],
      endpoints: [{ id: 'syn-1', route: 'synthetic', group: 'syn-g1', label: 'Synthetic', limit: 2, enabled: true, providerRef: 'synthetic' }],
    }
    const lines = new Lines({
      store: memStore(plan),
      registry,
      target: () => ({ route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL }),
      check: check as LinesDeps['check'],
    })
    try {
      await lines.refresh()
      expect(lines.view('s-p2-pre').endpoints[0]?.status).toEqual({ kind: 'quota', until: resetAt })

      // 重置前 30 分钟遇 403 (quotaUnknown: true)
      vi.setSystemTime(T0 + 1_800_000)
      await lines.refresh()
      expect(lines.view('s-p2-pre').endpoints[0]?.status).toEqual({ kind: 'quota', until: resetAt })

      // 跨过重置时刻但尚未重读：meter.quotaUnknown 仍为 true 且 line.spent 仍在阻塞，绝不可误显绿灯 ok
      vi.setSystemTime(resetAt + 10_000)
      const vPast = lines.view('s-p2-pre')
      expect(vPast.endpoints[0]).toMatchObject({ state: 'cooldown', reason: '额度用完', status: { kind: 'quota', until: resetAt } })
      expect(vPast.accounts[0]?.usable).toBe(false)

      // 恢复后刷新：回到 ok
      await lines.refresh()
      expect(lines.view('s-p2-pre').endpoints[0]?.status).toEqual({ kind: 'ok' })
      expect(lines.view('s-p2-pre').accounts[0]?.usable).toBe(true)
    } finally {
      lines.dispose()
    }
  })
})
