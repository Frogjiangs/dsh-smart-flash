import { expect, it, onTestFinished, vi } from 'vitest'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { fixture } from '../0902/provider-send-fixture.ts'

const route = 'stepfun-step-plan-cn'

for (const send of ['desk', 'warm'] as const) {
  it.each(['enterprise', 'missing', 'canceled', 'expired', '503', 'denied', 'exhausted'])(`Step Plan CN %s blocks ${send} on the first reading and after a change`, async mode => {
    const f = fixture(route)
    f.state.mode = mode
    await f.lines.refresh()
    await f[send]()
    expect(f.sent).toEqual([])
    expect(f.lines.gatewayRows()[0]?.usable).toBe(false)

    f.state.mode = 'ok'
    await f.lines.refresh()
    await f[send]()
    expect(f.sent).toEqual(['Bearer ' + f.first])
    f.state.mode = mode
    await f.lines.refresh()
    await f[send]()
    expect(f.sent).toEqual(['Bearer ' + f.first])
  })
  it('Step Plan CN checks the key again before ' + send, async () => {
    const f = fixture(route)
    await f.lines.refresh()
    f.state.key = 'different-test-account'
    f.state.mode = 'enterprise'
    await f[send]()
    expect(f.sent).toEqual([])
    await f.lines.refresh()
    expect(f.lines.gatewayRows()[0]?.usable).toBe(false)
  })
}

it('a cached personal account stops qualifying after two minutes, even with a seat already held', async () => {
  const f = fixture(route)
  await f.lines.refresh()
  const seat = await f.acquire('held', new AbortController().signal)
  const at = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(at + 120_001)
  f.state.mode = 'pending'
  try {
    expect(seat.admit()).toBe(false)
    expect(await f.lines.verifyPlanKey('a')).toBe(false)
  } finally {
    seat.finish({ state: 'unsent' })
    f.deferred.resolve()
  }
})

it('the gateway will not use a personal quota reading with a different key', async () => {
  const f = fixture(route)
  await f.lines.refresh()
  const grants = openGrants(f.root)
  onTestFinished(() => grants.issuer.close())
  const gateway = createGatewayRoutes({
    store: f.store, lines: f.lines, registry: f.registry, profileOf: ep => f.hp.profileOf(ep),
    otherModels: () => [], getProviderSeq: () => 0, current: () => true,
    resolveCredential: async () => ({ value: f.state.key }),
  }, grants, () => {})
  const row = gateway.rows().find(r => r.eligible)!
  expect(row).toBeDefined()
  expect(gateway.matchesCredential(row, f.first)).toBe(true)
  expect(gateway.matchesCredential(row, 'different-test-account')).toBe(false)
})

for (const id of [route, 'mimo-sgp', 'mimo-ams']) {
  it.each(['desk', 'panel', 'gateway'] as const)(id + ' checks again after the clock moves back on %s', async path => {
    const f = fixture(id)
    await f.lines.refresh()
    const count = f.requests.length
    expect(count).toBeGreaterThan(0)
    const now = Date.now, signal = new AbortController().signal
    vi.spyOn(Date, 'now').mockImplementation(() => now() - 3_600_000)
    expect(await f.lines.verifyPlanKey('a')).toBe(false)
    if (path === 'gateway') await f.lines.refreshGatewayMeter('a', f.model, signal)
    else if (path === 'panel') f.lines.seen()
    else {
      const seat = await f.lines.acquire('desk', signal, undefined, undefined, { until: Date.now() + 1000, noQuotaWait: true })
      try { expect(seat.admit()).toBe(true) }
      finally { seat.finish({ state: 'unsent' }) }
    }
    await vi.waitFor(() => expect(f.lines.gatewayRows()[0]?.usable).toBe(true), { timeout: 500 })
    expect(await f.lines.verifyPlanKey('a')).toBe(true)
    await f.lines.refreshGatewayMeter('a', f.model, signal)
    f.lines.seen()
    expect(f.requests).toHaveLength(count + 1)
  })

  it(id + ' discards the previous reading when the host overrides its credential', async () => {
    const f = fixture(id)
    await f.lines.refresh()
    expect(f.lines.gatewayRows()[0]?.usable).toBe(true)
    f.hp.attachLines(f.lines)
    f.state.mode = '503'
    f.override()
    expect(f.lines.gatewayRows()[0]?.usable).toBe(false)
    await f.lines.refreshGatewayMeter('a', f.model, new AbortController().signal)
    expect(f.lines.gatewayRows()[0]?.usable).toBe(false)
    expect(f.requests.length).toBeGreaterThan(1)
  })

  it(id + ' waits for a new positive result and still throttles failed reads after a clock correction', async () => {
    const f = fixture(id)
    await f.lines.refresh()
    const count = f.requests.length, now = Date.now, signal = new AbortController().signal
    vi.spyOn(Date, 'now').mockImplementation(() => now() - 60_000)
    f.state.mode = '503'
    await f.lines.refreshGatewayMeter('a', f.model, signal)
    expect(f.requests).toHaveLength(count + 1)
    expect(f.lines.gatewayRows()[0]?.usable).toBe(false)
    await f.desk()
    f.lines.seen()
    await f.lines.refreshGatewayMeter('a', f.model, signal)
    expect(f.sent).toEqual([])
    expect(f.requests).toHaveLength(count + 1)
    f.state.mode = 'ok'
    await f.lines.refresh()
    await f.desk()
    expect(f.sent).toEqual(['Bearer ' + f.first])
  })
}
