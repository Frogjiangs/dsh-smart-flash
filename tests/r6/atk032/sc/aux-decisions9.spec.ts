/** atk032 sc · LEAD-DECISIONS 9（花钱轴）: 官方开着、订阅全满时，起标题 / 压缩 / 自动审阅三种辅助请求官方都是 0 发；
 * 同配置的普通主请求仍能走官方（证明官方线当时确实可用）。纯离线 hostFixture + MessagesDouble + fetch 计数桩。 */
import { afterEach, describe, expect, it } from 'vitest'
import { textReply } from '../../service/host-fixture.ts'
import { MESSAGES_URL, closeOpenHosts, holdSse, makeAccountHost } from './harness.ts'

afterEach(closeOpenHosts)

async function makeFullHost() {
  const h = await makeAccountHost({
    subReply: call => String(JSON.stringify(call.body.messages)).includes('TEST_ONLY hold seat')
      ? holdSse(call.body.model)
      : textReply(call.body.model, 'SUB-REPLY'),
  })
  try {
    await h.waitAccount()
    const view = await h.invoke()
    const plan = {
      ...view.endpointPlan,
      endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
    }
    await h.invoke({ kind: 'saveEndpoints', plan })
    await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const hold = await h.holdSubscriptionSeat('owner-hold')
    return { h, hold }
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('LEAD-DECISIONS 9 · 辅助请求一律只走订阅（官方开着、订阅全满）', () => {
  it.each([
    ['session-title', '起标题'],
    ['compaction', '压缩'],
    ['auto-review', '自动审阅'],
  ] as const)('%s（%s）: 官方 0 发、替身 prepareCall 0 次、官方请求 0 条', async (purpose) => {
    const { h, hold } = await makeFullHost()
    try {
      const res = await h.send({ purpose, timeoutMs: 400 })
      const last = res.last as { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } | undefined
      const outcome = {
        purpose,
        finish: last?.type === 'finish' ? last.reason?.kind : undefined,
        code: last?.reason?.failure?.code,
        message: last?.reason?.failure?.message ?? (res.error instanceof Error ? res.error.message : undefined),
        officialFetches: h.counters.messages,
        prepareCalls: h.double.prepareCalls,
        requests: h.double.requests.length,
      }
      console.log('[sc][aux-full]', JSON.stringify(outcome))
      expect(h.counters.messages, `${purpose} 官方 Messages fetch 0 次`).toBe(0)
      expect(h.double.prepareCalls, `${purpose} 替身 prepareCall 0 次`).toBe(0)
      expect(h.double.requests, `${purpose} 官方请求 0 条`).toHaveLength(0)
      expect(h.counters.urls.filter(u => u === MESSAGES_URL), `${purpose} URL 记录 0`).toHaveLength(0)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('对照：同一配置下不带 purpose 的主请求仍走官方 1 发（证明官方线可用）', async () => {
    const { h, hold } = await makeFullHost()
    try {
      const normal = await h.send({ timeoutMs: 4000 })
      console.log('[sc][aux-control]', JSON.stringify({
        last: normal.last, officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
      }))
      expect(normal.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.counters.messages).toBe(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it.each([
    ['session-title'],
    ['compaction'],
    ['auto-review'],
  ] as const)('订阅全关、官方开着：%s 也不落到官方（官方 0 发）', async (purpose) => {
    const h = await makeAccountHost()
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const res = await h.send({ purpose, timeoutMs: 400 })
      const last = res.last as { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } | undefined
      console.log('[sc][aux-nosub]', JSON.stringify({
        purpose,
        last: last,
        error: res.error instanceof Error ? res.error.message : undefined,
        officialFetches: h.counters.messages,
        prepareCalls: h.double.prepareCalls,
      }))
      expect(h.counters.messages).toBe(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      // Control: the same host's main request does use the official account line.
      const normal = await h.send({ timeoutMs: 4000 })
      expect(normal.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.counters.messages).toBe(1)
    } finally {
      await h.close()
    }
  })
})
