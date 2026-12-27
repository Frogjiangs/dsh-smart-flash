/** 给桥接器的错误码是从文字里认的。别的线路只是满着时，「另有 1 条暂时用不了（余额不足）」不该变成这次失败的码。 */
import { describe, expect, it } from 'vitest'
import { noLineError, safeFailure, tell, toldOf, type NoLine } from '../../../subscription/failures.ts'

type Failure = Parameters<typeof safeFailure>[0]
const full: NoLine = { lines: 3, full: 2, out: ['billing'], waitedS: 120 }
const alone = (no: NoLine) => { const e = noLineError(no); return safeFailure(tell({ code: 'SMART_FLASH_LIVE_NO_ROUTE', message: e.message }, toldOf(e))) }
/** One line failed, then the router had no other (step.ts handoverFailure). */
const after = (from: Failure, no: NoLine) => {
  const e = noLineError(no), then = tell({ code: 'SMART_FLASH_LIVE_NO_ROUTE', message: e.message }, toldOf(e))
  return safeFailure(tell({ ...from, message: `${from.message}；${then.message}` }, { from, then }))
}

describe('给桥接器的错误码：只说这次为什么没发成', () => {
  it('没轮到：没有公开码（桥接器说没有可用线路），用户仍读得到另外那条余额不足', () => {
    const f = alone(full)
    expect(f.publicCode).toBeUndefined()
    expect(f.message).toContain('余额不足')
  })
  it('自己这条失败了，别的满着：码是自己这条的', () => {
    expect(after({ code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:443' }, full).publicCode).toBe('UPSTREAM_UNAVAILABLE')
    expect(after({ code: 'RATE_LIMIT', status: 429, message: 'Too many requests' }, full).publicCode).toBe('RATE_LIMITED')
    expect(after({ code: 'PAYMENT_REQUIRED', status: 402, message: 'Payment required' }, full).publicCode).toBe('HTTP_402')
  })
  it('自己这条失败了，别的都用不了、其中一个欠费：码还是自己这条的', () => {
    const out: NoLine = { lines: 2, full: 0, out: ['rate', 'billing'] }
    expect(after({ code: 'AUTH', status: 401, message: 'Invalid API key' }, out).publicCode).toBe('HTTP_401')
    expect(after({ code: 'RATE_LIMIT', status: 429, message: 'Too many requests' }, out).publicCode).toBe('RATE_LIMITED')
    expect(after({ code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:443' }, out).publicCode).toBe('UPSTREAM_UNAVAILABLE')
  })
  it('只剩欠费的那条：仍是余额不足', () => {
    expect(alone({ lines: 1, full: 0, out: ['billing'] }).publicCode).toBe('HTTP_402')
  })
})
