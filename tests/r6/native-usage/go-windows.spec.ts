/** F03/D04 · OpenCode Go rolling / weekly / monthly windows, read by the real native.mjs from in-memory
 * answers. Used percent passes through untouched; 0 % is a reading; an expired window is never
 * available; every malformed or missing field is "unknown" (METER_UNAVAILABLE), never 0 and never
 * available. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subscriptionProfile, subscriptionStatus } from '../../../subscription/native.mjs'
import {
  CATALOG_URL, GO, GO_PROFILE, HOUR, SNAPSHOT, T0, USAGE_URL, FLASH,
  catalog, codeOf, goRoutes, goUsage, host, iso, json, network, text, useClock, window, type Answer,
} from './fixture.ts'

const target = () => subscriptionProfile('go', GO, GO_PROFILE)
const read = (ctx = host().ctx) => subscriptionStatus(ctx, target(), GO_PROFILE, new AbortController().signal)

beforeEach(() => useClock())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Go: a valid reading', () => {
  it('reads the catalog, then usage, and returns exactly the three declared windows with their values untouched', async () => {
    const net = network(goRoutes(goUsage(
      { rolling: { percent: 37.5, status: 'ok', resetsAt: iso(T0 + HOUR), cost_usd: 9.99, email: 'someone@example.invalid' } },
      { plan: 'go', autoReload: true, billing: { card: '4242' }, usage_extra: { hourly: window(99) } },
    )))
    const s = await read()
    expect(net.urls()).toEqual([CATALOG_URL, USAGE_URL])
    expect(net.denied).toEqual([])
    // Used percent, as reported: no rounding, no "remaining = 100 - used" conversion, no extra fields
    // (cost, e-mail, plan, auto-reload or billing data) carried into the status.
    expect(s).toEqual({
      eligible: true, snapshot: SNAPSHOT, windows: [
        { key: 'rolling', status: 'ok', percent: 37.5, resetsAt: iso(T0 + HOUR) },
        { key: 'weekly', status: 'ok', percent: 30, resetsAt: iso(T0 + 50 * HOUR) },
        { key: 'monthly', status: 'ok', percent: 41, resetsAt: iso(T0 + 300 * HOUR) },
      ],
    })
  })

  it('0 % used is a real reading: kept as the number 0, eligible, not dropped as unknown', async () => {
    network(goRoutes(goUsage({ rolling: window(0), weekly: window(0, 10 * HOUR), monthly: window(0, 100 * HOUR) })))
    const s = await read()
    expect(s.eligible).toBe(true)
    expect(s.windows?.map(w => w.percent)).toEqual([0, 0, 0])
    expect(s.windows?.every(w => typeof w.percent === 'number')).toBe(true)
  })

  it('a window is eligible until it is full; 100 % is a valid reading that is not eligible', async () => {
    for (const [percent, eligible] of [[89.99, true], [90, true], [99.5, true], [100, false]] as const) {
      network(goRoutes(goUsage({ weekly: window(percent, 10 * HOUR) })))
      const s = await read()
      expect({ percent, eligible: s.eligible }).toEqual({ percent, eligible })
      expect(s.windows?.[1]).toEqual({ key: 'weekly', status: 'ok', percent, resetsAt: iso(T0 + 10 * HOUR) })
    }
  })

  it('a rate-limited window is a valid reading that is not eligible', async () => {
    network(goRoutes(goUsage({ rolling: window(64, HOUR, 'rate-limited') })))
    const s = await read()
    expect(s.eligible).toBe(false)
    expect(s.windows?.[0]).toEqual({ key: 'rolling', status: 'rate-limited', percent: 64, resetsAt: iso(T0 + HOUR) })
  })

  it('reads afresh on every call: no cached reading, no-store requests', async () => {
    const net = network({ [CATALOG_URL]: json(catalog()), [USAGE_URL]: [json(goUsage({ rolling: window(10) })), json(goUsage({ rolling: window(55) }))] })
    expect((await read()).windows?.[0]?.percent).toBe(10)
    expect((await read()).windows?.[0]?.percent).toBe(55)
    expect(net.urls()).toEqual([CATALOG_URL, USAGE_URL, CATALOG_URL, USAGE_URL])
    expect(net.calls.every(c => c.cache === 'no-store')).toBe(true)
  })
})

describe('Go: an expired window never shows as available', () => {
  for (const [label, at] of [['one second ago', T0 - 1000], ['exactly now', T0], ['last month', T0 - 30 * 24 * HOUR]] as const) {
    it(`reset time ${label}: not eligible, the stale window is reported as read`, async () => {
      network(goRoutes(goUsage({ monthly: { percent: 3, status: 'ok', resetsAt: iso(at) } })))
      const s = await read()
      expect(s.eligible).toBe(false)
      expect(s.windows?.[2]).toEqual({ key: 'monthly', status: 'ok', percent: 3, resetsAt: iso(at) })
    })
  }
})

/** Bodies whose Go reading cannot be trusted. Each must reject as METER_UNAVAILABLE: unknown, not 0,
 * not available, and not a crash with an uncoded TypeError. */
const malformed: [string, () => Answer][] = [
  ['rolling window missing', () => json(goUsage({ rolling: undefined }))],
  ['weekly window missing', () => json(goUsage({ weekly: undefined }))],
  ['monthly window missing', () => json(goUsage({ monthly: undefined }))],
  ['window null', () => json(goUsage({ rolling: null }))],
  ['window is a string', () => json(goUsage({ rolling: 'ok' }))],
  ['window is a number', () => json(goUsage({ weekly: 12 }))],
  ['window is an array', () => json(goUsage({ monthly: [41, 'ok', iso(T0 + HOUR)] }))],
  ['percent missing', () => json(goUsage({ rolling: { status: 'ok', resetsAt: iso(T0 + HOUR) } }))],
  ['percent null', () => json(goUsage({ rolling: window(null) }))],
  ['percent as text', () => json(goUsage({ rolling: window('45') }))],
  ['percent as boolean', () => json(goUsage({ rolling: window(true) }))],
  ['percent negative', () => json(goUsage({ weekly: window(-1) }))],
  ['percent above 100', () => json(goUsage({ monthly: window(100.0001) }))],
  ['percent overflowing to Infinity', () => text(JSON.stringify(goUsage()).replace('"percent":12', '"percent":1e400'))],
  ['status missing', () => json(goUsage({ rolling: { percent: 5, resetsAt: iso(T0 + HOUR) } }))],
  ['status null', () => json(goUsage({ rolling: window(5, HOUR, null) }))],
  ['status in another spelling', () => json(goUsage({ rolling: window(5, HOUR, 'OK') }))],
  ['status frozen', () => json(goUsage({ weekly: window(5, HOUR, 'frozen') }))],
  ['status suspended', () => json(goUsage({ monthly: window(5, HOUR, 'suspended') }))],
  ['status numeric', () => json(goUsage({ rolling: window(5, HOUR, 1) }))],
  ['reset time missing', () => json(goUsage({ rolling: { percent: 5, status: 'ok' } }))],
  ['reset time null', () => json(goUsage({ rolling: { percent: 0, status: 'ok', resetsAt: null } }))],
  ['reset time empty', () => json(goUsage({ rolling: { percent: 5, status: 'ok', resetsAt: '' } }))],
  ['reset time not a date', () => json(goUsage({ rolling: { percent: 5, status: 'ok', resetsAt: 'soon' } }))],
  ['reset time as epoch milliseconds', () => json(goUsage({ rolling: { percent: 5, status: 'ok', resetsAt: T0 + HOUR } }))],
  // Date.parse coerces these to text and accepts them; a window must still carry a string reset time.
  ['reset time as a bare year number', () => json(goUsage({ rolling: { percent: 5, status: 'ok', resetsAt: 2027 } }))],
  ['reset time as an array of parts', () => json(goUsage({ weekly: { percent: 5, status: 'ok', resetsAt: [2027, 1, 2] } }))],
  ['reset time wrapped in an array', () => json(goUsage({ monthly: { percent: 5, status: 'ok', resetsAt: [iso(T0 + HOUR)] } }))],
  ['usage missing', () => json({ windows: goUsage().usage })],
  ['usage null', () => json({ usage: null })],
  ['usage is an array', () => json({ usage: [window(1), window(2), window(3)] })],
  ['body is null', () => json(null)],
  ['body is an array', () => json([])],
  ['body is a string', () => json('ok')],
  ['body is a number', () => json(0)],
]

describe('Go: abnormal or missing values are unknown, never 0 or available', () => {
  for (const [label, body] of malformed) {
    it(label, async () => {
      const net = network({ [CATALOG_URL]: json(catalog()), [USAGE_URL]: body() })
      expect(await codeOf(read())).toBe('METER_UNAVAILABLE')
      expect(net.denied).toEqual([])
    })
  }

  it('a body that is not JSON rejects (uncoded, so the router keeps it transient) and never resolves a reading', async () => {
    network({ [CATALOG_URL]: json(catalog()), [USAGE_URL]: text('<html>sign in</html>', 200, { 'content-type': 'text/html' }) })
    const code = await codeOf(read())
    expect(code).not.toBe('RESOLVED')
    expect(code).toMatch(/^SyntaxError/)
  })
})

describe('Go: the catalog must confirm the Flash 1214 snapshot before any credential is used', () => {
  const unconfirmed: [string, () => Answer][] = [
    ['another snapshot', () => json(catalog('deepseek/deepseek-v4.1-flash-1017'))],
    ['Flash missing', () => json({ data: [{ id: 'other-model', canonical_id: SNAPSHOT }] })],
    ['canonical id missing', () => json({ data: [{ id: FLASH }] })],
    ['data missing', () => json({ object: 'list' })],
    ['data empty', () => json({ data: [] })],
    ['data is an object', () => json({ data: { [FLASH]: { canonical_id: SNAPSHOT } } })],
    ['data is a string', () => json({ data: FLASH })],
    ['data holds only junk entries', () => json({ data: [null, 42, FLASH, [FLASH, SNAPSHOT]] })],
    ['first Flash entry names another snapshot', () => json({ data: [{ id: FLASH, canonical_id: 'x/old' }, { id: FLASH, canonical_id: SNAPSHOT }] })],
    ['body is null', () => json(null)],
  ]
  for (const [label, body] of unconfirmed) {
    it(label, async () => {
      const net = network({ [CATALOG_URL]: body(), [USAGE_URL]: json(goUsage()) })
      const h = host()
      expect(await codeOf(read(h.ctx))).toBe('FLASH_1214_NOT_CONFIRMED')
      expect(net.urls()).toEqual([CATALOG_URL])
      expect(h.resolved).toEqual([])
    })
  }

  it('junk entries beside a genuine Flash 1214 entry are skipped, not a crash', async () => {
    const net = network({ [CATALOG_URL]: json({ data: [null, 7, { id: FLASH, canonical_id: SNAPSHOT }] }), [USAGE_URL]: json(goUsage()) })
    expect((await read()).eligible).toBe(true)
    expect(net.urls()).toEqual([CATALOG_URL, USAGE_URL])
  })

  it('a catalog HTTP failure stops before usage and before the credential', async () => {
    const net = network({ [CATALOG_URL]: json({ error: 'busy' }, 503), [USAGE_URL]: json(goUsage()) })
    const h = host()
    expect(await codeOf(read(h.ctx))).toBe('SERVICE_HTTP_503')
    expect(net.urls()).toEqual([CATALOG_URL])
    expect(h.resolved).toEqual([])
  })
})
