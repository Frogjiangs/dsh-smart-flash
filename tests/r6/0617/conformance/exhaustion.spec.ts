import assert from 'node:assert/strict'
import { test } from 'vitest'
import { nanoMeter, ownerFixture } from '../owner/fixture.ts'
import { client, json, prompt, upstreamText } from './transcripts.ts'

test('exhaustion, withdrawn proof and provider rebinding cannot switch a gateway client to paid capacity', async () => {
  const sent: string[] = []
  const f = await ownerFixture({ limit: 1, async *transport(_, binding, admit) {
    assert.ok(admit())
    sent.push(binding.ep.id)
    yield* upstreamText()
  } })
  try {
    const { lines } = f
    const status = () => f.command({ kind: 'gatewayStatus' })
    const { token } = await f.issue('hermes', 'openai-chat')
    const cli = client('hermes', 'chat', Number(new URL(f.baseUrl).port), token)
    const view = () => lines.view('dsh-main')
    const initial = view()
    assert.ok(lines.isOfficialEnabled())
    assert.ok(initial.endpoints.some(e => e.route === 'deepseek-api' && e.enabled && e.paidApproved && e.state === 'ready'))
    assert.ok(initial.endpoints.some(e => e.id === 'go' && e.enabled))
    assert.equal((await status()).allowMeteredPools, false)

    async function denied() {
      const before = view(), count = sent.length
      assert.deepEqual((await json(await cli.get())).data, [])
      const res = await cli.post(prompt.chat)
      assert.ok([403, 503].includes(res.status))
      await json(res, res.status)
      assert.equal(sent.length, count)
      assert.ok(lines.isOfficialEnabled())
      const after = view()
      assert.equal(after.pick, initial.pick)
      assert.equal(after.active, initial.active)
      assert.deepEqual(after.receipts, initial.receipts)
      assert.deepEqual(after.capacity, before.capacity)
      assert.equal(after.capacity.totalInFlight, 0)
      assert.ok(after.capacity.totalEffectiveLimit > 0)
      assert.equal(lines.seatsOut(), 0)
      assert.equal(lines.queued(), 0)
      assert.deepEqual((await status()).leases, { held: 0, active: 0, uncertain: 0 })
    }

    await json(await cli.post(prompt.chat))
    assert.deepEqual(sent, ['nanoPlan'])
    const plan = lines.endpointPlan()
    plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
    lines.save(plan)
    f.meters.nano = nanoMeter(100, true)
    await lines.verify('nano')
    await denied()

    f.meters.nano = nanoMeter(10, true)
    await lines.verify('nano')
    await json(await cli.post(prompt.chat))
    assert.deepEqual(sent, ['nanoPlan', 'nano'])

    f.meters.nano = nanoMeter(10, false)
    lines.invalidateQuotaProofs()
    await lines.verify('nano')
    await denied()
    const restored = lines.endpointPlan()
    restored.endpoints.find(e => e.id === 'nanoPlan')!.enabled = true
    f.meters.nanoPlan = nanoMeter(20, false)
    lines.save(restored)
    await denied()
    f.meters.nanoPlan = nanoMeter(20, true)
    await lines.verify('nanoPlan')
    assert.equal((await status()).models.length, 1)
    const original = f.profiles.nanoPlan.baseURL
    f.profiles.nanoPlan.baseURL = 'https://api.nano-gpt.com/v1'
    await denied()
    lines.invalidateProviders()
    await denied()
    f.profiles.nanoPlan.baseURL = original
    f.meters.nanoPlan = nanoMeter(20, false)
    lines.invalidateProviders()
    await denied()
    f.meters.nanoPlan = nanoMeter(20, true)
    await lines.verify('nanoPlan')
    await json(await cli.post(prompt.chat))
    assert.deepEqual(sent, ['nanoPlan', 'nano', 'nanoPlan'])
    assert.ok(!f.reads.includes('ark'))
    assert.deepEqual(f.resolved, ['TEST_nanoPlan', 'TEST_nano', 'TEST_nanoPlan'])
    assert.equal(lines.isOfficialEnabled(), true)
    assert.equal(lines.seatsOut(), 0)
    assert.equal(view().pick, initial.pick)
    assert.deepEqual(view().receipts, initial.receipts)
  } finally {
    await f.close()
  }
})
