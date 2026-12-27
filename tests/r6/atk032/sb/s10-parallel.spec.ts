/** atk032/sb · S10 官方「最多并行路数」固定为 1、订阅全满（Go 唯一座位被占）、同时开 8 个会话：
 * 同一时刻在途的官方 Messages 请求不超过 1；8 个会话最终依次全部由官方账号线答完。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { messagesText } from '../../official-balance/messages-double.ts'
import {
  closeOpenedHosts, holdSse, holdSubscriptionSeat, makeAccountHost, sleep,
} from './account-harness.ts'

afterEach(async () => {
  vi.restoreAllMocks()
  await closeOpenedHosts()
})

describe('S10 · 官方固定 1 路 + 8 个会话并发', () => {
  it('同一时刻在途官方 Messages 请求 maxActive === 1，8 笔依次完成且无第二路订阅泄漏', async () => {
    let active = 0
    let maxActive = 0
    const events: string[] = []
    const encoder = new TextEncoder()
    const h = await makeAccountHost({
      subReply: call => holdSse(call.body.model),
      messagesReply: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        events.push(`start:${active}`)
        let finished = false
        const dec = () => {
          if (finished) return
          finished = true
          active--
          events.push(`end:${active}`)
        }
        const inner = messagesText('OFFICIAL-REPLY')
        const sse = await inner.text()
        const headers = { 'content-type': inner.headers.get('content-type') ?? 'text/event-stream' }
        let cancelled = false
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            await sleep(80)
            if (cancelled) return
            controller.enqueue(encoder.encode(sse))
            controller.close()
            dec()
          },
          cancel() { cancelled = true; dec() },
        })
        return new Response(body, { status: 200, headers })
      },
    })
    try {
      await h.waitAccount()
      const view = await h.invoke({ kind: 'read' })
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
      }
      await h.invoke({ kind: 'saveEndpoints', plan })
      await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      // Official max parallel = 1, set before the switch is turned on (default-overlay path).
      const officialGroup = await h.officialGroupId()
      await h.invoke({ kind: 'setLimitMode', groupId: officialGroup, mode: 'fixed', limit: 1 })
      await h.enableOfficial(false)
      await h.waitOfficialReady()
      const ready = await h.invoke({ kind: 'read' })
      expect(ready.groups?.find(g => g.id === officialGroup)?.limit).toBe(1)
      expect(ready.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.limit).toBe(1)

      // Subscriptions full: the only Go seat (fixed 1) is held by an unfinished stream.
      const hold = await holdSubscriptionSeat(h, 's10-hold')
      try {
        expect(h.counters.messages, 'hold goes to the subscription, not official').toBe(0)
        for (let i = 0; i < 8; i++) await h.createSession(`s10-s-${i}`)
        const runs = Array.from({ length: 8 }, (_, i) => h.send(`s10-s-${i}`, { timeoutMs: 10_000 }))
        const results = await Promise.all(runs)
        for (const [i, res] of results.entries()) {
          expect(res.error, `session ${i}`).toBeUndefined()
          expect(res.finish?.reason.kind, `session ${i}`).toBe('stop')
          expect(res.text, `session ${i}`).toBe('OFFICIAL-REPLY')
        }
        expect(h.counters.messages).toBe(8)
        expect(h.double.requests).toHaveLength(8)
        expect(maxActive, 'at most one in-flight official Messages request').toBe(1)
        expect(active).toBe(0)
        expect(events).toEqual(Array.from({ length: 8 }, () => ['start:1', 'end:0']).flat())
        // Only the held Go request ever reached a subscription wire; none of the 8 leaked elsewhere.
        expect(h.host.requests).toHaveLength(1)
        const after = await h.invoke({ kind: 'read' })
        expect(after.groups?.find(g => g.id === officialGroup)?.inFlight).toBe(0)
      } finally {
        await hold.release()
      }
    } finally {
      await h.close()
    }
  })
})
