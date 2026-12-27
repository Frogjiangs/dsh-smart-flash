/** F03/D04 · Ollama Cloud included (plan) balance, read by the real native.mjs from in-memory answers.
 * Only the plan's included balance counts; 0 is a reading, distinct from unknown; any purchased or
 * prepaid cash, billing or auto-recharge data is ignored and never makes a route eligible. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { monthlyAllowanceOf } from '../../../subscription/allowance.ts'
import { isOld, read as readHealth, saidBack } from '../../../subscription/line-health.ts'
import type { Line, LinesState } from '../../../subscription/lines-state.ts'
import { subscriptionProfile, subscriptionStatus } from '../../../subscription/native.mjs'
import { statusOf } from '../../../subscription/panel-view.ts'
import { SPENT_HOLD_MS, restoreSpent, savedSpentOf } from '../../../subscription/state-files.ts'
import { BALANCE_URL, OLLAMA_PROFILE, OLLAMA_REF, T0, codeOf, host, iso, json, network, ollamaRoutes, text, useClock, type Answer } from './fixture.ts'

const target = () => subscriptionProfile('ollama', OLLAMA_REF, OLLAMA_PROFILE)
const read = (ctx = host().ctx) => subscriptionStatus(ctx, target(), OLLAMA_PROFILE, new AbortController().signal)
const MODEL = 'deepseek-v4.1-flash:1214'

beforeEach(() => useClock())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Ollama: included balance', () => {
  it('reads only the balance endpoint and returns the included balance and allowance as reported', async () => {
    const net = network(ollamaRoutes({
      included: { balance_usd: 12.34, allowance_usd: 20, renews_at: '2027-01-01', plan: 'pro' },
      prepaid: { balance_usd: 500 }, auto_recharge: { enabled: true, amount_usd: 50 }, payment_method: 'card-4242',
    }))
    const s = await read()
    expect(net.urls()).toEqual([BALANCE_URL])
    // Remaining included balance as reported: never "allowance - balance", never rounded, and no cash,
    // payment or auto-recharge field is carried into the status.
    expect(s).toEqual({ eligible: true, hasIncludedCredit: true, model: MODEL, includedUsd: 12.34, allowanceUsd: 20 })
  })

  it('a balance of 0 is a reading: includedUsd 0 is kept, not eligible, not "unknown"', async () => {
    network(ollamaRoutes({ included: { balance_usd: 0, allowance_usd: 20 } }))
    const s = await read()
    expect(s).toEqual({ eligible: false, hasIncludedCredit: false, model: MODEL, includedUsd: 0, allowanceUsd: 20 })
  })

  it('keeps a one-dollar margin: 0.99 is a reading that is not eligible, 1 is eligible', async () => {
    for (const [balance, eligible] of [[0.99, false], [1, true], [1.01, true]] as const) {
      network(ollamaRoutes({ included: { balance_usd: balance } }))
      const s = await read()
      expect({ balance, eligible: s.eligible, includedUsd: s.includedUsd }).toEqual({ balance, eligible, includedUsd: balance })
      expect(s).not.toHaveProperty('allowanceUsd')
    }
  })

  it('an unreadable allowance is left out (unknown); the balance still decides', async () => {
    for (const allowance of [null, '20', -5, true, { usd: 20 }]) {
      network(ollamaRoutes({ included: { balance_usd: 7, allowance_usd: allowance } }))
      const s = await read()
      expect(s.includedUsd).toBe(7)
      expect(s.eligible).toBe(true)
      expect(s).not.toHaveProperty('allowanceUsd')
    }
  })

  it('reads included.period.until into resetsAt for monthly balancing, expiry and exhausted recovery', async () => {
    const from = iso(T0 - 20 * 86_400_000), untilMs = T0 + 10 * 86_400_000, until = iso(untilMs)
    network(ollamaRoutes({ included: { balance_usd: 10, allowance_usd: 20, period: { from, until } } }))
    const active = await read()
    expect(active).toEqual({ eligible: true, hasIncludedCredit: true, model: MODEL, includedUsd: 10, allowanceUsd: 20, resetsAt: until })
    expect(monthlyAllowanceOf({ ...active, checkedAt: T0 }, T0)).toEqual({
      remainPct: 50, daysLeft: 10, dailyRate: 5,
    })
    expect(isOld({ ...active, checkedAt: T0 }, T0)).toBe(false)
    // Read just before the month ended, looked at just after: old. Read after it, still naming that month (Ollama late
    // to roll over): a fresh reading, not 「待更新」.
    expect(isOld({ ...active, checkedAt: untilMs - 30_000 }, untilMs)).toBe(true)
    expect(isOld({ ...active, checkedAt: untilMs + 1_000 }, untilMs + 30_000)).toBe(false)

    for (const badUntil of [null, 1798761600, 'not-a-date', '', true]) {
      network(ollamaRoutes({ included: { balance_usd: 10, allowance_usd: 20, period: { from, until: badUntil } } }))
      expect(await read()).not.toHaveProperty('resetsAt')
    }

    for (const [bal, kind] of [[0, 'quota'], [0.5, 'floor']] as const) {
      network(ollamaRoutes({ included: { balance_usd: bal, allowance_usd: 20, period: { from, until } } }))
      const m = { ...await read(), checkedAt: T0 }
      const line = { ep: { route: 'ollama' }, others: new Map() } as Line
      const state = { current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
        d: { check: async () => m, registry: DEFAULT_REGISTRY }, wake: vi.fn() } as unknown as LinesState
      await readHealth(state, line)
      // Used up: read again in a minute while work waits, as when Ollama gave no time. No `back`: the month's end does
      // not hold the next reading off, so a top-up or a bigger plan mid-month is seen at once.
      expect(line.spent).toEqual(kind === 'floor' ? { look: T0 + 60_000, floor: true } : { look: T0 + 60_000 })
      expect(saidBack(line)).toBe(untilMs)
      expect(statusOf({ ...line, busy: 0, limit: 3, on: true, metered: true }, T0)).toEqual({ kind, until: untilMs })
      // lines.json keeps 0.6.6's shape for it (`until`, at most seven days), which 0.6.6 reads back as used up, read at once.
      const saved = savedSpentOf(line, T0)
      expect(saved).toEqual({ until: Math.min(untilMs, T0 + SPENT_HOLD_MS) })
      expect(restoreSpent(saved, T0)).toEqual({ spent: { look: 0 }, spentUntil: Math.min(untilMs, T0 + SPENT_HOLD_MS) })
    }
  })

  it('a month end already past when read (Ollama late to roll over) is not taken for a reset or a recovery time', () => {
    const DAY = 86_400_000, nextFifth = Date.UTC(2027, 0, 5)
    const lagging = { eligible: false, includedUsd: 0, allowanceUsd: 20, resetsAt: iso(T0 - 60_000), checkedAt: T0 }
    const line = { ep: { route: 'ollama' }, spent: { look: T0 + 60_000 }, meter: lagging, restUntil: 0, busy: 0, limit: 3, on: true, metered: true }
    // A fresh reading stays fresh: not 「待更新」 again and again until Ollama catches up.
    expect(isOld(lagging, T0 + 30_000)).toBe(false)
    // No past time named; the user's own reset day is shown as before, and shares the month out.
    expect(saidBack(line)).toBeUndefined()
    expect(statusOf({ ...line, monthlyResetDay: 5 }, T0 + 30_000)).toEqual({ kind: 'quota', day: 5 })
    expect(statusOf(line, T0 + 30_000)).toEqual({ kind: 'quota' })
    expect(monthlyAllowanceOf({ ...lagging, includedUsd: 10 }, T0, 5)?.daysLeft).toBeCloseTo((nextFifth - T0) / DAY, 6)
    expect(monthlyAllowanceOf({ ...lagging, includedUsd: 10 }, T0)?.daysLeft).toBe(30)
  })

  it('with a reset day of the user\'s own, the month end Ollama reports wins while it is ahead, everywhere it is told', () => {
    const untilMs = T0 + 10 * 86_400_000
    const meter = { eligible: false, includedUsd: 0, allowanceUsd: 20, resetsAt: iso(untilMs), checkedAt: T0 }
    const line = { ep: { route: 'ollama' }, spent: { look: T0 + 60_000 }, meter, restUntil: 0, busy: 0, limit: 3, on: true, metered: true }
    expect(statusOf({ ...line, monthlyResetDay: 5 }, T0)).toEqual({ kind: 'quota', until: untilMs })
    expect(monthlyAllowanceOf({ ...meter, includedUsd: 10 }, T0, 5)).toEqual({ remainPct: 50, daysLeft: 10, dailyRate: 5 })
  })
})

describe('Ollama: cash never stands in for the plan', () => {
  const cashOnly: [string, unknown][] = [
    ['top-level balance only', { balance_usd: 80 }],
    ['prepaid credit only', { prepaid: { balance_usd: 80 }, credits_usd: 80 }],
    ['usage-based billing data only', { billing: { balance_usd: 80, overage_enabled: true } }],
  ]
  for (const [label, body] of cashOnly) {
    it(`${label}: unknown included balance, never eligible`, async () => {
      network(ollamaRoutes(body))
      expect(await codeOf(read())).toBe('INCLUDED_USAGE_UNKNOWN')
    })
  }

  it('an exhausted plan stays ineligible however much prepaid cash or auto-recharge the account shows', async () => {
    network(ollamaRoutes({ included: { balance_usd: 0.2, allowance_usd: 20 }, prepaid: { balance_usd: 1000 }, auto_recharge: { enabled: false } }))
    const s = await read()
    expect(s).toEqual({ eligible: false, hasIncludedCredit: false, model: MODEL, includedUsd: 0.2, allowanceUsd: 20 })
  })
})

/** Bodies whose included balance cannot be trusted: unknown (INCLUDED_USAGE_UNKNOWN), never 0. */
const unknown: [string, () => Answer][] = [
  ['balance missing', () => json({ included: { allowance_usd: 20 } })],
  ['balance null', () => json({ included: { balance_usd: null } })],
  ['balance as text', () => json({ included: { balance_usd: '12.50' } })],
  ['balance as boolean', () => json({ included: { balance_usd: true } })],
  ['balance negative', () => json({ included: { balance_usd: -0.5 } })],
  ['balance overflowing to Infinity', () => text('{"included":{"balance_usd":1e400}}')],
  ['balance as an object', () => json({ included: { balance_usd: { amount: 12 } } })],
  ['included missing', () => json({ allowance_usd: 20 })],
  ['included null', () => json({ included: null })],
  ['included is a number', () => json({ included: 12 })],
  ['body is null', () => json(null)],
  ['body is an array', () => json([{ included: { balance_usd: 12 } }])],
  ['body is a string', () => json('12')],
]

describe('Ollama: abnormal or missing values are unknown, never 0 or available', () => {
  for (const [label, body] of unknown) {
    it(label, async () => {
      const net = network({ [BALANCE_URL]: body() })
      expect(await codeOf(read())).toBe('INCLUDED_USAGE_UNKNOWN')
      expect(net.denied).toEqual([])
    })
  }
})
