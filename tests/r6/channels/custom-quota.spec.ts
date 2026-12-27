import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { monthlyAllowanceOf } from '../../../subscription/allowance.ts'
import { isOld, read, saidBack } from '../../../subscription/line-health.ts'
import { WAIT, type Line, type LinesState } from '../../../subscription/lines-state.ts'
import { createSubscriptionReader, subscriptionProfile } from '../../../subscription/native.mjs'
import { statusOf } from '../../../subscription/panel-view.ts'
import { T0, host, iso, json, network, text, useClock, type Reply } from '../native-usage/fixture.ts'

const cc = 'https://api.commandcode.ai', syn = 'https://api.synthetic.new'
const credits = cc + '/alpha/billing/credits', subs = cc + '/alpha/billing/subscriptions'
const summary = cc + '/alpha/usage/summary', quotas = syn + '/v2/quotas'
const until = T0 + 20 * 86_400_000, key = 'offline-quota-test'
const fiveHour = { used: 2.17, cap: 14, exceeded: false, resetAt: 0 }
const weekly = { used: 13.91, cap: 35, exceeded: false, resetAt: 0 }
const profile = (baseURL: string) => ({ baseURL, api: 'openai-completions', apiKeyEnv: 'FIXTURE_CUSTOM',
  models: [{ id: 'deepseek/deepseek-v4.1-flash' }], headers: { 'x-extra': 'only-for-chat' } })

function setup(url = cc + '/provider/v1') {
  const row = profile(url), registry = createChannelRegistry(() => ({ mine: row }))
  const ctx = Object.assign(host({ FIXTURE_CUSTOM: { value: key } }).ctx, { on: vi.fn() })
  const diff = vi.fn(), reader = createSubscriptionReader(ctx, registry, diff)
  const binding = subscriptionProfile('mine', 'mine', row, registry)
  return { diff, channel: registry.get('mine')!, meter: (signal = new AbortController().signal) => reader.read(binding, row, signal) }
}
const command = (body: unknown, extra: Record<string, Reply> = {}) => {
  network({ [credits]: json(body), [subs]: json({}, 404), [summary]: json({}, 403), ...extra })
  return setup().meter()
}
// Feed the reading through the same health update a refresh uses, including the private spentOf calculation.
async function health(check: () => Promise<unknown>) {
  const line = { ep: { route: 'mine' }, others: new Map() } as Line
  const state = { current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
    d: { check: () => check(), registry: createChannelRegistry(() => ({ mine: profile(cc) })) }, wake: vi.fn() } as unknown as LinesState
  await read(state, line)
  return { spent: line.spent, back: saidBack(line), status: statusOf({ ...line, busy: 0, on: true, metered: true }, T0) }
}

beforeEach(() => useClock())
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('Command Code 只查同源三条只读接口，按月余量和实际到期日平分', async () => {
  const net = network({
    [credits]: json({ credits: { monthlyCredits: 26.6 }, windowLimits: { limited: true, fiveHour, weekly } }),
    [subs]: json({ subscriptions: [{ status: 'canceled', currentPeriodEnd: iso(T0 - 1) },
      { status: 'active', currentPeriodEnd: 'invalid' },
      { status: 'active', planId: 'goat', currentPeriodEnd: iso(until) }] }),
    [summary]: json({ totalCost: 43.4 }),
  })
  const { meter, diff } = setup(), m = { ...await meter(), checkedAt: T0 }
  expect(net.urls().sort()).toEqual([credits, subs, summary].sort())
  for (const c of net.calls) {
    expect(c).toMatchObject({ method: 'GET', signal: true, redirect: 'error', cache: 'no-store', body: undefined,
      headers: { authorization: 'Bearer ' + key, 'user-agent': 'cli' } })
    expect(c.headers).not.toHaveProperty('x-extra')
  }
  expect(diff).not.toHaveBeenCalled()
  expect(m).toMatchObject({ eligible: true, includedUsd: 26.6, allowanceUsd: 70, windows: [
    { key: 'rolling', percent: expect.closeTo(15.5), resetsAt: '', status: 'ok' },
    { key: 'weekly', percent: expect.closeTo(39.74, 2), resetsAt: '', status: 'ok' },
    { key: 'monthly', percent: expect.closeTo(62), resetsAt: iso(until), status: 'ok' },
  ] })
  expect(isOld(m, T0)).toBe(false)
  expect(monthlyAllowanceOf(m, T0)).toEqual({ remainPct: expect.closeTo(38), daysLeft: 20, dailyRate: expect.closeTo(1.9) })
})

it('无重置时刻每分钟再查，Unix 秒和毫秒都按真实时刻恢复，混合窗口保留有效时刻', async () => {
  const at = T0 + 3_600_000
  for (const resetAt of [0, null, '0', 'invalid', at / 1000, at]) {
    const w = { ...fiveHour, exceeded: true, resetAt }, known = typeof resetAt === 'number' && resetAt > 0
    const m = await command({ credits: { monthlyCredits: 26.6 }, windowLimits: { fiveHour: w, weekly } })
    expect(m).toMatchObject({ eligible: false, windows: [{ status: 'rate-limited', resetsAt: known ? iso(at) : '' }, { status: 'ok' }] })
    expect(await health(async () => m)).toEqual({ spent: known ? { look: at, back: at } : { look: T0 + WAIT.readEveryMs },
      back: known ? at : undefined, status: known ? { kind: 'quota', until: at } : { kind: 'quota' } })
  }
  const mixed = await command({ windowLimits: { fiveHour: { ...fiveHour, used: 17 }, weekly: { ...weekly, used: 35, resetAt: at } } })
  expect(mixed.windows?.[0]?.percent).toBe(100)
  expect(await health(async () => mixed)).toMatchObject({ spent: { look: at, back: at }, back: at })
})

it('还有短期余量时也尊重明确的总限额、余额耗尽和低于门槛', async () => {
  for (const [credits, exceeded] of [[{ monthlyCredits: 2, belowThreshold: true }, false],
    [{ monthlyCredits: '0', freeCredits: 0, purchasedCredits: 0 }, false], [{}, true], [{}, 'weekly']]) {
    const m = await command({ credits, windowLimits: { fiveHour, exceeded } })
    expect(m.eligible).toBe(false)
    expect((await health(async () => m)).spent).toEqual({ look: T0 + WAIT.readEveryMs })
  }
})

it('套餐不混入按量充值，明确总额优先，无分母不生成月余量', async () => {
  const m = await command({ credits: { monthlyCredits: '10', freeCredits: '2', purchasedCredits: 40, monthlyLimit: '60' } },
    { [subs]: json({ subscription: { currentPeriodEnd: until / 1000 } }), [summary]: json({ totalCost: 1 }) })
  expect(m).toMatchObject({ eligible: true, includedUsd: 12, allowanceUsd: 60,
    windows: [{ key: 'monthly', percent: 80, resetsAt: iso(until) }] })
  const cash = await command({ credits: { monthlyCredits: null, purchasedCredits: '0.75' } })
  expect(cash).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
  expect(cash.windows).toBeUndefined()
  expect(cash.allowanceUsd).toBeUndefined()
  const only = await command({ windowLimits: { fiveHour, weekly } })
  expect(only.windows).toHaveLength(2)
  expect(monthlyAllowanceOf({ ...only, checkedAt: T0 }, T0)).toBeUndefined()
  expect(monthlyAllowanceOf({ ...m, checkedAt: T0, windows: [] }, T0)?.remainPct).toBe(20)
  const total = await command({ credits: { monthlyCredits: 10 } }, { [subs]: json({ status: 'active', currentPeriodEnd: until }),
    [summary]: json({ monthlyAllowance: '50', totalCost: 7 }) })
  expect(total.windows).toEqual([{ key: 'monthly', percent: 80, status: 'ok', resetsAt: iso(until) }])
})

it('附加查询比主额度稍晚到达时仍保留本月额度和重置日，外部取消时立即中断', async () => {
  const delay = <T,>(ms: number, value: T) => new Promise<T>(r => setTimeout(() => r(value), ms))
  network({
    [credits]: json({ credits: { monthlyCredits: 26.6 }, windowLimits: { limited: true, fiveHour, weekly } }),
    [subs]: () => delay(40, json({ subscription: { status: 'active', planId: 'goat', currentPeriodEnd: iso(until) } }).response()),
    [summary]: () => delay(60, json({ totalCost: 43.4 }).response()),
  })
  const m = { ...await setup().meter(), checkedAt: T0 }
  expect(m).toMatchObject({ eligible: true, includedUsd: 26.6, allowanceUsd: 70, windows: [
    { key: 'rolling', percent: expect.closeTo(15.5) },
    { key: 'weekly', percent: expect.closeTo(39.74, 2) },
    { key: 'monthly', percent: expect.closeTo(62), resetsAt: iso(until), status: 'ok' },
  ] })
  expect(monthlyAllowanceOf(m, T0)).toEqual({ remainPct: expect.closeTo(38), daysLeft: 20, dailyRate: expect.closeTo(1.9) })

  let extraSignal: AbortSignal | undefined
  network({
    [credits]: json({ credits: { monthlyCredits: 3 } }),
    [subs]: (_c, s) => { extraSignal = s; return new Promise<Response>(() => {}) },
    [summary]: () => new Promise<Response>(() => {}),
  })
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 40)
  const t0 = performance.now()
  await expect(setup().meter(ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(performance.now() - t0).toBeLessThan(800)
  expect(extraSignal?.aborted).toBe(true)
}, 3000)

it('附加查询挂起、失败或返回非 200 均不拦截主读数，超限后主动中断挂起请求', async () => {
  let subsSignal: AbortSignal | undefined
  const net = network({ [credits]: json({ credits: { monthlyCredits: 3 } }),
    [subs]: (_c, s) => { subsSignal = s; return new Promise<Response>(() => {}) }, [summary]: json({ totalCost: 42 }, 201) })
  const { meter, diff } = setup()
  expect(await meter()).toEqual({ account: expect.any(String), eligible: true, includedUsd: 3 })
  expect(subsSignal?.aborted).toBe(true)
  expect(net.calls).toHaveLength(3)
  expect(diff).not.toHaveBeenCalled()
}, 3500)

it('套餐月额度归零且有充值余额时，summary 失败/超时/totalCost=0/无月总额均严格判耗尽，不误动用充值', async () => {
  for (const [body, extra] of [
    [{ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }, { [summary]: json({}, 500) }],
    [{ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }, { [summary]: new Error('summary down') }],
    [{ credits: { monthlyCredits: '0', freeCredits: 0, purchasedCredits: '25' }, windowLimits: { fiveHour, weekly } }, { [summary]: json({ totalCost: 0 }) }],
    [{ credits: { monthlyCredits: 0, purchasedCredits: 50 } }, { [summary]: json({}, 403) }],
  ] as [unknown, Record<string, Reply>][]) {
    const m = await command(body, extra)
    expect(m).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
    expect(m.allowanceUsd).toBeUndefined()
    expect(await health(async () => ({ ...m, checkedAt: T0 }))).toEqual({
      spent: { look: T0 + WAIT.readEveryMs }, back: undefined, status: { kind: 'quota' },
    })
  }

  let summarySignal: AbortSignal | undefined
  network({
    [credits]: json({ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }),
    [subs]: json({}, 404),
    [summary]: (_c, s) => { summarySignal = s; return new Promise<Response>(() => {}) },
  })
  const timedOut = await setup().meter()
  expect(summarySignal?.aborted).toBe(true)
  expect(timedOut).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
  expect(timedOut.allowanceUsd).toBeUndefined()
  expect(await health(async () => ({ ...timedOut, checkedAt: T0 }))).toEqual({
    spent: { look: T0 + WAIT.readEveryMs }, back: undefined, status: { kind: 'quota' },
  })

  const withSummary = await command(
    { credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } },
    { [subs]: json({ subscription: { status: 'active', currentPeriodEnd: iso(until) } }), [summary]: json({ totalCost: 40 }) },
  )
  expect(withSummary).toMatchObject({ eligible: false, includedUsd: 0, allowanceUsd: 40, reason: 'INSUFFICIENT_CREDITS' })
  expect(withSummary.windows?.find(w => w.key === 'monthly')).toMatchObject({ percent: 100, status: 'rate-limited', resetsAt: iso(until) })
  expect(await health(async () => ({ ...withSummary, checkedAt: T0 }))).toEqual({
    spent: { back: T0 + 7 * 86_400_000, look: T0 + 7 * 86_400_000 }, back: until, status: { kind: 'quota', until },
  })

  const withFree = await command(
    { credits: { monthlyCredits: 0, freeCredits: 5, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } },
    { [summary]: json({ totalCost: 0 }) },
  )
  expect(withFree).toMatchObject({ eligible: true, includedUsd: 5 })
  expect(withFree.reason).toBeUndefined()
  expect(await health(async () => ({ ...withFree, checkedAt: T0 }))).toEqual({
    spent: undefined, back: undefined, status: { kind: 'ok' },
  })

  const withMonthly = await command(
    { credits: { monthlyCredits: 2, freeCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } },
    { [summary]: json({}, 500) },
  )
  expect(withMonthly).toMatchObject({ eligible: true, includedUsd: 2 })
  expect(withMonthly.reason).toBeUndefined()
  expect(await health(async () => ({ ...withMonthly, checkedAt: T0 }))).toEqual({
    spent: undefined, back: undefined, status: { kind: 'ok' },
  })
}, 4500)

it('套餐归零有充值时连续刷新遇 summary 成功/失败/零消耗/超时不发生可用回跳', async () => {
  let timedOutSignal: AbortSignal | undefined
  network({
    [credits]: json({ credits: { monthlyCredits: 0, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }),
    [subs]: [
      json({ subscription: { status: 'active', currentPeriodEnd: iso(until) } }),
      json({}, 500), json({}, 404), json({}, 404),
      json({ subscription: { status: 'active', currentPeriodEnd: iso(until) } }),
    ],
    [summary]: [
      json({ totalCost: 40 }),
      json({}, 500),
      json({ totalCost: 0 }),
      (_c, s) => { timedOutSignal = s; return new Promise<Response>(() => {}) },
      json({ totalCost: 40 }),
    ],
  })
  const { meter } = setup()
  const line = { ep: { route: 'mine' }, others: new Map() } as Line
  const state = {
    current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
    d: { check: async () => ({ ...await meter(), checkedAt: T0 }), registry: createChannelRegistry(() => ({ mine: profile(cc) })) },
    wake: vi.fn(),
  } as unknown as LinesState

  const snap = async () => {
    await read(state, line)
    return {
      eligible: line.meter?.eligible,
      reason: line.meter?.reason,
      spent: line.spent,
      status: statusOf({ ...line, busy: 0, on: true, metered: true }, T0),
    }
  }

  expect(await snap()).toEqual({
    eligible: false, reason: 'INSUFFICIENT_CREDITS',
    spent: { back: T0 + 7 * 86_400_000, look: T0 + 7 * 86_400_000 },
    status: { kind: 'quota', until },
  })
  for (let i = 0; i < 3; i++) {
    expect(await snap()).toEqual({
      eligible: false, reason: 'INSUFFICIENT_CREDITS',
      spent: { look: T0 + WAIT.readEveryMs },
      status: { kind: 'quota' },
    })
  }
  expect(timedOutSignal?.aborted).toBe(true)
  expect(await snap()).toEqual({
    eligible: false, reason: 'INSUFFICIENT_CREDITS',
    spent: { back: T0 + 7 * 86_400_000, look: T0 + 7 * 86_400_000 },
    status: { kind: 'quota', until },
  })
}, 4500)

it('套餐月额度为负数透支且有充值余额时，summary 成功/失败/超时均严格判耗尽，且不破坏无月套餐契约', async () => {
  for (const negative of [-0.05, '-1'] as const) {
    const withSummary = await command(
      { credits: { monthlyCredits: negative, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } },
      { [subs]: json({ subscription: { status: 'active', currentPeriodEnd: iso(until) } }), [summary]: json({ totalCost: 40 }) },
    )
    expect(withSummary).toMatchObject({ eligible: false, includedUsd: 0, allowanceUsd: 40, reason: 'INSUFFICIENT_CREDITS' })
    expect(withSummary.windows?.find(w => w.key === 'monthly')).toMatchObject({ percent: 100, status: 'rate-limited', resetsAt: iso(until) })
    expect(await health(async () => ({ ...withSummary, checkedAt: T0 }))).toEqual({
      spent: { back: T0 + 7 * 86_400_000, look: T0 + 7 * 86_400_000 }, back: until, status: { kind: 'quota', until },
    })
  }

  for (const [body, extra] of [
    [{ credits: { monthlyCredits: -0.05, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }, { [summary]: json({}, 500) }],
    [{ credits: { monthlyCredits: '-1', purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }, { [summary]: new Error('summary down') }],
    [{ credits: { monthlyCredits: '-1.2', freeCredits: -0.5, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }, { [summary]: json({}, 500) }],
    [{ credits: { monthlyCredits: -1 } }, { [summary]: json({}, 403) }],
    [{ credits: { monthlyCredits: -1 }, windowLimits: { fiveHour, weekly } }, { [summary]: json({}, 403) }],
    [{ credits: { monthlyCredits: null, purchasedCredits: -5 }, windowLimits: { fiveHour, weekly } }, { [summary]: json({}, 403) }],
  ] as [unknown, Record<string, Reply>][]) {
    const m = await command(body, extra)
    expect(m).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
    expect(m.allowanceUsd).toBeUndefined()
    expect(m.quotaUnknown).toBeUndefined()
    expect(await health(async () => ({ ...m, checkedAt: T0 }))).toEqual({
      spent: { look: T0 + WAIT.readEveryMs }, back: undefined, status: { kind: 'quota' },
    })
  }

  for (const negative of [-0.05, '-1'] as const) {
    let summarySignal: AbortSignal | undefined
    network({
      [credits]: json({ credits: { monthlyCredits: negative, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } }),
      [subs]: json({}, 404),
      [summary]: (_c, s) => { summarySignal = s; return new Promise<Response>(() => {}) },
    })
    const timedOut = await setup().meter()
    expect(summarySignal?.aborted).toBe(true)
    expect(timedOut).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
    expect(timedOut.allowanceUsd).toBeUndefined()
    expect(await health(async () => ({ ...timedOut, checkedAt: T0 }))).toEqual({
      spent: { look: T0 + WAIT.readEveryMs }, back: undefined, status: { kind: 'quota' },
    })
  }

  const withFree = await command(
    { credits: { monthlyCredits: -0.05, freeCredits: 5, purchasedCredits: 50 }, windowLimits: { fiveHour, weekly } },
    { [summary]: json({}, 500) },
  )
  expect(withFree).toMatchObject({ eligible: true, includedUsd: 5 })
  expect(withFree.reason).toBeUndefined()

  for (const missing of [null, undefined, '', '   ', 'bad'] as const) {
    const cash = await command({ credits: { ...(missing === undefined ? {} : { monthlyCredits: missing }), purchasedCredits: '0.75' } })
    expect(cash).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })
    expect(cash.windows).toBeUndefined()
  }
}, 8000)

it('Synthetic 只查同源 /v2/quotas，兼容旧 subscription 与新 planWeeklyLimit / weeklyTokenLimit / rollingFiveHourLimit', async () => {
  const quota = (requests: number, renewsAt: unknown) => json({ subscription: { limit: 135, requests, renewsAt } })
  const regenAt = T0 + 202 * 60_000
  const net = network({ [quotas]: [
    quota(27, iso(until)),
    quota(135, until),
    quota(27, iso(T0 - 1)),
    quota(27, 0),
    // Current official Synthetic planWeeklyLimit: full (100% with past nextRegenAt must stay eligible), partial, exhausted, priority over legacy fields.
    json({ planWeeklyLimit: { percentRemaining: 100, nextRegenAt: iso(T0 - 60_000), nextRegenPercent: 2 } }),
    json({ planWeeklyLimit: { percentRemaining: 72.5, nextRegenAt: iso(regenAt), nextRegenPercent: 2 } }),
    json({ planWeeklyLimit: { percentRemaining: 0, nextRegenAt: iso(regenAt), nextRegenPercent: 2 } }),
    json({
      planWeeklyLimit: { percentRemaining: 80, nextRegenAt: iso(regenAt), nextRegenPercent: 2 },
      rollingFiveHourLimit: { remaining: 0, max: 600, nextTickAt: iso(regenAt), tickPercent: 0.05 },
    }),
    // Intermediate Synthetic schema: rollingFiveHourLimit + weeklyTokenLimit (partial, exhausted weekly, overdraft 5h).
    json({
      rollingFiveHourLimit: { remaining: 420, max: 600, nextTickAt: iso(regenAt), tickPercent: 0.05 },
      weeklyTokenLimit: { percentRemaining: 65, nextRegenAt: iso(regenAt), maxCredits: '$100', remainingCredits: '$65', nextRegenCredits: '$2' },
    }),
    json({
      rollingFiveHourLimit: { remaining: 300, max: 600, nextTickAt: iso(regenAt), tickPercent: 0.05 },
      weeklyTokenLimit: { percentRemaining: 0, nextRegenAt: iso(regenAt), maxCredits: '$100', remainingCredits: '$0', nextRegenCredits: '$2' },
    }),
    json({ rollingFiveHourLimit: { remaining: -5, max: 600, nextTickAt: iso(regenAt), tickPercent: 0.05 } }),
  ] })
  const { meter, diff } = setup(syn + '/openai/v1')
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'rolling', percent: 20, status: 'ok', resetsAt: iso(until) }] })
  expect(net.calls).toMatchObject([{ url: quotas, method: 'GET', redirect: 'error', cache: 'no-store', signal: true,
    headers: { authorization: 'Bearer ' + key, 'user-agent': 'DSH-Smart-Flash/0.2' } }])
  expect(await meter()).toMatchObject({ eligible: false, windows: [{ percent: 100, status: 'rate-limited' }] })
  expect((await meter()).eligible).toBe(false)
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ resetsAt: '' }] })

  // planWeeklyLimit full / partial / exhausted / precedence
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 0, status: 'ok', resetsAt: '' }] })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 27.5, status: 'ok', resetsAt: '' }] })
  const exhausted = await meter()
  expect(exhausted).toMatchObject({ eligible: false, windows: [{ key: 'weekly', percent: 100, status: 'rate-limited', resetsAt: iso(regenAt) }] })
  expect(await health(async () => ({ ...exhausted, checkedAt: T0 }))).toEqual({
    spent: { back: regenAt, look: regenAt }, back: regenAt, status: { kind: 'quota', until: regenAt },
  })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 20, status: 'ok', resetsAt: '' }] })

  // rollingFiveHourLimit + weeklyTokenLimit
  expect(await meter()).toMatchObject({ eligible: true, windows: [
    { key: 'rolling', percent: 30, status: 'ok', resetsAt: '' },
    { key: 'weekly', percent: 35, status: 'ok', resetsAt: '' },
  ] })
  const weekOut = await meter()
  expect(weekOut).toMatchObject({ eligible: false, windows: [
    { key: 'rolling', percent: 50, status: 'ok', resetsAt: '' },
    { key: 'weekly', percent: 100, status: 'rate-limited', resetsAt: iso(regenAt) },
  ] })
  expect(await health(async () => ({ ...weekOut, checkedAt: T0 }))).toEqual({
    spent: { back: regenAt, look: regenAt }, back: regenAt, status: { kind: 'quota', until: regenAt },
  })
  expect(await meter()).toMatchObject({ eligible: false, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: iso(regenAt) }] })
  expect(diff).not.toHaveBeenCalled()
})

it('Synthetic 每周额度：负数当用完，超过 100 当满，用完却没给恢复时刻就每分钟再查，字段读不懂就往下一种格式找', async () => {
  const net = network({ [quotas]: [
    json({ planWeeklyLimit: { percentRemaining: -3, nextRegenAt: iso(T0 + 60 * 60_000) } }),
    json({ planWeeklyLimit: { percentRemaining: 140 } }),
    json({ planWeeklyLimit: { percentRemaining: 0 } }),
    json({ planWeeklyLimit: { percentRemaining: '72.5' } }),
    json({ planWeeklyLimit: { percentRemaining: 'most' }, weeklyTokenLimit: { percentRemaining: 40 } }),
    json({ planWeeklyLimit: {}, subscription: { limit: 135, requests: 27, renewsAt: iso(until) } }),
  ] })
  const { meter, diff } = setup(syn + '/openai/v1')
  expect(await meter()).toMatchObject({ eligible: false, windows: [{ key: 'weekly', percent: 100, status: 'rate-limited', resetsAt: iso(T0 + 60 * 60_000) }] })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 0, status: 'ok', resetsAt: '' }] })
  const noTime = await meter()
  expect(noTime).toMatchObject({ eligible: false, windows: [{ key: 'weekly', percent: 100, status: 'rate-limited', resetsAt: '' }] })
  expect(await health(async () => ({ ...noTime, checkedAt: T0 }))).toEqual({
    spent: { look: T0 + WAIT.readEveryMs }, back: undefined, status: { kind: 'quota' },
  })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 27.5, status: 'ok' }] })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'weekly', percent: 60, status: 'ok' }] })
  expect(await meter()).toMatchObject({ eligible: true, windows: [{ key: 'rolling', percent: 20, status: 'ok', resetsAt: iso(until) }] })
  expect(net.calls).toHaveLength(6)
  expect(diff).not.toHaveBeenCalled()
})

it.each([[cc, credits], [syn, quotas]])('%s 接口受限或变更记差异，拒绝重定向，401 报密钥，402 报额度，取消不降级', async (url, main) => {
  const abort = new AbortController()
  const net = network({ [subs]: json({}, 401), [summary]: new Error(key), [main]: [
    json({}, 403), json({}, 404), json({ unexpected: key, [key]: 'unexpected' }), text(key, 302, { location: 'https://other.test/' }),
    text(key), json({}, 401), json({}, 401), json({}, 402), () => { abort.abort(); throw abort.signal.reason },
  ] })
  const { meter, diff } = setup(url)
  for (let i = 1; i <= 5; i++) {
    expect(await meter()).toEqual({ account: expect.any(String), eligible: true, quotaUnknown: true })
    expect(diff).toHaveBeenCalledTimes(i)
  }
  expect(JSON.stringify(diff.mock.calls)).not.toContain(key)
  await expect(meter()).rejects.toThrow('SERVICE_HTTP_401')
  expect((await health(meter)).status.kind).toBe('key')
  expect(await meter()).toMatchObject({ eligible: false, reason: 'INSUFFICIENT_CREDITS' })
  await expect(meter(abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(net.denied).toEqual([])
  expect(net.calls.every(c => c.url.startsWith(url + '/') && c.redirect === 'error')).toBe(true)
})

it('只认准确域名和子域名，忽略大小写及尾点，拒绝空白头名', async () => {
  const net = network()
  for (const domain of ['evil-commandcode.ai', 'not-synthetic.new', 'commandcode.ai.other.test']) {
    const { channel, meter } = setup('https://' + domain)
    expect(channel.quota).toBe('none')
    expect(channel.sessionHeader).toBeUndefined()
    expect(await meter()).toMatchObject({ eligible: true, quotaUnknown: true })
  }
  expect(net.calls).toEqual([])
  for (const [domain, quota] of [['CommandCode.ai', 'command-code'], ['X.CommandCode.ai.', 'command-code'],
    ['synthetic.new.', 'synthetic'], ['API.synthetic.new', 'synthetic']]) {
    const rows = { mine: profile('https://' + domain) }, reg = createChannelRegistry(() => rows)
    expect(reg.get('mine')?.quota).toBe(quota)
    expect(reg.get('mine')?.sessionHeader).toBe(quota === 'command-code' ? 'CommandCode-Session-Id' : undefined)
    expect(discoverChannels(rows, reg)[0]).toMatchObject({ quota, status: 'opt-in-required', enabled: false })
  }
  for (const k of ['x y', 'x\ry', 'x\ny', 'x\ty']) {
    const bad = { ...profile(cc), headers: { [k]: 'z' } }
    expect(createChannelRegistry(() => ({ mine: bad })).get('mine')).toBeUndefined()
  }
})
