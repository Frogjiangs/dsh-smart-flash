/** atk032 sc · S12（花钱轴）: 订阅全满时，T3 的工作（无论是否挂 observeWait）、只带标记的 T3 旁观会话、起标题均严禁走官方（0.5.0 INV-04.3）；
 * 仅普通前台用户会话允许在订阅全满时溢出官方。 */
import { afterEach, describe, expect, it } from 'vitest'
import { textReply } from '../../service/host-fixture.ts'
import { closeOpenHosts, holdSse, makeAccountHost, messagesText } from './harness.ts'

afterEach(closeOpenHosts)

const textOf = (chunks: readonly { type?: string; text?: string }[]): string =>
  chunks.flatMap(c => c.type === 'text-delta' ? [c.text ?? ''] : []).join('')

async function makeFullHost() {
  const h = await makeAccountHost({
    subReply: call => String(JSON.stringify(call.body.messages)).includes('TEST_ONLY hold seat')
      ? holdSse(call.body.model)
      : textReply(call.body.model, 'SUB-REPLY'),
    messagesReply: () => messagesText('OFFICIAL-EXCEPTION-REPLY'),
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
    expect(h.counters.messages, 'hold went to the subscription, not official').toBe(0)
    return { h, hold }
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('S12 · 订阅全满、官方开着：T3 的工作与可丢弃辅助请求官方 0 发', () => {
  it('T3 工作会话（无 Bridge 标记，如重启后孤立的 t3-*）：官方 0 发，等待/报错而不付钱', async () => {
    const { h, hold } = await makeFullHost()
    try {
      await h.host.create('t3-sc-orphan')
      const res = await h.send({ sessionId: 't3-sc-orphan', timeoutMs: 350 })
      const last = res.last as { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } | undefined
      console.log('[sc][s12-orphan]', JSON.stringify({
        last: last ?? null,
        error: res.error instanceof Error ? res.error.message : null,
        officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls, requests: h.double.requests.length,
      }))
      expect(h.counters.messages, 'T3 orphan official 0').toBe(0)
      expect(h.double.prepareCalls).toBe(0)
      expect(h.double.requests).toHaveLength(0)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('带 Bridge 标记但没有 wait 观察者（只旁观的 T3，如子智能体）：官方 0 发', async () => {
    const { h, hold } = await makeFullHost()
    try {
      await h.host.create('t3-sc-watch')
      const stopMark = h.service().observeDispatch('t3-sc-watch', () => {}, { subscriptionOnly: true })
      try {
        const res = await h.send({ sessionId: 't3-sc-watch', timeoutMs: 350 })
        console.log('[sc][s12-watch-only]', JSON.stringify({
          last: res.last ?? null,
          error: res.error instanceof Error ? res.error.message : null,
          officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
        }))
        expect(h.counters.messages, 'watch-only T3 official 0').toBe(0)
        expect(h.double.prepareCalls).toBe(0)
        expect(h.double.requests).toHaveLength(0)
      } finally {
        stopMark()
      }
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('0.5.0 INV-04.3：Bridge 正在发送的 t3-* 会话（标记 + wait 观察者）订阅全满时仍严禁付费（0 发）；普通前台会话正对照可溢向官方', async () => {
    const { h, hold } = await makeFullHost()
    try {
      await h.host.create('t3-sc-send')
      const stopMark = h.service().observeDispatch('t3-sc-send', () => {}, { subscriptionOnly: true })
      const stopWait = h.service().observeWait('t3-sc-send', () => {})
      try {
        const first = await h.send({ sessionId: 't3-sc-send', timeoutMs: 350 })
        console.log('[sc][s12-sending-no-pay]', JSON.stringify({
          text: textOf(first.chunks), last: first.last, officialFetches: h.counters.messages,
          prepareCalls: h.double.prepareCalls, requests: h.double.requests.length,
        }))
        expect(first.last).not.toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        expect(h.counters.messages, 'INV-04.3: observeWait never bypasses subscriptionOnly').toBe(0)
        expect(h.double.prepareCalls).toBe(0)
        expect(h.double.requests).toHaveLength(0)
      } finally {
        stopWait()
      }
      // Bridge let go of the wait watcher: the same t3-* session must still never pay.
      const second = await h.send({ sessionId: 't3-sc-send', timeoutMs: 350 })
      stopMark()
      console.log('[sc][s12-audience-cleanup]', JSON.stringify({
        last: second.last ?? null,
        error: second.error instanceof Error ? second.error.message : null,
        officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
      }))
      expect(h.counters.messages, 'after Bridge let go: official still 0').toBe(0)
      expect(h.double.prepareCalls).toBe(0)
      // 正对照：同一满载状态下，普通前台用户会话可以溢向官方 1 次。
      const owner = await h.send({ sessionId: h.sid, timeoutMs: 4000 })
      expect(owner.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(textOf(owner.chunks)).toContain('OFFICIAL-EXCEPTION-REPLY')
      expect(h.counters.messages, 'control: foreground owner overflows to official once').toBe(1)
      expect(h.double.prepareCalls).toBe(1)
      expect(h.double.requests).toHaveLength(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('两个订阅空位都在时：Bridge 发送中的 t3-* 也走订阅，官方 0 发（只在最多只剩用户本人那座时才付）', async () => {
    const h = await makeAccountHost({
      subReply: call => textReply(call.body.model, 'SUB-FREE-ANSWER'),
      messagesReply: () => messagesText('OFFICIAL-SHOULD-NOT-BE-CALLED'),
    })
    try {
      await h.waitAccount()
      const view = await h.invoke()
      const plan = {
        ...view.endpointPlan,
        endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
      }
      await h.invoke({ kind: 'saveEndpoints', plan })
      await h.enableOfficial(false)
      await h.waitOfficialReady()
      const before = await h.invoke()
      const go = before.endpoints.find(e => e.route === 'go')!
      console.log('[sc][s12-two-free]', JSON.stringify({ go: { limit: go.limit, inFlight: go.inFlight, state: go.state } }))
      expect(go.limit - go.inFlight, 'at least two free subscription seats').toBeGreaterThanOrEqual(2)
      await h.host.create('t3-sc-send2')
      const stopMark = h.service().observeDispatch('t3-sc-send2', () => {}, { subscriptionOnly: true })
      const stopWait = h.service().observeWait('t3-sc-send2', () => {})
      try {
        const res = await h.send({ sessionId: 't3-sc-send2', timeoutMs: 4000 })
        console.log('[sc][s12-two-free-result]', JSON.stringify({
          text: textOf(res.chunks), last: res.last, officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
        }))
        expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        expect(textOf(res.chunks)).toContain('SUB-FREE-ANSWER')
        expect(h.counters.messages, 'two free seats: never pays').toBe(0)
        expect(h.double.prepareCalls).toBe(0)
      } finally {
        stopWait()
        stopMark()
      }
    } finally {
      await h.close()
    }
  })
})
