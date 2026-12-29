// Claude Code and Gemini CLI now and then got a 503 with "or an account has just changed". Nothing had changed but the time and the
// percentage of a new quota reading, which came in while the request looked up its key and the address of the provider.
import assert from 'node:assert/strict'
import test from 'node:test'
import { done, frame, meter, ownerFixture } from '../0617/owner/fixture.ts'

async function ask(t, change) {
  let f
  f = await ownerFixture({ resolveCredential: async ref => {
    for (const meter of Object.values(f?.meters ?? {})) change(meter)
    return { value: 'offline-key-' + ref }
  } })
  t.after(() => f.close())
  const { token } = await f.issue('hermes', 'openai-chat'), answer = await f.post(token)
  await answer.text()
  return [answer.status, f.sent.length]
}

test('a request goes out although a new quota reading comes in just before', async t => {
  assert.deepEqual(await ask(t, meter => { meter.checkedAt = Date.now() + 1; for (const w of meter.windows ?? []) w.percent = 21 }), [200, 1])
})

test('nothing is sent when that reading says the quota is used up', async t => {
  assert.deepEqual(await ask(t, meter => { for (const w of meter.windows ?? []) Object.assign(w, { percent: 100, status: 'exhausted' }) }), [503, 0])
})

for (const [change, expected] of [['refresh', 1], ['exhausted', 0], ['overage', 0], ['revoked', 0]]) {
  test('the final check before sending sees a metered account change: ' + change, async t => {
    let attempts = 0, sent = 0
    const f = await ownerFixture({ transport: async function* (_, __, admit) {
      if (change === 'revoked') await f.command({ kind: 'setGatewayMeteredPools', allow: false })
      else {
        f.meters.go = meter()
        if (change === 'exhausted') Object.assign(f.meters.go.windows[0], { percent: 100, status: 'exhausted' })
        if (change === 'overage') f.meters.go.allowOverage = true
        await f.lines.verify('go')
      }
      attempts++
      if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
      sent++
      yield Buffer.from(frame({ content: 'fixture' }) + done)
    } })
    t.after(() => f.close())
    const plan = f.lines.endpointPlan()
    plan.endpoints.find(ep => ep.id === 'nanoPlan').enabled = false
    f.lines.save(plan)
    await f.lines.verify('go')
    assert.equal((await f.command({ kind: 'setGatewayMeteredPools', allow: true })).allowMeteredPools, true)
    const { token } = await f.issue('hermes', 'openai-chat')
    const answer = await f.post(token)
    await answer.text()
    assert.deepEqual([attempts, sent, answer.ok], [1, expected, expected === 1])
  })
}
