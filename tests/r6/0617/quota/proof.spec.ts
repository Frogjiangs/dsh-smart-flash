import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createChannelRegistry, discoverChannels } from '../../../../subscription/channels.ts'
import { Lines } from '../../../../subscription/lines.ts'
import { subscriptionProfile } from '../../../../subscription/native.mjs'
import { changePlan } from '../../../../subscription/plan-change.ts'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { nanoGPTAdapter } from '../../../../subscription/quota-adapters/nanogpt.mjs'
import { projectQuotaBinding } from '../../../../subscription/quota-projection.ts'
import { nanoReply, previewHost, savedRow } from './preview-host.ts'

const route = 'nanogpt-subscription', model = getCatalogProfile(route)!.supportedModelIds[0]!
const T0 = Date.UTC(2027, 0, 1)
// Only the date is fixed. Timers and promises stay real.
beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['Date'] }) })
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
  vi.useRealTimers()
})

type Reply = Record<string, unknown>
const day = (used: number, resetAt = T0 + 3_600_000) => ({ dailyInputTokens: { used, remaining: 4 - used, percentUsed: used / 4, resetAt } })
const meter = (body: Reply) => nanoGPTAdapter.read({
  model, variant: 'subscription-only', now: Date.now(), signal: new AbortController().signal, get: async () => body, diff() {},
})

/** Real lines and the real adapter. `replies` holds what the quota page says for each saved key. */
function pool(replies: Record<string, Reply | (() => Promise<Reply>)>) {
  const row = savedRow(route), rows = Object.fromEntries(Object.keys(replies).map(ref => [ref, row]))
  const registry = createChannelRegistry(() => rows)
  let plan = changePlan({ revision: 0, endpoints: [], groups: [] }, { addProvider: 'a' }, discoverChannels(rows, registry))
  const reads: string[] = []
  const lines = new Lines({
    registry, store: { read: () => plan, save: next => plan = { ...next, revision: plan.revision + 1 } },
    target: ep => ({ ...subscriptionProfile(route, ep.providerRef!, row, registry), provider: ep.providerRef! }),
    check: async ep => {
      const ref = ep.providerRef!, reply = replies[ref]!
      reads.push(ref)
      const { state, reason, windows, proof, observedAt } = await meter(typeof reply === 'function' ? await reply() : reply)
      if (state !== 'measured' && state !== 'exhausted') throw Error(reason)
      return projectQuotaBinding(subscriptionProfile(route, ref, row, registry), {
        account: ref, eligible: state === 'measured', reason, proof, windows: windows!.map(w => ({ ...w, percent: w.percent! })),
      }, observedAt)
    },
  })
  cleanup.push(() => lines.dispose())
  return {
    lines, reads, id: () => lines.endpointPlan().endpoints[0]!.id,
    edit: (change: Parameters<typeof changePlan>[1]) => lines.save(changePlan(lines.endpointPlan(), change)),
    acquire: (exclude: string[] = []) => lines.acquire('s', AbortSignal.timeout(20_000), undefined, undefined,
      { subscriptionOnly: true, excludeEndpoints: exclude }),
  }
}

it.each([
  ['the last unit left', day(3), 'measured', T0 + 3_600_000],
  ['nothing left', day(4), 'exhausted', undefined],
  ['a reset due now', day(1, T0), 'partial', undefined],
  ['a reset in 1 ms', day(1, T0 + 1), 'measured', T0 + 1],
  ['a plan ending before the reset', { ...day(1), period: { currentPeriodEnd: '2027-01-01T00:10:00Z' } }, 'measured', T0 + 600_000],
  ['a plan ending now', { ...day(1), period: { currentPeriodEnd: '2027-01-01T00:00:00Z' } }, 'partial', undefined],
])('with %s, the reading is proof only until its earliest limit', async (_, patch, state, validUntil) => {
  const reading = await meter(nanoReply(T0, patch))
  expect([reading.state, reading.proof?.validUntil]).toEqual([state, validUntil])
})

it.each([
  ['window reset', day(1, T0 + 60_000)],
  ['plan end', { period: { currentPeriodEnd: '2027-01-01T00:01:00Z' } }],
])('proof ends at the %s, for new requests and seats already taken', async (_, patch) => {
  const { lines, id, acquire } = pool({ a: nanoReply(T0, patch) })
  await lines.verify(id())
  const [first, second] = [await acquire(), await acquire()]
  vi.setSystemTime(T0 + 59_999)
  expect([lines.billingOf(route), first.billing, first.admit()]).toEqual(['subscription', 'subscription', true])
  vi.setSystemTime(T0 + 60_000)
  expect([lines.billingOf(route), second.billing, second.admit()]).toEqual(['unknown', 'unknown', false])
  first.finish({ state: 'ok' })
  second.finish({ state: 'unsent' })
})

it('proof is too old after 120 seconds even if the window is still open', async () => {
  const { lines, id } = pool({ a: nanoReply(T0) })
  await lines.verify(id())
  vi.setSystemTime(T0 + 120_000)
  expect(lines.billingOf(route)).toBe('subscription')
  vi.setSystemTime(T0 + 120_001)
  expect(lines.billingOf(route)).toBe('unknown')
})

it('one key cannot use the proof of another key in the same account', async () => {
  const { lines, id, edit, acquire } = pool({ a: nanoReply(T0), b: nanoReply(T0, { allowOverage: true }) })
  const a = id()
  edit({ addKey: lines.endpointPlan().groups[0]!.id, providerRef: 'b' })
  const b = lines.endpointPlan().endpoints.find(e => e.providerRef === 'b')!.id
  await lines.verify(a)
  await expect(lines.verify(b)).rejects.toThrow('SUBSCRIPTION_UNPROVEN')
  // Both answers describe the whole route or account. Neither may admit the second key.
  expect(lines.billingOf(route)).toBe('subscription')
  expect(lines.accountMeter(route, b)?.proof?.state).toBe('active')
  await expect(acquire([a])).rejects.toThrow()
  const seat = await acquire()
  expect(seat.endpointId).toBe(a)
  seat.finish({ state: 'unsent' })
})

it('binding another key discards the old proof and refuses the seat already taken', async () => {
  const { lines, id, edit, acquire, reads } = pool({ a: nanoReply(T0), b: nanoReply(T0) })
  await lines.verify(id())
  const seat = await acquire()
  edit({ key: id(), set: { providerRef: 'b' } })
  expect([lines.billingOf(route), seat.billing, seat.admit()]).toEqual(['unknown', 'unknown', false])
  seat.finish({ state: 'unsent' })
  await lines.verify(id())
  expect(lines.billingOf(route)).toBe('subscription')
  expect(reads).toEqual(['a', 'b'])
})

it('turning an account off and on needs a new reading', async () => {
  const { lines, id, edit } = pool({ a: nanoReply(T0) })
  await lines.verify(id())
  edit({ key: id(), set: { enabled: false } })
  expect(lines.billingOf(route)).toBe('unknown')
  edit({ key: id(), set: { enabled: true } })
  expect(lines.billingOf(route)).toBe('unknown')
  await lines.verify(id())
  expect(lines.billingOf(route)).toBe('subscription')
})

it('a reading started before the key changed cannot restore proof', async () => {
  const started = Promise.withResolvers<void>(), late = Promise.withResolvers<Reply>()
  const answers = [() => { started.resolve(); return late.promise }, async () => nanoReply(T0, { allowOverage: true })]
  const { lines, id, reads } = pool({ a: () => answers.shift()!() })
  const pending = lines.verify(id()).catch(() => {})
  await started.promise
  lines.invalidateQuotaProofs()
  late.resolve(nanoReply(T0))
  await pending
  await vi.waitFor(() => expect(reads).toHaveLength(2))
  expect(lines.billingOf(route)).toBe('unknown')
})

it('a failed reading removes earlier proof', async () => {
  const answers = [nanoReply(T0), nanoReply(T0, { degraded: true })]
  const { lines, id } = pool({ a: async () => answers.shift()! })
  await lines.verify(id())
  expect(lines.billingOf(route)).toBe('subscription')
  await expect(lines.verify(id())).rejects.toThrow('DEGRADED')
  expect(lines.billingOf(route)).toBe('unknown')
})

it('a successful manual preview is not scheduling proof', async () => {
  const { lines, reads } = pool({ a: nanoReply(T0) })
  const host = previewHost(savedRow(route), { lines,
    quotaFetch: async () => ({ status: 200, text: async () => JSON.stringify(nanoReply(T0)) }) })
  const result = await host.read()
  expect(result).toMatchObject({ ok: true, billingGuard: 'subscription-only' })
  expect(result).not.toHaveProperty('proof')
  expect([lines.billingOf(route), reads, host.unexpected]).toEqual(['unknown', [], []])
})
