/** atk032 sc · S13（花钱轴）: 一轮工具链的上一步由官方账号线产生（历史偏好官方 deepseek-account/deepseek-flash），
 * 这时订阅有空位 → 续轮必须走订阅，官方 0 发。第一步真的由官方 Messages 回答一个 tool_use，第二步用该回复 + 工具结果续轮。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { analyzeHistory } from '../../../../subscription/history.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { GO_MODEL, textReply } from '../../service/host-fixture.ts'
import { prompt, result } from '../../history/messages.ts'
import { closeOpenHosts, holdSse, makeAccountHost, messagesToolCall, waitFor } from './harness.ts'

afterEach(closeOpenHosts)

const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')

describe('S13 · 上一步官方产生（偏好官方）而订阅有空位：续轮走订阅', () => {
  it('官方先答 tool_use（订阅满座），释放订阅座位后同一轮工具链的续轮走订阅、官方仍只 1 发', async () => {
    const h = await makeAccountHost({
      subReply: call => String(JSON.stringify(call.body.messages)).includes('TEST_ONLY hold seat')
        ? holdSse(call.body.model)
        : textReply(call.body.model, 'SUB-CONTINUATION-REPLY'),
      messagesReply: () => messagesToolCall('toolu_sc_1', 'sc_tool', { value: 'x' }),
    })
    try {
      await h.waitAccount()
      const first = await h.invoke()
      const plan = {
        ...first.endpointPlan,
        endpoints: first.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
      }
      await h.invoke({ kind: 'saveEndpoints', plan })
      await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
      await h.enableOfficial(false)
      await h.waitOfficialReady()

      // Step 1: subscriptions full (the only Go seat is held) -> the user's fresh message overflows to the official line.
      const hold = await h.holdSubscriptionSeat('s13-hold')
      try {
        await h.host.create('s13-main')
        const step1 = await h.send({ sessionId: 's13-main', messages: [prompt('TEST_ONLY tool please')], timeoutMs: 4000 })
        const finish1 = step1.last as (StreamChunk & { type: 'finish'; replayState?: unknown }) | undefined
        console.log('[sc][s13-step1]', JSON.stringify({
          last: step1.last, officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
          requests: h.double.requests.length, receipts: (await h.view('s13-main')).receipts.at(-1),
        }))
        expect(finish1?.type).toBe('finish')
        expect(finish1?.reason).toMatchObject({ kind: 'tool-calls' })
        expect(h.counters.messages).toBe(1)
        expect(h.double.prepareCalls).toBe(1)

        // Rebuild the assistant message exactly as the host stores it (logical envelope from the actual finish chunk).
        const blocks = step1.chunks.flatMap(c => c.type === 'block-end' ? [c.block] : [])
        const assistant = createAssistantMessage({
          content: blocks,
          source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState: finish1!.replayState },
        })
        const history = [prompt('TEST_ONLY tool please'), assistant, result('toolu_sc_1', 'TOOL-RESULT')]
        const analyzed = analyzeHistory(history)
        const receipt1 = (await h.view('s13-main')).receipts.at(-1)
        console.log('[sc][s13-pin]', JSON.stringify({
          blocks: blocks.map(b => (b as { type: string }).type), pin: analyzed.pin, receipt1,
          finishReplayState: finish1!.replayState,
        }))
        expect(analyzed.pin).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash', index: 1, need: 'tool' })
        expect(receipt1?.route).toBe('deepseek-api')

        // Release the subscription seat: now a subscription line has room (preference still points at the official provider).
        await hold.release()
        await waitFor(async () => {
          const v = await h.view('s13-main')
          const go = v.endpoints.find(e => e.route === 'go')
          return go?.state === 'ready' && go?.inFlight === 0 ? v : undefined
        }, 'go seat free again', 4000)

        const subCallsBefore = h.host.requests.length
        const step2 = await h.send({ sessionId: 's13-main', messages: history, timeoutMs: 4000 })
        const v2 = await h.view('s13-main')
        console.log('[sc][s13-step2]', JSON.stringify({
          last: step2.last, text: textOf(step2.chunks), officialFetches: h.counters.messages,
          prepareCalls: h.double.prepareCalls, officialRequests: h.double.requests.length,
          subCallsBefore, subCallsAfter: h.host.requests.length, lastSubModel: h.host.requests.at(-1)?.body.model,
          lastSubUrl: h.host.requests.at(-1)?.url, receipts: v2.receipts.map(r => ({ route: r.route, state: r.state })),
        }))
        expect(step2.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        expect(textOf(step2.chunks)).toContain('SUB-CONTINUATION-REPLY')
        expect(h.counters.messages, 'continuation: official fetch stays at 1').toBe(1)
        expect(h.double.prepareCalls, 'continuation: official prepareCall stays at 1').toBe(1)
        expect(h.double.requests).toHaveLength(1)
        expect(h.host.requests.length, 'continuation used the subscription wire').toBe(subCallsBefore + 1)
        expect(h.host.requests.at(-1)?.body.model).toBe(GO_MODEL)
        expect(v2.receipts.at(-1)?.route, 'continuation receipt is a subscription route').toBe('go')
      } finally {
        try { await hold.release() } catch { /* TEST_ONLY */ }
      }
    } finally {
      await h.close()
    }
  })
})
