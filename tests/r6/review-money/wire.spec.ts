/** 只在假服务商记账。HTTP 200 后的错误是服务端写进数据流的，不是本机连不上它：已经接单、可能扣了钱，话说得再像没接单也不再去。
 * 只有真的 HTTP 状态码（503 这类）才算没接单。来自复核席的反例，后面几种是照着补的。 */
import { afterEach, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../clock.ts'
import { answer, rig, type Answer } from '../service/not-sent-rig.ts'
import { makeAccountHost, MESSAGES_URL, officialPlan, seedPlan, waitOfficialReady } from '../atk032/i/account-host.ts'
import { messagesInBandError, messagesText, messagesError } from '../official-balance/messages-double.ts'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const cases = [
  ['流中后端连接失败', 'connect ECONNREFUSED 10.0.0.2:443', 1],
  ['流中后端域名查不到', 'getaddrinfo ENOTFOUND model.internal', 1],
  ['流中报服务过载', '503 Service Unavailable', 1],
  ['流中读失败', 'read ENETUNREACH', 1],
  ['流中报太频繁', '429 Too Many Requests', 1],
  ['流中报密钥不对', '401 Unauthorized', 1],
  ['流中报没有权限', '403 Forbidden', 1],
  ['流中报没有这个模型', '404 model not found', 1],
  ['流中报余额不足', '402 Insufficient Balance', 1],
  ['HTTP 500', 500, 1],
  ['HTTP 503', 503, 2],
  ['HTTP 429', 429, 2],
] as const
/** 登录账号那条：流里的错误还带着自己的名目。 */
const kindOf = (text: string) => ({ 429: 'rate_limit_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 503: 'overloaded_error' })[text.slice(0, 3)] ?? 'api_error'

it.each(cases)('登录账号 %s', async (name, failure, expected) => {
  const h = await makeAccountHost({ beforePlugin: home => seedPlan(home, officialPlan({ subscriptions: false, official: true, providerRef: 'deepseek-account' })) })
  try {
    await h.waitAccount()
    await waitOfficialReady(h)
    let sent = 0, metered = 0
    const original = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method !== 'POST' || req.url !== MESSAGES_URL) return original(input, init)
      if (++sent === 1 && typeof failure === 'number') return messagesError(failure, 'Server error')
      // messagesInBandError 自带 message_start / usage.input_tokens = 1
      metered++
      return sent === 1 ? messagesInBandError(kindOf(String(failure)), String(failure)) : messagesText('ok')
    })
    const useFake = failure === 429 || failure === 503
    if (useFake) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    let result!: Awaited<ReturnType<typeof h.send>>
    if (useFake) {
      let done = false
      const p = h.send().finally(() => { done = true })
      await clockUntil(() => done, 10_000)
      result = await p
      vi.useRealTimers()
    } else {
      result = await h.send()
    }
    console.log('[account]', name, { sent, metered, last: result.last, emitted: result.chunks.map(x=>x.type) })
    expect(sent).toBe(expected)
    expect(metered).toBeLessThanOrEqual(1)
  } finally { await h.close() }
}, 15000)

it.each(cases)('API Key %s', async (name, failure, expected) => {
  let accepted = 0
  const first: Answer = (res, call) => {
    if (call.index === 0 && typeof failure === 'number') return answer.status(failure, 'Server error')(res,call)
    accepted++
    if (call.index > 0) return answer.ok(res,call)
    res.writeHead(200, { 'content-type':'text/event-stream' })
    res.write('data: ' + JSON.stringify({ id: 'test', model:call.model, object:'chat.completion.chunk', choices:[{index:0,delta:{role:'assistant',content:''},finish_reason:null}] }) + '\n\n')
    res.end('data: ' + JSON.stringify({ error:{ type:'server_error', message:String(failure) } }) + '\n\n')
  }
  const t = await rig(first, { lines: ['official'] })
  try {
    const r = await t.ask().done()
    console.log('[key]', name, { accepted, calls:r.calls, end:r.end, retries:r.retries })
    expect(r.calls.length).toBe(expected)
    expect(accepted).toBeLessThanOrEqual(1)
  } finally { await t.close() }
})
