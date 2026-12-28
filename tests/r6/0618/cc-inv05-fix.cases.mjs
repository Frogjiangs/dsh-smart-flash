import assert from 'node:assert/strict'
import { commandAllowance, commandCodeAdapter, parseCommandCode, parseCommandPlan } from '../../../subscription/quota-adapters/command-code.mjs'
import { getQuotaReader } from '../../../subscription/quota-adapters/readers.mjs'

const now = Date.now(), day = 86_400_000, end = now + day
const plan = { status: 'active', currentPeriodStart: now - day, currentPeriodEnd: end }
const binding = { route: 'command-code', baseURL: 'https://api.commandcode.ai/provider/v1' }

async function meters(credits, subscriptions = plan, summary = {}) {
  const replies = { credits, subscriptions, summary }
  const strict = parseCommandCode(credits, subscriptions, summary, now)
  const original = globalThis.fetch
  globalThis.fetch = async url => Response.json(replies[String(url).split('/').at(-1)])
  try {
    const legacy = await getQuotaReader('command-code')({ binding, signal: new AbortController().signal })
    return [strict, legacy]
  } finally {
    globalThis.fetch = original
  }
}

export function registerCcInv05Fix(test) {
  test('INV-05 cancellation survives expired active and trialing history, with or without top-ups', async () => {
    for (const status of ['canceled', 'cancelled']) for (const prior of ['active', 'trialing']) {
      const canceled = { ...plan, status }
      const stale = { status: prior, currentPeriodEnd: now - 1 }
      for (const rows of [[canceled, stale], { data: { subscriptions: [stale, canceled] } }]) {
        const parsed = parseCommandPlan(rows, now)
        assert.deepEqual([parsed.active, parsed.inactive], [false, true])
        for (const purchasedCredits of [undefined, 5]) {
          const credits = { monthlyCredits: 10, monthlyAllowance: 20, purchasedCredits }
          for (const meter of await meters({ credits }, rows)) {
            assert.deepEqual([meter.eligible, meter.reason], [false, 'INSUFFICIENT_CREDITS'])
            assert.equal(meter.cashOnly, purchasedCredits ? true : undefined)
          }
        }
      }
    }
  })

  test('INV-05 only a current active or trialing plan supersedes cancellation', () => {
    const canceled = { ...plan, status: 'canceled' }
    for (const status of ['active', 'trialing']) {
      for (const row of [{ status }, { status, currentPeriodEnd: now + 1 }]) {
        const parsed = parseCommandPlan({ subscriptions: [canceled, row] }, now)
        assert.deepEqual([parsed.active, parsed.inactive], [true, false])
      }
      for (const currentPeriodEnd of [now, 'invalid']) {
        const parsed = parseCommandPlan([canceled, { status, currentPeriodEnd }], now)
        assert.deepEqual([parsed.active, parsed.inactive], [false, true])
      }
    }
  })

  for (const [field, key] of [['fiveHour', 'rolling'], ['weekly', 'weekly']]) {
    test(`INV-05 ${field} exceeded overrides missing, zero and contradictory counts`, async () => {
      for (const counts of [{}, { cap: 10 }, { used: 1 }, { used: 0, cap: 0 }, { used: 1, cap: 10 }]) {
        const windowLimits = { [field]: { ...counts, exceeded: true, resetAt: end } }
        const data = { credits: { monthlyCredits: 10 }, windowLimits }
        for (const meter of await meters(data)) {
          assert.equal(meter.eligible, false)
          assert.deepEqual(meter.windows, [{ key, percent: 100, status: 'rate-limited', resetsAt: new Date(end).toISOString() }])
        }
        const reading = await commandCodeAdapter.read({ variant: 'default', now,
          get: async op => ({ credits: data, subscriptions: plan, summary: {} })[op] })
        assert.deepEqual([reading.state, reading.windows[0].status, reading.windows[0].percent], ['exhausted', 'exhausted', 100])
      }
    })
  }

  test('INV-05 incomplete counters without explicit exhaustion still leave the monthly plan usable', async () => {
    const windowLimits = { fiveHour: { exceeded: false }, weekly: { cap: 0, used: 0 } }
    for (const meter of await meters({ credits: { monthlyCredits: 10 }, windowLimits })) {
      assert.deepEqual([meter.eligible, meter.windows], [true, undefined])
    }
  })

  test('INV-05 an overflowing sum omits monthly usage and preserves other windows and direct limits', async () => {
    const max = Number.MAX_VALUE
    const credits = { monthlyCredits: max }
    const summary = { periodStart: plan.currentPeriodStart, totalMonthlyCredits: max }
    assert.equal(commandAllowance(credits, summary, new Date(plan.currentPeriodStart).toISOString()).inferred, undefined)
    const windowLimits = { weekly: { used: 1, cap: 4 } }
    for (const meter of await meters({ credits, windowLimits }, plan, summary)) {
      assert.equal(meter.allowanceUsd, undefined)
      assert.equal(meter.includedUsd, max)
      assert.deepEqual(meter.windows, [{ key: 'weekly', percent: 25, status: 'ok' }])
      assert.equal(meter.resetsAt, new Date(end).toISOString())
    }
    for (const meter of await meters({ credits: { ...credits, monthlyLimit: max } }, plan, summary)) {
      assert.equal(meter.allowanceUsd, max)
      assert.deepEqual([meter.windows[0].key, meter.windows[0].percent], ['monthly', 0])
    }
  })
}

if (import.meta.main) registerCcInv05Fix((await import('node:test')).test)
