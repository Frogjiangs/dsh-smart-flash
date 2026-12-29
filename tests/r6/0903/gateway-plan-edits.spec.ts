import { expect, it } from 'vitest'
import { LIVE_CODES, safeFailure } from '../../../subscription/failures.ts'
import { done, frame, ownerFixture } from '../0617/owner/fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>

it.each(['name', 'name+switch', 'name+provider', 'name+limit', 'name+key', 'close+reopen', 'no changes'] as const)(
  'at send time only a verified display name edit leaves a pending gateway request intact (%s)', async change => {
    const sent: string[] = []
    const f: Fixture = await ownerFixture({ transport: async function* (_, binding, admit) {
      const plan = f.store.read()
      const row = plan.endpoints.find(e => e.id === binding.ep.id)!
      const group = plan.groups.find(g => g.id === row.group)!
      if (change !== 'no changes') group.label = row.label = 'Personal account'
      if (change === 'name+switch' || change === 'close+reopen') row.enabled = false
      if (change === 'name+provider') row.providerRef = 'another'
      if (change === 'name+limit') group.limit++
      if (change === 'name+key') f.config.seq++
      const saved = f.store.save(plan)
      if (change === 'close+reopen') {
        saved.endpoints.find(e => e.id === row.id)!.enabled = true
        f.store.save(saved)
      }
      if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
      sent.push(binding.ep.id)
      yield Buffer.from(frame({ content: 'ok' }) + done)
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = await f.post(token)
      expect([res.status, sent]).toEqual(change === 'name' ? [200, ['nanoPlan']] : [503, []])
      expect(f.lines.seatsOut()).toBe(0)
    } finally { await f.close() }
  })
it('explains a withdrawn request without suggesting a restart', () => {
  const failure = { code: LIVE_CODES.NOT_ADMITTED, message: 'withdrawn' }
  const zh = safeFailure(failure).message
  const en = safeFailure(failure, [], [], 'en').message
  expect(zh).toMatch(/没有发出.*账号/)
  expect(zh).not.toMatch(/重启|内部出错/)
  expect(en).toMatch(/not sent.*account/i)
  expect(en).not.toMatch(/restart|[\u4e00-\u9fa5]/i)
})
