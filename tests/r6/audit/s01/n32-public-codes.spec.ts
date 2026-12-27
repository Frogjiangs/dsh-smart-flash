/** N32 · adapter.ts 404 中文引导与固定上游公开错误码（不含敏感原文）。 */
import { describe, expect, it } from 'vitest'
import { UPSTREAM_PUBLIC_CODES, publicFailureCode, safeFailure } from '../../../../subscription/failures.ts'

describe('N32 · adapter.ts 404 引导与固定公开码', () => {
  it('adds Chinese 404 guidance and redacts any echoed key', () => {
    const key = 'sk-' + 'n32-secret-key-0123456789abcdef'
    const f = safeFailure({ code: 'NOT_FOUND', status: 404, message: `Model not found for ${key}` }, [key])
    expect(f.publicCode).toBe('HTTP_404')
    expect(f.message).toContain('找不到模型')
    expect(f.message).toContain('设置 → 模型')
    expect(f.message).toContain('改好后再发一次')
    expect(f.message).not.toContain(key)
  })

  it('maps every required upstream failure category to the closed public code set', () => {
    const cases: Array<[Parameters<typeof publicFailureCode>[0], string]> = [
      [{ code: 'invalid_api_key', status: 401, message: 'bad key' }, 'HTTP_401'],
      [{ code: 'billing', status: 402, message: 'payment required' }, 'HTTP_402'],
      [{ code: 'insufficient_balance', status: 400, message: 'Insufficient balance' }, 'HTTP_402'],
      [{ code: 'forbidden', status: 403, message: 'denied' }, 'HTTP_403'],
      [{ code: 'NOT_FOUND', status: 404, message: 'Model not found' }, 'HTTP_404'],
      [{ code: 'RATE_LIMIT', status: 429, message: 'Too many requests' }, 'RATE_LIMITED'],
      [{ code: 'QUOTA', status: 429, message: 'Weekly limit reached' }, 'QUOTA_EXCEEDED'],
      [{ code: 'RATE_LIMIT', status: 429, message: 'Upstream unavailable, bad gateway' }, 'UPSTREAM_UNAVAILABLE'],
      [{ code: 'SERVER', status: 500, message: 'internal error' }, 'HTTP_500'],
      [{ code: 'BAD_GATEWAY', status: 502, message: 'bad gateway' }, 'HTTP_502'],
      [{ code: 'SERVICE_UNAVAILABLE', status: 503, message: 'overloaded' }, 'HTTP_503'],
      [{ code: 'GATEWAY_TIMEOUT', status: 504, message: 'gateway timeout' }, 'UPSTREAM_TIMEOUT'],
      [{ code: 'TIMEOUT', status: 408, message: 'timeout' }, 'UPSTREAM_TIMEOUT'],
      [{ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'too long' }, 'CONTEXT_WINDOW_EXCEEDED'],
      [{ code: 'STREAM_CLOSED', message: 'eof' }, 'STREAM_CLOSED'],
      [{ code: 'CONNECT', message: 'connect ECONNREFUSED 127.0.0.1:443' }, 'UPSTREAM_UNAVAILABLE'],
    ]
    for (const [input, expected] of cases) {
      const code = publicFailureCode(input)
      expect(code, JSON.stringify(input)).toBe(expected)
      expect(UPSTREAM_PUBLIC_CODES).toContain(code)
      const safe = safeFailure(input)
      expect(safe.publicCode).toBe(expected)
    }
    // Unclassified raw error produces no publicCode and never echoes raw text as a code.
    expect(publicFailureCode({ code: 'RAW_VENDOR_SECRET_XYZ', message: 'arbitrary raw detail' })).toBeUndefined()
  })
})
