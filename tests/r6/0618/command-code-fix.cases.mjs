// Run with `node --test`. SF_ROOT=<repo> tests another checkout, e.g. the unfixed base.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.SF_ROOT ? pathToFileURL(resolve(process.env.SF_ROOT) + '/') : new URL('../../../', import.meta.url)
const adapters = new URL('subscription/quota-adapters/', root)
const inRepo = existsSync(new URL('window.mjs', adapters))
// The unmerged pack holds only command-code.mjs. Its unchanged imports come from the base repo.
if (!inRepo) registerHooks({ resolve(specifier, context, next) {
  const local = specifier === './window.mjs' || specifier === './reset.mjs'
  return next(local ? new URL('../../repo/base/dsh-smart-flash/subscription/quota-adapters/' + specifier, root).href : specifier, context)
} })
const { commandCodeAdapter, parseCommandCode, parseCommandPlan } = process.env.SF_ROOT || !inRepo
  ? await import(new URL('command-code.mjs', adapters).href)
  : await import('../../../subscription/quota-adapters/command-code.mjs')

const DAY = 86_400_000, T0 = Date.UTC(2027, 0, 1, 12), iso = ms => new Date(ms).toISOString()
const START = iso(T0 - 5 * DAY), END = iso(T0 + 26 * DAY), WEEK_END = iso(T0 + 2 * DAY)
const near = (actual, expected, digits = 2) => assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} is not ${expected}`)
const monthlyOf = meter => meter.windows?.find(w => w.key === 'monthly')

// Field names and amounts from the live replies. Identifiers are removed and dates are moved to T0.
const live = {
  credits: {
    credits: { monthlyCredits: 37.0460116726, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
    windowLimits: { limited: true, exceeded: null, fiveHour: { used: 0, cap: 14, resetAt: 0 },
      weekly: { used: 32.9539883274, cap: 35, resetAt: T0 + 2 * DAY } },
  },
  summary: {
    totalCount: 16708, totalCost: 32.95491693479999, averageCost: 0.001972403455518314, totalCredits: 32.95491693479999,
    totalFreeCredits: 0, totalMonthlyCredits: 32.95491693479999, totalPurchasedCredits: 0, periodStart: START, daily: [],
  },
}
const plan = (patch = {}) => ({ status: 'active', planId: 'goat-fixture', quantity: 1, cancelAtPeriodEnd: false, endedAt: null,
  cancelAt: null, canceledAt: null, currentPeriodStart: START, currentPeriodEnd: END, ...patch })
const wrapped = patch => ({ success: true, data: plan(patch) })
const left = (monthlyCredits, more = {}) => ({ credits: { monthlyCredits, ...more } })
const spent = (n, more = {}) => ({ totalCost: n, totalMonthlyCredits: n, periodStart: START, ...more })
const read = (subscriptions, credits = live.credits, summary = live.summary) =>
  commandCodeAdapter.read({ now: T0, variant: 'default', get: async op => ({ credits, subscriptions, summary })[op] })

export function registerCommandCodeFix(test) {
  test('live GOAT numbers: 37.046 left and 32.955 spent is 47.08% used, not 0%', async () => {
    const meter = parseCommandCode(live.credits, wrapped(), live.summary, T0)
    near(monthlyOf(meter).percent, 47.08)
    near(meter.allowanceUsd, 70)
    assert.deepEqual([meter.eligible, meter.includedUsd, meter.reason], [true, 37.0460116726, undefined])
    const reading = await read(wrapped())
    assert.equal(reading.state, 'measured')
    near(reading.windows.find(w => w.key === 'monthly').percent, 47.08)
  })

  test('30 left and 40 spent is 57.14% used, not 25%', () => {
    for (const summary of [spent(40), { totalCost: 40 }, { totalMonthlyCredits: '40' }]) {
      const meter = parseCommandCode(left(30), wrapped(), summary, T0)
      near(monthlyOf(meter).percent, 57.14)
      assert.equal(meter.allowanceUsd, 70)
    }
  })

  test('no summary field is ever taken as the allowance', () => {
    const meter = parseCommandCode(left(10), wrapped(), { monthlyAllowance: 50, totalMonthlyCredits: 7, totalCost: 7 }, T0)
    assert.equal(meter.allowanceUsd, 17)
    // Without a spent amount the allowance is unknown. The month end is still shown.
    const unknown = parseCommandCode(left(10), wrapped(), { monthlyAllowance: 50 }, T0)
    assert.deepEqual([unknown.eligible, unknown.allowanceUsd, unknown.windows, unknown.resetsAt], [true, undefined, undefined, END])
  })

  test('only spending from monthly credits counts, not top-ups or free credits', () => {
    const meter = parseCommandCode(left(30), wrapped(), spent(40, { totalCost: 65, totalFreeCredits: 5, totalPurchasedCredits: 20 }), T0)
    assert.equal(meter.allowanceUsd, 70)
    near(monthlyOf(meter).percent, 57.14)
  })

  test('an allowance stated by credits still wins, unless it is below the balance', () => {
    for (const field of ['monthlyAllowance', 'monthlyLimit']) {
      assert.equal(parseCommandCode(left(10, { [field]: '60' }), wrapped(), spent(1), T0).allowanceUsd, 60)
      assert.equal(parseCommandCode(left(37, { [field]: 32 }), wrapped(), spent(33), T0).allowanceUsd, 70)
    }
  })

  test('spending from another billing period is not added to this balance', () => {
    const old = parseCommandCode(left(70), wrapped(), spent(55, { periodStart: iso(T0 - 36 * DAY) }), T0)
    assert.deepEqual([old.eligible, old.allowanceUsd, monthlyOf(old), old.resetsAt], [true, undefined, undefined, END])
    // A start rounded to the day still matches. A missing start cannot be compared, so it is accepted.
    for (const periodStart of [iso(Date.parse(START) - DAY / 2), undefined])
      assert.equal(parseCommandCode(left(15), wrapped(), spent(55, { periodStart }), T0).allowanceUsd, 70)
  })

  test('weekly 94.15% and the 5-hour window keep their exact values', () => {
    const { windows } = parseCommandCode(live.credits, wrapped(), live.summary, T0)
    assert.deepEqual(windows.slice(0, 2), [
      { key: 'rolling', percent: 0, status: 'ok' },
      { key: 'weekly', percent: 32.9539883274 / 35 * 100, resetsAt: WEEK_END, status: 'ok' },
    ])
    near(windows[1].percent, 94.15)
  })

  test('month reset is read from wrapped and flat plan replies', () => {
    const shapes = [wrapped(), plan(), [plan()], { subscription: plan() }, { subscriptions: [plan()] },
      { success: true, data: [plan()] }, { success: true, data: { subscriptions: [plan({ status: 'canceled' }), plan()] } }]
    for (const body of shapes) {
      const meter = parseCommandCode(live.credits, body, live.summary, T0)
      assert.deepEqual([parseCommandPlan(body, T0).end, monthlyOf(meter).resetsAt, meter.eligible], [END, END, true], JSON.stringify(body))
    }
    for (const time of [T0 + 26 * DAY, (T0 + 26 * DAY) / 1000])
      assert.equal(parseCommandPlan(wrapped({ currentPeriodEnd: time }), T0).end, END)
  })

  test('canceled and other inactive plans are rejected in every reply shape', async () => {
    for (const status of ['canceled', 'cancelled', 'past_due', 'unpaid', 'paused', 'incomplete', 'incomplete_expired', 'expired', 'inactive']) {
      for (const body of [wrapped({ status }), plan({ status }), [plan({ status })], { subscriptions: [plan({ status })] }]) {
        assert.equal(parseCommandPlan(body, T0).inactive, true, status)
        for (const credits of [live.credits, left(30), left(30, { purchasedCredits: 50 })]) {
          assert.equal(parseCommandCode(credits, body, live.summary, T0).eligible, false, status)
          assert.notEqual((await read(body, credits)).state, 'measured', status)
        }
      }
    }
  })

  test('a plan set to cancel at period end stays usable, and unknown replies are not called inactive', () => {
    const ending = parseCommandCode(live.credits, wrapped({ cancelAtPeriodEnd: true, cancelAt: END }), live.summary, T0)
    assert.deepEqual([ending.eligible, monthlyOf(ending).resetsAt], [true, END])
    for (const body of [undefined, null, {}, [], { success: true, data: null }, { success: false, data: plan({ status: 'canceled' }) }])
      assert.deepEqual([parseCommandPlan(body, T0).inactive, parseCommandPlan(body, T0).end], [false, undefined])
  })

  // readers.mjs is the reader the app uses for custom Command Code lines. It is patched at merge, so the pack has no copy.
  if (inRepo) test('readers.mjs reports the same month and blocks canceled plans', async () => {
    const { QUOTA_READERS } = process.env.SF_ROOT
      ? await import(new URL('readers.mjs', adapters).href)
      : await import('../../../subscription/quota-adapters/readers.mjs')
    const month = Date.now(), original = globalThis.fetch, end = iso(month + 26 * DAY), start = iso(month - 5 * DAY)
    const ask = async (status, credits, summary) => {
      const bodies = { credits, summary: { ...summary, periodStart: start }, subscriptions: wrapped({ status, currentPeriodStart: start, currentPeriodEnd: end }) }
      globalThis.fetch = async url => Response.json(bodies[String(url).split('/').at(-1)])
      try {
        return await QUOTA_READERS['command-code']({ binding: { baseURL: 'https://api.commandcode.ai/provider/v1', route: 'fixture' },
          token: 'fixture', signal: new AbortController().signal })
      } finally { globalThis.fetch = original }
    }
    for (const [credits, summary, percent] of [[live.credits, live.summary, 47.08], [left(30), spent(40), 57.14]]) {
      const meter = await ask('active', credits, summary)
      near(monthlyOf(meter).percent, percent)
      assert.deepEqual([meter.eligible, monthlyOf(meter).resetsAt], [true, end])
      // line-health.ts keeps a line with open windows in use unless the reason is INSUFFICIENT_CREDITS.
      const canceled = await ask('canceled', credits, summary)
      assert.deepEqual([canceled.eligible, canceled.reason], [false, 'INSUFFICIENT_CREDITS'])
    }
  })
}

if (import.meta.main) registerCommandCodeFix((await import('node:test')).test)
