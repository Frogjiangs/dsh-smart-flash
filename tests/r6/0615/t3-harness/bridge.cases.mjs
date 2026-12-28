import assert from 'node:assert/strict'
import { SubscriptionDispatches, leaseBillingOf, mapLeaseBillingToV1 } from '../../../../subscription/bridge-port.ts'
import {
  BILLING_UNVERIFIED, BRIDGE_GRANT_ERROR_CODES, createBridgeV1Facade, normalizeGrantErrorCode,
  verifyLoopbackIngress, verifyPeerEnvelope, validateLoopbackRequest, validatePeerEnvelope,
} from '../../../../subscription/harness/index.mjs'

const channel = { id: 'go', billing: 'subscription', enabled: true, limit: 3 }
const official = { id: 'wallet', billing: 'payg', enabled: true, limit: 8, quota: 'deepseek', paidApproved: true }
const account = { route: 'go', group: 'g', label: 'Go', limit: 3, limitSource: 'official', inFlight: 3, usable: true }
const view = { pick: 'auto', channels: [channel, official], capacity: { userTotalLimit: 2 } }

export function registerBridge(test) {
  test('billing errors and peer grant normalization preserve v1 rejection codes', () => {
    assert.equal(BILLING_UNVERIFIED, 'BILLING_UNVERIFIED')
    assert.deepEqual(BRIDGE_GRANT_ERROR_CODES, [
      'GRANT_UNAUTHORIZED', 'GRANT_REVOKED', 'GENERATION_MISMATCH', 'WORKSPACE_FORBIDDEN',
    ])
    assert.ok(Object.isFrozen(BRIDGE_GRANT_ERROR_CODES))
    for (const code of [...BRIDGE_GRANT_ERROR_CODES, 'INVALID_GRANT']) {
      assert.equal(normalizeGrantErrorCode(code), 'INVALID_GRANT')
    }
    assert.equal(normalizeGrantErrorCode('BRIDGE_LOOP'), undefined)
    assert.equal(verifyLoopbackIngress, validateLoopbackRequest)
    assert.equal(verifyPeerEnvelope, validatePeerEnvelope)
    const grant = { grantId: 'grant', generation: 3, workspaceRef: 'workspace', deadline: 2000 }
    const envelope = { ...grant, originId: 'a', rootJobId: 'r', parentJobId: 'p', edgeId: 'e',
      trace: ['a'], hop: 1, maxHops: 1 }
    const context = { senderId: 'a', receiverId: 'b', nowMs: 1000 }
    for (const changes of [{ generation: 2 }, { grantId: 'other' }, { workspaceRef: 'other' }, { deadline: 999 }]) {
      assert.throws(() => verifyPeerEnvelope(envelope, { ...context, grant: { ...grant, ...changes } }),
        { code: 'INVALID_GRANT' })
    }
  })

  test('Bridge v1 binds host methods, never refreshes on project, and keeps capacity separate from idle seats', () => {
    const host = {
      count: 0,
      view() { return view },
      pick(id, value) { this.lastPick = [id, value] },
      owns(provider, model, id) { return id === 'main' && this.lastPick[0] === id },
      snapshot(id) {
        assert.equal(id, 'main')
        return { pick: this.lastPick[1], meters: {}, healthyCap: 3, userTotalLimit: 2,
          officialBalanceEnabled: true, officialBalanceServesT3: true }
      },
      slots(id) {
        return { revision: 1, epoch: 1, sampledAt: 10, stale: id !== 'main',
          limit: 2, held: 1, active: 1, uncertain: 0, available: id === 'main' ? 0 : 2,
          byHost: [{ host: 'private', held: 1, active: 1, uncertain: 0 }] }
      },
      leaseBilling(provider, model, id, purpose) {
        return id === 'main' ? purpose === 'aux' ? 'subscription' : 'official' : undefined
      },
      refresh() { this.count++ },
    }
    const facade = createBridgeV1Facade(host)
    assert.equal(facade.apiVersion, 1)
    facade.pick('main', 'go')
    assert.equal(facade.view('main'), view)
    assert.ok(facade.owns('p', 'm', 'main'))
    assert.equal(facade.leaseBilling('p', 'm', 'main'), 'payg')
    assert.equal(facade.leaseBilling('p', 'm', 'main', 'aux'), 'subscription')
    assert.equal(facade.leaseBilling('p', 'm', 'other'), undefined)
    assert.deepEqual(facade.project('main'), { pick: 'go', meters: {}, lines: 2, availableLines: 2,
      officialBalanceEnabled: true, officialBalanceServesT3: false })
    assert.equal(facade.slots('main').available, 0)
    assert.ok(!('byHost' in facade.slots('main')))
    assert.equal(facade.slots('stale').available, 0)
    assert.equal(host.count, 0)
    facade.refresh()
    assert.equal(host.count, 1)
    assert.equal(facade.observeWait, undefined)
  })

  test('Bridge and DSH both preserve payg and omit unrecognized billing kinds', () => {
    const values = ['official', 'subscription', 'unknown', 'payg', 'unexpected', undefined]
    assert.deepEqual(values.map(mapLeaseBillingToV1), ['payg', 'subscription', 'unknown', 'payg', undefined, undefined])
    assert.deepEqual(values.map(billing => leaseBillingOf({ billing })), ['payg', 'subscription', 'unknown', 'payg', undefined, undefined])
    assert.equal(leaseBillingOf(undefined), undefined)
  })

  test('DSH route restrictions keep known zero, verified seats and owner switch independent', () => {
    const d = new SubscriptionDispatches()
    const meter = { checkedAt: 1, eligible: true }
    const project = (only, reading = meter) => d.project(undefined, {
      ...view, meters: { go: reading }, accounts: [{ ...account, meter: reading }],
    }, undefined, new Set(only))
    const full = project(['go'])
    assert.equal(full.lines, 2)
    assert.equal(full.availableLines, 2)
    assert.equal(full.accounts[0].inFlight, 3)
    assert.equal(full.officialBalanceEnabled, true)
    assert.equal(full.officialBalanceServesT3, false)
    assert.deepEqual(full.subscriptionRoutes, ['go'])
    for (const change of [{ eligible: false }, { readFailed: true }, { quotaUnknown: true }]) {
      const pending = project(['go'], { ...meter, ...change })
      assert.equal(pending.availableLines, 0)
      assert.ok(!('workRoutesRestricted' in pending))
      assert.equal(pending.accounts[0].usable, false)
    }
    const blocked = project(['wallet'])
    assert.equal(blocked.workRoutesRestricted, true)
    assert.deepEqual(blocked.meters, {})
    assert.equal(blocked.availableLines, 0)
    assert.ok(!('lines' in blocked))
    assert.ok(!('availableLines' in d.project(undefined, { pick: 'auto', meters: {} })))
  })

  test('DSH route, account and nested meter follow RC3 reason precedence and reset omission', () => {
    const d = new SubscriptionDispatches()
    const window = { key: 'rolling', percent: 40, status: 'rate-limited', resetsAt: '' }
    const unknown = { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }
    for (const [kind, extra, accountCode, routeCode = accountCode] of [
      ['key', { reason: ' NOT_CONFIGURED ', readFailed: true }, undefined],
      ['signin', { reason: 'NOT_CONFIGURED' }, 'AUTH_INVALID', null],
      ['quota', { windows: [window] }, undefined],
      ['rate', { windows: [window] }, undefined],
      ['rate', { windows: [window], includedUsd: 0 }, 'QUOTA_EXHAUSTED'],
      ['rate', { windows: [{ ...window, percent: 100 }] }, 'QUOTA_EXHAUSTED'],
      ['quota', { windows: [{ ...window, status: 'ok' }] }, undefined],
      ['rate', { readFailed: true }, undefined, 'METER_UNAVAILABLE'],
      ['key', unknown, 'AUTH_INVALID', 'UNSUPPORTED_QUOTA_KIND'],
      ['model', unknown, 'MODEL_NOT_FOUND', 'UNSUPPORTED_QUOTA_KIND'],
      ['quota', unknown, 'QUOTA_EXHAUSTED', 'UNSUPPORTED_QUOTA_KIND'],
      ['ok', unknown, 'UNSUPPORTED_QUOTA_KIND'],
    ]) {
      const meter = { checkedAt: 1, eligible: false, resetsAt: '', stale: true, ...extra }
      const projection = d.project(undefined, { ...view, meters: { go: meter },
        accounts: [{ ...account, meter, status: { kind } }] })
      const a = projection.accounts[0]
      for (const [row, expected] of [[a, accountCode], [a.meter, accountCode], [projection.meters.go, routeCode]]) {
        assert.equal(row.meterReasonCode, expected ?? undefined, kind)
        assert.equal('meterReasonCode' in row, expected != null, kind)
        assert.ok(!('resetsAt' in row))
        for (const w of row.windows ?? []) assert.ok(!('resetsAt' in w))
      }
      assert.equal('stale' in a.meter, meter.readFailed === true)
    }
  })
}
