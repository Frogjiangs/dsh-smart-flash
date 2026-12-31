import { expect, it } from 'vitest'
import type { LiveReceiptExt, LiveViewExt } from '../../../subscription/client-live-helpers.ts'
import { balanceCapacity } from '../../../subscription/receipt-balance.ts'

type Account = LiveViewExt['accounts'][number]
type Endpoint = LiveViewExt['endpoints'][number]
type Meter = NonNullable<Account['meter']>

const now = Date.parse('2026-12-31T12:00:00Z')
const checkedAt = now - 1000
const reset = now + 60_000
const model = 'deepseek-v4.1-flash:1214'

const meter = (over: Partial<Meter> = {}): Meter => ({
  eligible: true, checkedAt, resetsAt: new Date(reset).toISOString(), includedUsd: 12, allowanceUsd: 60, ...over,
})
const account = (group = 'main', over: Partial<Account> = {}): Account => ({
  group, route: 'ollama', label: group.toUpperCase(), endpointIds: [group + '-key'],
  meter: meter(), status: { kind: 'ok' }, limit: 3, limitSource: 'default', inFlight: 0, usable: true, ...over,
})
const endpoint = (group = 'main', over: Partial<Endpoint> = {}): Endpoint => ({
  id: group + '-key', group, route: 'ollama', enabled: true, label: group, providerRef: 'upstream-' + group,
  limit: 3, inFlight: 0, groupInFlight: 0, groupLimit: 3, state: 'ready', status: { kind: 'ok' }, ...over,
})
const receipt = (over: Partial<LiveReceiptExt> = {}): LiveReceiptExt => ({
  route: 'ollama', endpointId: 'main-key', label: 'MAIN', provider: 'upstream-main', state: 'ok',
  at: now - 1500, endedAt: now - 500, input: 100_000, output: 5000, cacheRead: 80_000,
  model, bindingChanged: false, ...over,
})
const view = (accounts = [account()], endpoints = [endpoint()]): LiveViewExt => ({
  accounts, endpoints, capacity: { totalEffectiveLimit: 3, totalInFlight: 0, totalLimit: 3 },
  endpointPlan: { revision: 1, groups: [], endpoints }, groups: [], pick: 'auto',
  meters: { ollama: meter({ includedUsd: 55 }) }, routeStatus: {}, receipts: [], channels: [],
  sharePolicy: { mode: 'balance', weights: {}, order: [], counts: {}, countsSince: 0 }, projection: {},
})
const samples = () => [receipt(), receipt({ at: now - 1400 })]

it('uses the matching account amount and existing per-dollar busy and quiet rates', () => {
  const [row] = balanceCapacity(view(), samples(), now, false)
  expect(row).toMatchObject({ group: 'main', label: 'MAIN', remaining: 12, allowance: 60, checkedAt, expiresAt: reset })
  expect(row!.plan).toMatchObject({ samples: 2, total: 210_000, busy: true, asOf: '2026-12-28' })
  expect(row!.remaining * row!.plan.standard).toBeCloseTo(201_923_076.9231, 3)
  expect(row!.allowance! * row!.plan.peak).toBeCloseTo(504_807_692.3077, 3)
})

it('keeps separate wallet inputs and only adds samples from keys now in the same group', () => {
  const main = account('main', { endpointIds: ['main-key', 'alias'] })
  const other = account('other', { meter: meter({ includedUsd: 24 }) })
  const rows = [receipt(), receipt({ endpointId: 'alias' }), receipt({ endpointId: 'other-key', cacheRead: 0 }),
    receipt({ endpointId: 'other-key', cacheRead: 0 })]
  const got = balanceCapacity(view([main, other], [endpoint(), endpoint('main', { id: 'alias' }), endpoint('other')]), rows, now, false)
  expect(got.map(row => [row.group, row.remaining, row.plan.samples])).toEqual([['main', 12, 2], ['other', 24, 2]])
  expect(got[0]!.plan.standard).toBeGreaterThan(got[1]!.plan.standard)
  expect(balanceCapacity(view([main, other], [endpoint(), endpoint('other', { id: 'alias' }), endpoint('other')]),
    rows, now, false).map(row => row.group)).toEqual(['other'])
})

it.each([
  { route: 'go' }, { route: 'custom-ollama', guideId: 'ollama-cloud' }, { guideId: 'ollama-cloud' },
  { bindingChanged: true }, { bindingChanged: undefined }, { model: 'flash-1214' },
  { state: 'failed' }, { usageUncertain: true }, { cacheWrite: 100 }, { endpointId: 'gone' },
] satisfies Partial<LiveReceiptExt>[])('does not fill missing main evidence with an unrelated receipt (%j)', change => {
  expect(balanceCapacity(view(), [receipt(), receipt(change), receipt({ auxiliary: true })], now, true)).toEqual([])
})

function sharedView(other = account('other')) {
  const data = view([account(), other], [endpoint(), endpoint('other')])
  data.groups = data.accounts.map(a => ({
    id: a.group, route: a.route, label: a.label, capacityGroup: 'main',
    limit: 3, limitSource: 'default', limitMode: 'auto', inFlight: 0,
  }))
  return data
}

it('shows one balance for two account rows that share an allowance and pools proven samples', () => {
  const shared = sharedView()
  const pair = [receipt(), receipt({ endpointId: 'other-key', cacheRead: 0 })]
  const result = balanceCapacity(shared, pair, now, false)
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ group: 'main', label: 'MAIN', remaining: 12, plan: { samples: 2 } })
  expect(balanceCapacity(shared, [...pair, ...pair], now, false)).toMatchObject([{ plan: { samples: 4 } }])
  expect(balanceCapacity(shared, [receipt(), receipt({ endpointId: 'other-key', bindingChanged: true })], now, false)).toEqual([])
})

it('names the account that supplied measured usage even when a different group owns the shared limit', () => {
  const linked = sharedView(account('other', { label: 'New wallet' }))
  const rows = [receipt({ bindingChanged: undefined }), receipt({ model: 'other-model' }), receipt({ state: 'failed' }),
    receipt({ endpointId: 'other-key' }), receipt({ endpointId: 'other-key' })]
  const [reading] = balanceCapacity(linked, rows, now, false)
  expect(reading).toMatchObject({ group: 'main', label: 'New wallet', remaining: 12, plan: { samples: 2 } })
})

it('does not combine disagreeing readings or infer shared quota from names and amounts', () => {
  const rows = [...samples(), receipt({ endpointId: 'other-key' }), receipt({ endpointId: 'other-key' })]
  const conflicting = sharedView(account('other', { meter: meter({ includedUsd: 2 }) }))
  expect(balanceCapacity(conflicting, rows, now, false)).toEqual([])
  const separate = sharedView(account('other', { label: 'MAIN' }))
  separate.groups = []
  expect(balanceCapacity(separate, rows, now, false).map(a => a.plan.samples)).toEqual([2, 2])
})

it('includes auxiliary usage only for the unchanged account and only when requested', () => {
  const rows = [...samples(), receipt({ auxiliary: true, cacheRead: undefined, input: 10_000, output: 100 }),
    receipt({ auxiliary: true, bindingChanged: true })]
  expect(balanceCapacity(view(), rows, now, false)[0]?.plan).toMatchObject({ samples: 2, auxiliarySamples: 0 })
  expect(balanceCapacity(view(), rows, now, true)[0]?.plan).toMatchObject({ samples: 3, auxiliarySamples: 1, assumedMisses: 1 })
})

it.each([
  { enabled: false }, { state: 'disabled' }, { route: 'custom-ollama' },
  { status: { kind: 'off', confirm: true } }, { status: { kind: 'fault', bindingMismatch: true } },
  { status: { kind: 'quota', usagePending: true } }, { status: { kind: 'quota', billing: true } },
] satisfies Partial<Endpoint>[])('requires the current confirmed endpoint in that wallet (%j)', change => {
  expect(balanceCapacity(view([account()], [endpoint('main', change)]), samples(), now, false)).toEqual([])
})

it('rejects native endpoint rows when the Host reports consent is pending', () => {
  const data = view()
  data.channels = [{
    id: 'ollama', name: 'Ollama', shortName: 'Ollama', billing: 'subscription', quota: 'ollama',
    enabled: true, limit: 3, limitSource: 'default',
    overageConsent: { kind: 'minimax-credit-pack', confirmed: ['main-key'], pending: ['main-key'] },
  }]
  expect(balanceCapacity(data, samples(), now, false)).toEqual([])
  delete data.channels[0]!.overageConsent!.pending
  expect(balanceCapacity(data, samples(), now, false)).toHaveLength(1)
})

it.each([
  { stale: true }, { readFailed: true }, { quotaUnknown: true }, { billingUnverified: true },
  { checkedAt: now + 1 }, { checkedAt: now - 120_001 }, { checkedAt: NaN }, { checkedAt: 0 },
  { resetsAt: new Date(now).toISOString() }, { resetsAt: 'unknown' },
  { windows: [{ key: 'weekly', percent: 20, status: 'ok' }] },
  { includedUsd: undefined }, { includedUsd: -1 }, { includedUsd: NaN },
  { allowanceUsd: 11 }, { allowanceUsd: -1 }, { allowanceUsd: Infinity }, { allowanceUsd: Number.MAX_SAFE_INTEGER },
  { includedUsd: Number.MAX_VALUE, allowanceUsd: undefined }, { includedUsd: 0.5, eligible: false },
] satisfies Partial<Meter>[])('rejects a stale, unverified, mixed, malformed or unusable reading (%j)', change => {
  expect(balanceCapacity(view([account('main', { meter: meter(change) })]), samples(), now, false)).toEqual([])
})

it('ends at the first expired millisecond and allows a fresh amount without reset or total', () => {
  const change = { checkedAt: now - 120_000, resetsAt: undefined, allowanceUsd: undefined }
  const input = view([account('main', { meter: meter(change) })])
  const [row] = balanceCapacity(input, samples(), now, false)
  expect(row).toMatchObject({ expiresAt: now + 1, remaining: 12 })
  expect(row).not.toHaveProperty('allowance')
  expect(balanceCapacity(input, samples(), now + 1, false)).toEqual([])
  expect(balanceCapacity(view(), samples(), reset, false)).toEqual([])
})

it('retains verified zero for an exhausted subscription without treating the account as send-ready', () => {
  const gone = { kind: 'quota' } as const
  const input = view([account('main', { usable: false, status: gone, meter: meter({ includedUsd: 0, eligible: false }) })],
    [endpoint('main', { state: 'cooldown', status: gone })])
  expect(balanceCapacity(input, samples(), now, false)[0]).toMatchObject({ remaining: 0, allowance: 60 })
  expect(balanceCapacity(input, samples(), reset, false)).toEqual([])
})
