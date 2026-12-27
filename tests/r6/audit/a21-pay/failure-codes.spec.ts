/** A21-PAY · Rule E (ASSIGN C6 + A15):
 *  Failure causes MUST be accurately distinguished all the way through real DSH `LlmError.fromFailure`
 *  into Harness Bridge and the T3 job receipt:
 *    - Quota exhausted (429 Weekly/Monthly limit) -> QUOTA_EXCEEDED (never RATE_LIMITED / TURN_FAILED)
 *    - Rate limited (429 Too many requests)       -> RATE_LIMITED   (never QUOTA_EXCEEDED)
 *    - Insufficient balance (400 / 402)           -> HTTP_402       (never TURN_FAILED)
 *    - Connection refused / unreachable           -> UPSTREAM_UNAVAILABLE (never TURN_FAILED)
 *    - Bad gateway masked as 429                  -> UPSTREAM_UNAVAILABLE (never RATE_LIMITED)
 *    - Invalid API key (401)                      -> HTTP_401
 *    - Model name typo (404)                      -> HTTP_404
 *    - Context window exceeded (400)              -> CONTEXT_WINDOW_EXCEEDED
 *  No secret keys or raw upstream error strings may ever leak into T3's receipt. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { UPSTREAM_PUBLIC_CODES, safeFailure } from '../../../../subscription/failures.ts'
import { WAIT } from '../../../../subscription/lines.ts'
import { bootJoint } from './helpers.ts'

const SECRET_KEY = 'sk-' + 'a21-secret-must-not-leak-9876543210'
const RAW_MARKER = 'RAW_INTERNAL_VENDOR_TRACE_XYZ789'

type FailureCase = {
  name: string
  expectedCode: string
  forbiddenCodes: string[]
  makeReply: () => Response | Promise<Response>
  sessionMode?: 'main' | 'new'
}

const END_TO_END_CASES: FailureCase[] = [
  {
    name: '额度用完（HTTP 429 Weekly limit reached）-> QUOTA_EXCEEDED',
    expectedCode: 'QUOTA_EXCEEDED',
    forbiddenCodes: ['RATE_LIMITED', 'TURN_FAILED'],
    makeReply: () => Response.json(
      { error: { message: `Weekly limit reached for ${SECRET_KEY} (${RAW_MARKER})`, type: 'quota_exceeded', code: 'quota_exceeded' } },
      { status: 429, headers: { 'retry-after': '1' } },
    ),
  },
  {
    name: '限流（HTTP 429 Too many requests）-> RATE_LIMITED',
    expectedCode: 'RATE_LIMITED',
    forbiddenCodes: ['QUOTA_EXCEEDED', 'TURN_FAILED'],
    makeReply: () => Response.json(
      { error: { message: `Too many requests for ${SECRET_KEY} (${RAW_MARKER})`, type: 'rate_limit_error' } },
      { status: 429, headers: { 'retry-after': '1' } },
    ),
  },
  {
    name: '余额不足（HTTP 400 Insufficient balance）-> HTTP_402',
    expectedCode: 'HTTP_402',
    forbiddenCodes: ['TURN_FAILED', 'RATE_LIMITED'],
    makeReply: () => Response.json(
      { error: { message: `Insufficient balance on ${SECRET_KEY} (${RAW_MARKER})`, code: 'insufficient_balance' } },
      { status: 400 },
    ),
  },
  {
    name: '余额不足（HTTP 402 Payment required）-> HTTP_402',
    expectedCode: 'HTTP_402',
    forbiddenCodes: ['TURN_FAILED'],
    makeReply: () => Response.json(
      { error: { message: `Payment required ${SECRET_KEY} (${RAW_MARKER})` } },
      { status: 402 },
    ),
  },
  {
    name: '连不上（ECONNREFUSED）-> UPSTREAM_UNAVAILABLE',
    expectedCode: 'UPSTREAM_UNAVAILABLE',
    forbiddenCodes: ['TURN_FAILED', 'RATE_LIMITED'],
    makeReply: () => {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
      err.cause = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:443 ${RAW_MARKER}`), { code: 'ECONNREFUSED' })
      return Promise.reject(err)
    },
  },
  {
    name: '上游不可用伪装 429（Upstream unavailable, bad gateway）-> UPSTREAM_UNAVAILABLE',
    expectedCode: 'UPSTREAM_UNAVAILABLE',
    forbiddenCodes: ['RATE_LIMITED', 'TURN_FAILED'],
    makeReply: () => Response.json(
      { error: { message: `Upstream unavailable, bad gateway ${RAW_MARKER}` } },
      { status: 429, headers: { 'retry-after': '1' } },
    ),
  },
  {
    name: '密钥失效（HTTP 401 Invalid API key）-> HTTP_401',
    expectedCode: 'HTTP_401',
    forbiddenCodes: ['TURN_FAILED', 'RATE_LIMITED'],
    makeReply: () => Response.json(
      { error: { message: `Invalid API key ${SECRET_KEY} (${RAW_MARKER})`, code: 'invalid_api_key' } },
      { status: 401 },
    ),
  },
  {
    name: '模型名写错（HTTP 404 Model not found）-> HTTP_404',
    expectedCode: 'HTTP_404',
    forbiddenCodes: ['TURN_FAILED', 'RATE_LIMITED'],
    makeReply: () => Response.json(
      { error: { message: `Model not found: typo-flash ${SECRET_KEY} (${RAW_MARKER})`, type: 'not_found_error' } },
      { status: 404 },
    ),
  },
  {
    name: '上下文超长（HTTP 400 context_length_exceeded）-> CONTEXT_WINDOW_EXCEEDED',
    expectedCode: 'CONTEXT_WINDOW_EXCEEDED',
    forbiddenCodes: ['TURN_FAILED', 'HTTP_402'],
    makeReply: () => Response.json(
      { error: { message: `This model's maximum context length is 128000 tokens (${RAW_MARKER})`, code: 'context_length_exceeded' } },
      { status: 400 },
    ),
  },
  {
    name: '工作会话（sessionId:"new"）余额不足 400 -> 同样精确传回 HTTP_402',
    expectedCode: 'HTTP_402',
    forbiddenCodes: ['TURN_FAILED'],
    sessionMode: 'new',
    makeReply: () => Response.json(
      { error: { message: `Insufficient balance (${RAW_MARKER})`, code: 'insufficient_balance' } },
      { status: 400 },
    ),
  },
  {
    name: '工作会话（sessionId:"new"）额度用完 429 -> 同样精确传回 QUOTA_EXCEEDED',
    expectedCode: 'QUOTA_EXCEEDED',
    forbiddenCodes: ['RATE_LIMITED', 'TURN_FAILED'],
    sessionMode: 'new',
    makeReply: () => Response.json(
      { error: { message: `Monthly quota limit reached (${RAW_MARKER})`, code: 'quota_exceeded' } },
      { status: 429, headers: { 'retry-after': '1' } },
    ),
  },
]

describe('A21-PAY · Rule E (Real LlmError.fromFailure -> Bridge -> T3 failure classification)', () => {
  // 0.3.0 (lite/a DESIGN rules 2 and 3): a failure before any output moves the step to another subscription line, and
  // T3's unattended work waits up to 6 h before it is told. So every subscription line answers the same failure here, and
  // the wait is cut to 4 s (WAIT is the plugin's own module state), so each cause reaches T3's receipt within the test.
  const SAVED_WAIT = { ...WAIT }
  const FAKE_CLOCK = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date' | 'performance')[] }
  const realSetTimeout = globalThis.setTimeout
  const ioYield = (ms = 2) => new Promise<void>(r => { realSetTimeout(r, ms) })
  const drive = async <T>(work: Promise<T>, maxMs = 55_000, stepMs = 250): Promise<T> => {
    let done = false
    const p = work.finally(() => { done = true })
    await ioYield(5)
    let advanced = 0
    while (!done && advanced < maxMs) {
      await vi.advanceTimersByTimeAsync(stepMs)
      advanced += stepMs
      await ioYield(2)
    }
    return await p
  }
  beforeEach(() => {
    vi.useFakeTimers(FAKE_CLOCK)
    WAIT.unattendedMs = 4_000; WAIT.attendedMs = 4_000
  })
  afterEach(() => { vi.useRealTimers(); Object.assign(WAIT, SAVED_WAIT) })

  it('E0 · 证明真实 DSH LlmError.fromFailure 会剥离非白名单字段（说明只靠 failure.publicCode 不可靠）', () => {
    const safe = safeFailure({ code: 'RATE_LIMIT', status: 429, message: 'Weekly limit reached' })
    expect(safe.publicCode).toBe('QUOTA_EXCEEDED')
    // Real DSH LlmError.fromFailure (unmocked!)
    const llmErr = LlmError.fromFailure(safe as any)
    expect(llmErr).toBeInstanceOf(LlmError)
    // DSH retry semantics rely on preserved status/code: ensure safeFailure didn't break them!
    expect(llmErr.failure.status).toBe(429)
    expect((llmErr.failure as unknown as Record<string, unknown>).publicCode).toBeUndefined()
  })

  for (const tc of END_TO_END_CASES) {
    it(`E · ${tc.name}`, async () => {
      const sid = `a21-err-${tc.expectedCode.toLowerCase()}-${tc.sessionMode ?? 'main'}-${Math.random().toString(36).slice(2, 6)}`
      const env = await bootJoint(sid, async () => tc.makeReply(), { goLimit: 2, ollamaLimit: 1, optInPayg: false })

      try {
        // Pin main session to Go so the failure hits Go first; every subscription line fails alike, so no line can
        // mask it by silently succeeding.
        await env.panel(sid, { kind: 'pick', value: 'go' })

        const submitPromise = tc.sessionMode === 'new'
          ? env.submitNew(`err-${tc.expectedCode}`, `T3W:err-${tc.expectedCode}`)
          : env.submitMain(`err-${tc.expectedCode}`, `T3M:err-${tc.expectedCode}`)

        const sub = await submitPromise
        const res = await drive(env.waitAll([sub.id], 50_000))
        await drive(env.agent.whenIdle(), 10_000)

        expect(res.pending, `${tc.name}: job should settle within timeout`).toEqual([])
        const job = res.done.get(sub.id)
        expect(job, `${tc.name}: job receipt missing`).toBeDefined()
        expect(job!.state, `${tc.name}: job must fail, not complete`).toBe('failed')

        const code = (typeof job!.error === 'string' ? job!.error : job!.error?.code) as string | undefined
        const serialized = JSON.stringify(job)
        expect(code, `${tc.name}: expected ${tc.expectedCode}, got ${code} (full job: ${serialized})`).toBe(tc.expectedCode)
        expect(UPSTREAM_PUBLIC_CODES, `${tc.name}: code must belong to closed public code set`).toContain(code)
        for (const bad of tc.forbiddenCodes) {
          expect(code, `${tc.name}: must NOT misclassify as ${bad}`).not.toBe(bad)
        }
        expect(env.wire[0]?.route, `${tc.name}: the pinned line first`).toBe('go')
        expect(env.t3NonSubCalls(), `${tc.name}: nothing paid`).toEqual([])
        expect(env.wire.every(w => w.billing === 'subscription'), `${tc.name}: subscription lines only`).toBe(true)
        // Strict hygiene: never leak secret key or raw upstream string to T3!
        expect(serialized, `${tc.name}: secret key leaked in T3 receipt`).not.toContain(SECRET_KEY)
        expect(serialized, `${tc.name}: raw upstream error leaked in T3 receipt`).not.toContain(RAW_MARKER)
      } finally {
        vi.useRealTimers()
        await env.close()
      }
    }, 60_000)
  }
})
