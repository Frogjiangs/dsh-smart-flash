import { describe, expect, it, vi } from 'vitest'
import { PoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { gatewayProduct } from '../../../../subscription/profiles/gateway-policy.ts'
import { meter, model, nanoMeter, ownerFixture } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
function disableProvenKey(f: Fixture) {
  const plan = f.lines.endpointPlan()
  plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
  f.lines.save(plan)
}
const status = { kind: 'gatewayStatus' } as const

describe('exact-key admission', () => {
  it('keeps Ark unavailable without probing or sending even when Go and Ollama are approved', async () => {
    const f = await ownerFixture()
    const probes = vi.spyOn(f.lines, 'refreshGatewayMeter')
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const plan = f.lines.endpointPlan()
      const ark = plan.endpoints.find(e => e.id === 'ark')!
      expect(ark).toMatchObject({ enabled: true, route: 'volcengine-ark-coding', providerRef: 'test-ark' })
      expect(f.profiles.ark).toMatchObject({ apiKeyEnv: 'TEST_ark', models: [{ id: model }],
        baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3' })
      expect(gatewayProduct(ark.route)).toBeUndefined()
      plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
      plan.endpoints.find(e => e.id === 'ollama')!.enabled = true
      f.lines.save(plan)
      const ollama = f.meters.ollama!
      f.meters.go = { ...meter(), stale: true }
      f.meters.ollama = { ...ollama, stale: true }
      expect(await f.command(status)).toMatchObject({ models: [], allowMeteredPools: false, meteredPoolAvailable: true })
      await f.command({ kind: 'setGatewayMeteredPools', allow: true })
      expect(f.resolved.splice(0).sort()).toEqual(['TEST_go', 'TEST_ollama'])
      await Promise.all([f.lines.verify('go'), f.lines.verify('ollama')])
      expect(await f.command(status)).toMatchObject({ models: [], allowMeteredPools: true })
      expect(f.lines.billingOf(ark.route)).toBe('unknown')
      expect(f.lines.tryGatewaySeat({ ids: new Set([ark.id]), sessionId: 'ephemeral-aux:gateway:1',
        deadline: Date.now() + 5_000 })).toBeUndefined()
      await expect(f.issue('hermes', 'openai-chat')).rejects.toThrow('NO_ELIGIBLE_MODEL')
      expect((await f.post(token)).status).toBe(503)
      expect(f.resolved).toEqual([])
      expect(f.sent).toEqual([])

      f.meters.ollama = ollama
      await f.lines.verify('ollama')
      expect((await f.post(token)).status).toBe(200)
      expect(f.resolved).toEqual(['TEST_ollama'])
      expect(f.sent.map(request => request.model)).toEqual(['deepseek-v4.1-flash:1214'])
      const probed = probes.mock.calls.map(([id]) => id)
      expect(probed).toEqual(expect.arrayContaining(['go', 'ollama']))
      expect(probed).not.toContain('ark')
      expect(f.reads).not.toContain('ark')
    } finally { probes.mockRestore(); await f.close() }
  })

  it('distinguishes a mixed pool from a verified NanoGPT account without changing consent', async () => {
    const f = await ownerFixture()
    try {
      expect(await f.command(status)).toMatchObject({ hasMeteredPool: true, meteredPoolAvailable: false, allowMeteredPools: false })
      const plan = f.lines.endpointPlan()
      plan.endpoints.find(e => e.id === 'go')!.enabled = false
      f.lines.save(plan)
      const next = await f.command(status)
      expect(next).toMatchObject({ hasMeteredPool: false, meteredPoolAvailable: false, allowMeteredPools: false })
      expect(next.models).toContainEqual(expect.objectContaining({ id: model }))
    } finally { await f.close() }
  })

  it('does not transfer metered approval to a new key or to another account, which gets nothing until it is confirmed', async () => {
    const f = await ownerFixture()
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      disableProvenKey(f)
      const allow = () => f.command({ kind: 'setGatewayMeteredPools', allow: true })
      await f.lines.verify('go')
      expect((await allow()).allowMeteredPools).toBe(true)
      const plan = f.lines.endpointPlan()
      plan.groups.find(g => g.id === 'go')!.limit = 1
      f.lines.save(plan)
      expect((await f.command(status)).allowMeteredPools).toBe(true)
      f.lines.accountsChanged('TEST_go')
      f.lines.invalidateProviders()
      await f.lines.verify('go')
      expect((await f.post(token)).status).toBe(503)
      expect((await f.command(status)).allowMeteredPools).toBe(false)
      await allow()
      expect((await f.post(token)).status).toBe(200)
      const next = f.lines.endpointPlan()
      next.endpoints.find(e => e.id === 'ollama')!.enabled = true
      f.lines.save(next)
      await f.lines.verify('ollama')
      expect(await f.command(status)).toMatchObject({ allowMeteredPools: true, meteredPending: [{ id: 'ollama', route: 'ollama' }] })
      f.resolved.length = 0
      for (let n = 0; n < 4; n++) expect((await f.post(token)).status).toBe(200)
      f.meters.go = { ...meter(), stale: true }
      await f.lines.verify('go')
      for (let n = 0; n < 2; n++) expect((await f.post(token)).status).toBe(503)
      expect(f.resolved).toEqual(Array(4).fill('TEST_go'))
      expect(f.sent).toHaveLength(5)
      expect((await allow()).meteredPending).toBeUndefined()
      expect((await f.post(token)).status).toBe(200)
      expect(f.resolved.at(-1)).toBe('TEST_ollama')
    } finally { await f.close() }
  })

  it('never falls through to enabled official, unproved subscriptions or stale metered pools', async () => {
    const f = await ownerFixture()
    try {
      expect(f.lines.isOfficialEnabled()).toBe(true)
      const { token } = await f.issue('hermes', 'openai-chat')
      disableProvenKey(f)
      await f.lines.verify('go')
      const reads = f.reads.length
      expect(await f.command(status)).toMatchObject({ models: [], allowMeteredPools: false, meteredPoolAvailable: true })
      expect((await f.post(token)).status).toBe(503)
      expect(f.reads).toHaveLength(reads)
      expect(f.resolved).toEqual([])
      await f.command({ kind: 'setGatewayMeteredPools', allow: true })
      expect(f.resolved.splice(0)).toEqual(['TEST_go'])
      expect((await f.post(token)).status).toBe(200)
      expect(f.resolved).toEqual(['TEST_go'])
      for (const invalid of [
        { ...meter(), stale: true }, { ...meter(), readFailed: true }, { ...meter(), quotaUnknown: true },
        meter(Date.now() - 120_001), meter(Date.now() + 60_000), { ...meter(), windows: [] },
        { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: 100 })) },
        { ...meter(), windows: meter().windows!.map(w => ({ ...w, resetsAt: new Date(0).toISOString() })) },
        { ...meter(), allowOverage: true }, { ...meter(), allowBalance: true },
        { ...meter(), spendPolicy: 'balance-allowed' }, { ...meter(), eligible: false },
      ]) {
        f.meters.go = invalid
        const check = f.lines.verify('go')
        if (invalid.readFailed) await expect(check).rejects.toThrow()
        else await check
        expect((await f.post(token)).status).toBe(503)
      }
      expect(f.resolved).toEqual(['TEST_go'])
      expect(f.sent).toHaveLength(1)
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      expect((await f.command({ kind: 'setGatewayEnabled', enabled: true })).allowMeteredPools).toBe(false)
    } finally { await f.close() }
  })

  it('requires proof for this key even with a proven sibling, and invalidates a changed key', async () => {
    const f = await ownerFixture()
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      disableProvenKey(f)
      const plan = f.lines.endpointPlan(), nano = plan.endpoints.find(e => e.id === 'nano')!
      f.profiles.sibling = { ...f.profiles.nano!, apiKeyEnv: 'TEST_sibling' }
      f.meters.sibling = nanoMeter(20, false)
      plan.endpoints.push({ ...nano, id: 'sibling', providerRef: 'test-sibling' })
      f.lines.save(plan)
      f.meters.nano = nanoMeter(20, true)
      await f.lines.verify('nano')
      await f.lines.verify('sibling')
      expect(f.lines.billingOf(nano.route)).toBe('subscription')
      expect(f.lines.gatewayRows().find(row => row.ep.id === 'sibling')).toMatchObject({ needsProof: true, usable: false })
      expect((await f.post(token)).status).toBe(200)
      expect(f.resolved).toEqual(['TEST_nano'])
      f.meters.nano = nanoMeter(20, false)
      f.lines.accountsChanged('TEST_nano')
      f.lines.invalidateProviders()
      expect((await f.post(token)).status).toBe(503)
      f.meters.nano = nanoMeter(20, true, Date.now() - 121_000)
      await f.lines.verify('nano')
      expect((await f.post(token)).status).toBe(503)
      const expired = nanoMeter(20, true)
      expired.proof!.validUntil = Date.now() - 1
      f.meters.nano = expired
      await f.lines.verify('nano')
      expect((await f.post(token)).status).toBe(503)
      expect(f.sent).toHaveLength(1)
    } finally { await f.close() }
  })

  it.each(['provider', 'url', 'ref', 'credential', 'revision', 'total'] as const)('rejects %s drift at physical admission', async change => {
    let sends = 0
    const attempted: string[] = []
    const f: Fixture = await ownerFixture({ transport: async function* (_, binding, admit) {
      attempted.push(binding.ep.id)
      if (change === 'provider') f.config.seq++
      if (change === 'url') f.profiles.nanoPlan!.baseURL = 'https://api.nano-gpt.com/v1'
      if (change === 'ref') f.profiles.nanoPlan!.apiKeyEnv = 'TEST_NEW'
      if (change === 'credential') f.lines.accountsChanged('TEST_nanoPlan')
      if (change === 'revision') f.store.save(f.store.read())
      if (change === 'total') f.lines.setTotalLimit(1)
      if (admit()) sends++
      yield Buffer.from('')
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      expect((await f.post(token)).status).toBe(503)
      expect(attempted).toEqual(['nanoPlan'])
      expect(sends).toBe(0)
      expect(f.lines.seatsOut()).toBe(0)
      expect((await f.command(status)).leases).toEqual({ held: 0, active: 0, uncertain: 0 })
    } finally { await f.close() }
  })

  it('does not activate after a concurrent quota downgrade at arm', async () => {
    const f = await ownerFixture()
    const original = PoolStore.prototype.armLease
    const arm = vi.spyOn(PoolStore.prototype, 'armLease').mockImplementation(function (this: PoolStore, ...args) {
      const row = this.getAccount('nanoPlan')!
      this.upsertAccountQuota('nanoPlan', { ...row, cap: 0, quotaRev: row.quotaRev + 1 }, Date.now())
      return original.apply(this, args)
    })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      expect((await f.post(token)).status).toBe(503)
      expect(arm).toHaveBeenCalledOnce()
      expect(arm.mock.calls[0]![3]).toBeUndefined()
      expect(f.sent).toHaveLength(0)
      expect(f.lines.seatsOut()).toBe(0)
    } finally { arm.mockRestore(); await f.close() }
  })
})
