/** atk032 sc · S16（花钱轴）: 账号模型列表拒绝 deepseek-flash（照 DSH listed-catalog.ts 的 refuseListedModel：
 * prepareCall 里抛 MODEL_UNSUPPORTED / CLIENT_UPGRADE_REQUIRED），或列表里没有它（resolveModel/prepareCall 抛 UNKNOWN_MODEL）。
 * 过线：0 发；这一步报错或换线；每步只本地失败 1 次，不会在本地每一步反复重试成死循环（记录实际结局与耗时）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { stopwatch } from '../../clock.ts'
import { LlmError, type PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import { MessagesDouble, type MessagesDoubleOptions } from '../../official-balance/messages-double.ts'
import { ACCOUNT_MODEL } from '../../../../subscription/account-line.ts'
import { closeOpenHosts, makeAccountHost } from './harness.ts'

afterEach(closeOpenHosts)

/** DSH refuseListedModel at prepareCall: throws before any request is serialized or fetched. */
class RefusingDouble extends MessagesDouble {
  readonly code: string
  constructor(opts: MessagesDoubleOptions, code: string) {
    super(opts)
    this.code = code
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    await super.prepareCall(provider, model, signal)
    throw new LlmError(`DeepSeek model "${model}" is not supported by DeepSeek Harness; current version is 0.3.0-rc.2`, this.code)
  }
}

/** The account model list omits deepseek-flash: neither model resolution nor prepareCall admits it. */
class NoModelDouble extends MessagesDouble {
  constructor(opts: MessagesDoubleOptions) { super(opts) }
  override async resolveModel(_provider: string, model: string): Promise<never> {
    throw new LlmError(`DeepSeek model "${model}" is not in the account model list`, 'UNKNOWN_MODEL')
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    await super.prepareCall(provider, model, signal)
    throw new LlmError(`DeepSeek model "${model}" is not in the account model list`, 'UNKNOWN_MODEL')
  }
}

type FailureShape = { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } }

describe('S16 · 账号模型列表拒绝/不给 deepseek-flash：0 发，不进入本地失败重试死循环', () => {
  it.each(['MODEL_UNSUPPORTED', 'CLIENT_UPGRADE_REQUIRED'])('refuseListedModel %s：prepareCall 抛错，官方 0 发，报错并停住这条线，下一步不再试', async (code) => {
    const h = await makeAccountHost({ doubleOverride: ctx => new RefusingDouble({ ctx }, code) })
    try {
      await h.waitAccount()
      await h.enableOfficial(true) // subscriptions off: the account official line is the only line
      await h.waitOfficialReady()
      const t0 = performance.now()
      const first = await h.send({ timeoutMs: 4000 })
      const ms1 = Math.round(performance.now() - t0)
      const last = first.last as FailureShape | undefined
      const view = await h.view()
      console.log('[sc][s16-refuse-1]', JSON.stringify({
        code, ms: ms1, last, error: first.error instanceof Error ? first.error.message : first.error,
        officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls, requests: h.double.requests.length,
        receipts: view.receipts.map(r => ({ route: r.route, state: r.state, reason: r.reason })),
      }))
      expect(h.counters.messages, 'refused model: official fetch 0').toBe(0)
      expect(h.double.requests, 'refused model: 0 official requests recorded').toHaveLength(0)
      expect(h.double.prepareCalls, 'one local prepareCall per step').toBe(1)
      expect(last?.type).toBe('finish')
      expect(last?.reason?.kind).toBe('error')
      expect(last?.reason?.failure?.code).toBe(code)
      expect(view.receipts.at(-1), 'the line is paused for its model, no unknown/cancelled charge').toMatchObject({ route: 'deepseek-api', state: 'refused' })

      // Second step: the line is paused by now, so it is not even tried; still 0 fetches, returns promptly.
      const took = stopwatch()
      const second = await h.send({ timeoutMs: 4000 })
      const ms2 = Math.round(took())
      console.log('[sc][s16-refuse-2]', JSON.stringify({
        code, ms: ms2, last: second.last, officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
      }))
      expect(h.counters.messages).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls, 'second step: the paused line is left alone').toBe(1)
      expect((second.last as FailureShape | undefined)?.reason?.kind).toBe('error')
      expect((second.last as FailureShape | undefined)?.reason?.failure?.code).toBe('SMART_FLASH_LIVE_NO_ROUTE')
      expect(ms2).toBeLessThan(2000)
    } finally { await h.close() }
  })

  it('列表里没有 deepseek-flash（resolveModel / prepareCall 都拒 UNKNOWN_MODEL）：0 发，报错并停住这条线，不死循环', async () => {
    const h = await makeAccountHost({ doubleOverride: ctx => new NoModelDouble({ ctx }) })
    try {
      await h.waitAccount()
      await h.enableOfficial(true)
      await h.waitOfficialReady()
      const t0 = performance.now()
      const first = await h.send({ timeoutMs: 4000 })
      const ms1 = Math.round(performance.now() - t0)
      const last = first.last as FailureShape | undefined
      const view = await h.view()
      console.log('[sc][s16-nomodel-1]', JSON.stringify({
        model: ACCOUNT_MODEL, ms: ms1, last, error: first.error instanceof Error ? first.error.message : first.error,
        officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls, requests: h.double.requests.length,
        receipts: view.receipts.map(r => ({ route: r.route, state: r.state, reason: r.reason })),
      }))
      expect(h.counters.messages).toBe(0)
      expect(h.double.requests).toHaveLength(0)
      expect(h.double.prepareCalls).toBe(1)
      expect(last?.type).toBe('finish')
      expect(last?.reason?.kind).toBe('error')
      expect(last?.reason?.failure?.code).toBe('UNKNOWN_MODEL')
      expect(view.receipts.at(-1)).toMatchObject({ route: 'deepseek-api', state: 'refused' })

      const took = stopwatch()
      const second = await h.send({ timeoutMs: 4000 })
      const ms2 = Math.round(took())
      console.log('[sc][s16-nomodel-2]', JSON.stringify({
        ms: ms2, last: second.last, officialFetches: h.counters.messages, prepareCalls: h.double.prepareCalls,
      }))
      expect(h.counters.messages).toBe(0)
      expect(h.double.prepareCalls).toBe(1)
      expect((second.last as FailureShape | undefined)?.reason?.kind).toBe('error')
      expect((second.last as FailureShape | undefined)?.reason?.failure?.code).toBe('SMART_FLASH_LIVE_NO_ROUTE')
      expect(ms2).toBeLessThan(2000)
    } finally { await h.close() }
  })
})
