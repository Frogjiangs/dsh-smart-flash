/** atk032/sb · S7 端到端（真实插件）：订阅全满、官方账号线开着时，压缩/标题/自动审阅等辅助请求官方 0 发；
 * 同一套配置下主请求才走官方，并显式带用户档位（不选=Max，选 off=disabled），不落入 DSH 默认 high。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeOpenedHosts, holdSse, holdSubscriptionSeat, makeAccountHost,
} from './account-harness.ts'

afterEach(async () => {
  vi.restoreAllMocks()
  await closeOpenedHosts()
})

/** Go fixed 1 seat held; Ollama off; official account line on and ready. */
async function makeFullSubscriptionsHost() {
  const h = await makeAccountHost({ subReply: call => holdSse(call.body.model) })
  try {
    await h.waitAccount()
    const view = await h.invoke({ kind: 'read' })
    const plan = {
      ...view.endpointPlan,
      endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
    }
    await h.invoke({ kind: 'saveEndpoints', plan })
    await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const hold = await holdSubscriptionSeat(h, 's7-hold')
    expect(h.counters.messages, 'hold goes to the subscription, not official').toBe(0)
    expect(h.host.requests.length).toBeGreaterThanOrEqual(1)
    return { h, hold }
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('S7 · 辅助请求只走订阅；主请求显式档位（真实插件端到端）', () => {
  it('compaction / title / auto-review 在订阅全满时官方 0 发（替身 prepareCalls 0），主请求才走官方且档位是 Max 不是 high', async () => {
    const { h, hold } = await makeFullSubscriptionsHost()
    try {
      await h.invoke({ kind: 'read' })
      await h.createSession('s7-main')
      await h.createSession('s7-aux')
      for (const purpose of ['compaction', 'title', 'auto-review']) {
        const res = await h.send('s7-aux', { purpose, timeoutMs: 350 })
        // The auxiliary call may time out queued (compaction) or be dropped (title/auto-review); either way it must not pay.
        expect(res.text, `purpose=${purpose}`).not.toContain('ACCOUNT-REPLY')
      }
      expect(h.counters.messages, 'auxiliary requests must never reach the official account line').toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(0)

      // Control: the same setup's ordinary main request does use the official account line.
      const main = await h.send('s7-main', { timeoutMs: 5000 })
      expect(main.error).toBeUndefined()
      expect(main.finish?.reason.kind).toBe('stop')
      expect(main.text).toBe('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.double.requests).toHaveLength(1)
      const body = h.double.requests[0]!.body
      expect(body['model']).toBe('deepseek-flash')
      expect(body['thinking']).toEqual({ type: 'enabled' })
      // No level chosen → Max per LEAD-DECISIONS 1, not DSH's own default `high`.
      expect(body['output_config']).toEqual({ effort: 'max' })
      expect(body['max_tokens']).toBe(64)
      expect(h.host.requests).toHaveLength(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('主请求显式选 off：官方 body 是 thinking disabled 且没有 output_config', async () => {
    const { h, hold } = await makeFullSubscriptionsHost()
    try {
      await h.createSession('s7-off')
      const res = await h.send('s7-off', { reasoningEffort: 'off', timeoutMs: 5000 })
      expect(res.error).toBeUndefined()
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.double.requests).toHaveLength(1)
      const body = h.double.requests[0]!.body
      expect(body['thinking']).toEqual({ type: 'disabled' })
      expect(Object.hasOwn(body, 'output_config')).toBe(false)
    } finally {
      await hold.release()
      await h.close()
    }
  })
})
