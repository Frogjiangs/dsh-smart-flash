import { assert, describe, expect, it, vi } from 'vitest'
import { keyNamed } from '../../../subscription/channels-helpers.ts'
import {
  createCredentialResolvers, maskQuotaCredential, quotaCredentialRef, validateQuotaCredential,
} from '../../../subscription/quota-credential.ts'
import { createDiffCollector, readQuotaResponse } from '../../../subscription/quota-adapters/http.mjs'
import type { QuotaAdapter, ReadContext } from '../../../subscription/quota-adapters/types.mjs'
import { MeterFailure } from '../../../subscription/quota-adapters/window.mjs'
import { parseZenMuxDetail, zenmuxAdapter, ZENMUX_TARGETS } from '../../../subscription/quota-adapters/zenmux.mjs'
import {
  checkStepFunPrepaid, parseStepFunAccount, STEPFUN_ACCOUNT_TARGET,
} from '../../../subscription/quota-adapters/stepfun-account.mjs'

const now = Date.UTC(2027, 0, 1), hour = 3_600_000
const iso = (hours: number) => new Date(now + hours * hour).toISOString()
const management = 'sk-mg-v1-test', inference = 'sk-ss-v1-test', metered = 'sk-ai-v1-test'
const nano = 'sk-nano-mgmt-test', kind = 'bearer-sk-mg-v1'
const ref = 'BUILDER_API_KEY'
const short = { usage_percentage: 0.0715, resets_at: iso(4), max_flows: 800, used_flows: 57.2, remaining_flows: 742.8 }
const week = { usage_percentage: 0.25, resets_at: iso(90), max_flows: 4000, used_flows: 1000, remaining_flows: 3000 }
const plan = { tier: 'max', expires_at: iso(300) }
const detail = (patch: object = {}) => ({ success: true, data: {
  plan, account_status: 'healthy', quota_5_hour: short, quota_7_day: week, quota_monthly: { max_flows: 20000 }, ...patch,
} })
const zen: ReadContext<'zenmux'> = {
  variant: 'default', model: 'deepseek/deepseek-v4.1-flash', signal: new AbortController().signal,
  now, get: async () => detail(), diff: () => {},
}
const base = { observedAt: now, spendPolicy: 'unknown' }
const invalidResponse = { ...base, state: 'schema', reason: 'INVALID_RESPONSE' }

describe('independent management credential', () => {
  it('derives an account-specific slot that the host cannot use as an inference reference', () => {
    expect(quotaCredentialRef(ref)).toBe(ref + ':quota')
    expect(quotaCredentialRef('OTHER_API_KEY')).toBe('OTHER_API_KEY:quota')
    expect(keyNamed(quotaCredentialRef(ref))).toBe(false)
    for (const invalid of ['', ref + ':quota', 'BAD REF', ref + '\n', management]) {
      expect(quotaCredentialRef(invalid)).toBeUndefined()
    }
  })

  it('checks a nonempty printable secret against the declared management kind only', () => {
    expect(validateQuotaCredential(kind, management)).toBe(true)
    expect(validateQuotaCredential('bearer-sk-nano-mgmt', nano)).toBe(true)
    for (const value of [undefined, null, {}, '', 'sk-mg-v1-', nano, inference, metered,
      management + '\r\n', management + ' ', ' ' + management, management + '汉']) {
      expect(validateQuotaCredential(kind, value)).toBe(false)
    }
    for (const invalid of ['bearer', 'constructor', '__proto__', 'bearer-sk-nano-mgmt']) {
      expect(validateQuotaCredential(invalid, management)).toBe(false)
    }
  })

  it('reads only the requested slot, with no fallback when management is absent', async () => {
    const read = vi.fn(async (slot: string) => slot === ref ? { value: inference } : undefined)
    const resolver = createCredentialResolvers(read)
    expect(await resolver.resolveQuotaCredential(ref, kind)).toBeUndefined()
    expect(read.mock.calls).toEqual([[ref + ':quota']])
    expect(await resolver.resolveCredential(ref)).toEqual({ value: inference })
    read.mockClear()
    expect(await resolver.resolveCredential(ref + ':quota')).toBeUndefined()
    expect(await resolver.resolveQuotaCredential(ref + ':quota', kind)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('blocks management credentials even when stored under the inference name', async () => {
    for (const value of [management, nano, ' ' + management, '', null]) {
      const resolver = createCredentialResolvers(async () => ({ value }))
      expect(await resolver.resolveCredential(ref)).toBeUndefined()
    }
    const resolver = createCredentialResolvers(async () => ({ value: management }))
    expect(await resolver.resolveQuotaCredential(ref, kind)).toBe(management)
    for (const value of [inference, metered, nano]) {
      const wrong = createCredentialResolvers(async () => ({ value }))
      await expect(wrong.resolveQuotaCredential(ref, kind)).rejects.toThrow(/^INVALID_CREDENTIAL$/)
    }
  })

  it('masks the entire secret including malformed inputs and credential store failures', async () => {
    for (const value of [management, nano, 'x', 'sk-mg-v1-!', 'bad\ntext']) {
      expect(maskQuotaCredential(value)).toBe('***')
    }
    expect(maskQuotaCredential(undefined)).toBe('')
    expect(maskQuotaCredential('')).toBe('')
    const failed = createCredentialResolvers(async () => { throw Error(management) })
    await expect(failed.resolveQuotaCredential(ref, kind)).rejects.toThrow(/^INVALID_PROVIDER_BINDING$/)
    await expect(failed.resolveCredential(ref)).rejects.toThrow(/^INVALID_PROVIDER_BINDING$/)
  })

  it('rejects undeclared management kinds before querying even an empty store', async () => {
    const lookup = vi.fn(async () => undefined)
    const resolver = createCredentialResolvers(lookup)
    for (const key of ['bearer', 'constructor', '__proto__', null, [kind]]) {
      await expect(resolver.resolveQuotaCredential(ref, key as typeof kind)).rejects.toThrow(/^INVALID_CREDENTIAL$/)
    }
    expect(lookup).not.toHaveBeenCalled()
  })

  it('treats empty credentials consistently, including the host sentinel and missing values', async () => {
    for (const entry of [undefined, null, Symbol('missing'), {}, { value: undefined }]) {
      const resolver = createCredentialResolvers(async () => entry)
      expect(await resolver.resolveCredential(ref)).toBeUndefined()
      expect(await resolver.resolveQuotaCredential(ref, kind)).toBeUndefined()
    }
    for (const value of ['', null, 0]) {
      const resolver = createCredentialResolvers(async () => ({ value }))
      await expect(resolver.resolveQuotaCredential(ref, kind)).rejects.toThrow(/^INVALID_CREDENTIAL$/)
    }
  })
})

describe('ZenMux Builder detail', () => {
  it.each(['healthy', 'monitored'])('reads both rolling Flow windows for %s without proving spend policy', status => {
    const reading = parseZenMuxDetail(detail({ account_status: status, proof: { state: 'active' } }), now)
    expect(reading).toMatchObject({ state: 'measured', spendPolicy: 'unknown', observedAt: now, windows: [
      { key: 'rolling', kind: 'rolling', durationMs: 5 * hour, percent: 7.15, status: 'ok', resetsAt: iso(4),
        limit: 800, used: 57.2, remaining: 742.8 },
      { key: 'weekly', kind: 'rolling', durationMs: 168 * hour, percent: 25, status: 'ok', resetsAt: iso(90) },
    ] })
    expect(reading.windows).toHaveLength(2)
    expect(reading).not.toHaveProperty('proof')
    expect(Object.isFrozen(reading.windows?.[0])).toBe(true)
  })

  it('keeps unopened windows without inventing reset times or using early reset attempts as quota', () => {
    const unused = { usage_percentage: 0, remaining_flows: 100, resets_at: null }
    const result = parseZenMuxDetail(detail({ quota_5_hour: { ...unused, remaining_resets: 0 }, quota_7_day: unused }), now)
    expect(result.state).toBe('measured')
    for (const w of result.windows!) {
      expect(w.percent).toBe(0)
      expect(w).not.toHaveProperty('resetsAt')
    }
  })

  for (const field of ['quota_5_hour', 'quota_7_day']) {
    it.each([{ usage_percentage: 1 }, { usage_percentage: 1.01 }, { remaining_flows: 0 }, { remaining_flows: -0.01 }])(
      field + ' stops on either exhaustion signal %j', patch => {
        const reading = parseZenMuxDetail(detail({ [field]: {
          resets_at: iso(4), usage_percentage: 0.9999, remaining_flows: 0.01, ...patch,
        } }), now)
        expect(reading).toMatchObject({ state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
        expect(reading.windows?.[field === 'quota_5_hour' ? 0 : 1]?.status).toBe('exhausted')
        expect(reading).not.toHaveProperty('proof')
      })
  }

  it('blocks a window rounded to 100% and normalizes negative zero', () => {
    const almostFull = { ...short, usage_percentage: 0.9999995, used_flows: 799.9996, remaining_flows: 0.0004 }
    const unused = { ...week, usage_percentage: -0, used_flows: -0, remaining_flows: 4000 }
    const reading = parseZenMuxDetail(detail({ quota_5_hour: almostFull, quota_7_day: unused }), now)
    expect(reading).toMatchObject({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
    expect(reading.windows?.[0]).toMatchObject({ percent: 100, status: 'exhausted' })
    expect(reading.windows?.[1]).toMatchObject({ percent: 0, used: 0, status: 'ok' })
    expect(reading).not.toHaveProperty('proof')
  })

  it('accepts rounded ratios and modest overuse when the Flow totals agree', () => {
    const rounded = { ...short, usage_percentage: 0.072 }
    expect(parseZenMuxDetail(detail({ quota_5_hour: rounded }), now).state).toBe('measured')
    const over = { ...short, usage_percentage: 1.01, used_flows: 808, remaining_flows: -8 }
    const reading = parseZenMuxDetail(detail({ quota_5_hour: over }), now)
    expect(reading).toMatchObject({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
    expect(reading.windows?.[0]).toMatchObject({ percent: 100, remaining: 0, status: 'exhausted' })
  })

  it.each([
    { usage_percentage: 50, used_flows: 400, remaining_flows: 400 },
    { usage_percentage: 10, used_flows: 800, remaining_flows: 0 },
    { usage_percentage: 0.05, used_flows: 750, remaining_flows: 50 },
    { remaining_flows: 100 },
    { max_flows: 0, used_flows: 0 },
  ])('rejects inconsistent Flow units or totals %j', patch => {
    const { diff, snapshot } = createDiffCollector()
    expect(parseZenMuxDetail(detail({ quota_7_day: { ...short, ...patch } }), now, diff)).toStrictEqual(invalidResponse)
    expect(snapshot()).toEqual([{ path: 'body', expected: 'consistent', actual: 'invalid' }])
  })

  it.each(['abusive', 'suspended', 'banned', 'other', 'Healthy'])('refuses account status %s', account_status => {
    const diff = vi.fn()
    const reading = parseZenMuxDetail(detail({ account_status }), now, diff)
    expect(reading).toStrictEqual({ ...base, state: 'forbidden', reason: 'FORBIDDEN' })
    expect(reading).not.toHaveProperty('proof')
    expect(diff).not.toHaveBeenCalled()
  })

  it('reports missing or malformed account status as a schema change', () => {
    for (const payload of [{ data: {} }, detail({ account_status: undefined }), detail({ account_status: null }),
      detail({ account_status: 1 }), detail({ account_status: [management] })]) {
      const { diff, snapshot } = createDiffCollector()
      expect(parseZenMuxDetail(payload, now, diff)).toStrictEqual(invalidResponse)
      expect(snapshot()).toEqual([{ path: 'body', expected: 'consistent', actual: 'invalid' }])
    }
  })

  it('blocks Free and expires at the exact subscription boundary', () => {
    for (const patch of [{ tier: 'free' }, { expires_at: iso(0) }, { expires_at: iso(-1) }]) {
      const reading = parseZenMuxDetail(detail({ plan: { ...plan, ...patch } }), now)
      expect(reading).toStrictEqual({ ...base, state: 'forbidden', reason: 'BILLING_DENIED' })
      expect(reading).not.toHaveProperty('proof')
    }
  })

  it('recognizes the paid tiers and rejects an unrecognized plan', () => {
    for (const tier of ['pro', 'starter', 'max', 'ultra']) {
      const reading = parseZenMuxDetail(detail({ plan: { ...plan, tier } }), now)
      expect(reading).toMatchObject({ ...base, state: 'measured' })
      expect(reading).not.toHaveProperty('reason')
      expect(reading).not.toHaveProperty('proof')
    }
    expect(parseZenMuxDetail(detail({ plan: { ...plan, tier: 'Free' } }), now)).toStrictEqual(invalidResponse)
  })

  it('marks old window data stale, with exhaustion taking priority', () => {
    const stale = { ...week, resets_at: iso(0) }
    expect(parseZenMuxDetail(detail({ quota_7_day: stale }), now)).toMatchObject({ state: 'partial', reason: 'STALE_PERIOD' })
    const full = { ...short, usage_percentage: 1, used_flows: 800, remaining_flows: 0 }
    expect(parseZenMuxDetail(detail({ quota_7_day: stale, quota_5_hour: full }), now))
      .toMatchObject({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  })

  it('rejects malformed envelopes, expiry dates and either missing or corrupt window', () => {
    const invalid = [null, {}, { ...detail(), success: false }, { ...detail(), error: management }, { data: [] },
      detail({ plan: null }), detail({ plan: {} }), detail({ plan: { ...plan, expires_at: '2027-02-30T00:00:00Z' } }),
      detail({ quota_5_hour: undefined }), detail({ quota_7_day: [] })]
    for (const patch of [{ usage_percentage: -1 }, { usage_percentage: NaN }, { usage_percentage: '1' },
      { remaining_flows: Infinity }, { remaining_flows: undefined }, { resets_at: undefined }, { resets_at: 'later' },
      { max_flows: '800' }, { used_flows: -1 }]) invalid.push(detail({ quota_5_hour: { ...short, ...patch } }))
    for (const payload of invalid) {
      expect(parseZenMuxDetail(payload, now)).toEqual({
        state: 'schema', reason: 'INVALID_RESPONSE', observedAt: now, spendPolicy: 'unknown',
      })
    }
  })

  it('uses only the approved detail operation and never supplies the key to the parser', async () => {
    const adapter: QuotaAdapter = zenmuxAdapter satisfies QuotaAdapter<'zenmux'>
    expect(adapter.id).toBe('zenmux')
    expect(ZENMUX_TARGETS.default.endpoint).toBe('https://zenmux.ai/api/v1/management/subscription/detail')
    const get = vi.fn(zen.get)
    const reading = await adapter.read({ ...zen, get })
    expect(get).toHaveBeenCalledTimes(1)
    expect(get.mock.calls[0]).toEqual(['detail'])
    expect(reading).toEqual(parseZenMuxDetail(detail(), now))
    expect(JSON.stringify(reading)).not.toContain(management)
  })

  it('validates explicitly supplied keys before I/O, including an explicit undefined', async () => {
    const get = vi.fn(zen.get)
    for (const token of [inference, metered, nano, undefined, '', 'sk-mg-v1-', management + '\n']) {
      expect(await zenmuxAdapter.read({ ...zen, token, get })).toStrictEqual({ ...base, state: 'auth', reason: 'INVALID_CREDENTIAL' })
    }
    expect(get).not.toHaveBeenCalled()
    expect(await zenmuxAdapter.read({ ...zen, token: management, get })).toEqual(parseZenMuxDetail(detail(), now))
  })

  it('rejects an unapproved variant, origin or operation URL before I/O', async () => {
    const get = vi.fn(zen.get)
    for (const patch of [{ variant: 'global' }, { baseURL: 'https://zenmux.ai/api/v1/' }, { url: 'https://example.org' }]) {
      expect(await zenmuxAdapter.read({ ...zen, ...patch, get })).toStrictEqual({
        ...base, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET',
      })
    }
    expect(get).not.toHaveBeenCalled()
  })

  it('distinguishes 422 from 500 through the standard getter without exposing HTTP status in readings', async () => {
    const get = (status: number) => () => readQuotaResponse({ status, headers: { 'Retry-After': '12' } }, zen.signal, now)
    expect(await zenmuxAdapter.read({ ...zen, get: get(422) })).toStrictEqual({
      ...base, state: 'rate', reason: 'RATE_LIMITED', retryAfterMs: 12000,
    })
    expect(await zenmuxAdapter.read({ ...zen, get: get(500) })).toStrictEqual({
      ...base, state: 'transient', reason: 'QUOTA_UNAVAILABLE', retryAfterMs: 12000,
    })
  })

  it('keeps the default shared 422 failure private for other providers', async () => {
    const error = await readQuotaResponse({ status: 422 }, zen.signal, now).catch(e => e)
    assert(error instanceof MeterFailure)
    expect(error.status).toBe(422)
    expect({ ...error }).toStrictEqual({ state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    expect(JSON.stringify(error)).not.toContain('422')
  })

  it('never reclassifies blocked redirects or typed failures using an unrelated 422', async () => {
    const legacy = { ...zen, token: management, httpStatus: 422 }
    const get = () => readQuotaResponse({ status: 422, redirected: true, headers: { 'Retry-After': '7' } }, zen.signal, now)
    expect(await zenmuxAdapter.read({ ...legacy, get })).toStrictEqual({ ...base, state: 'forbidden', reason: 'REDIRECT_BLOCKED' })
    for (const failure of [new MeterFailure('forbidden', 'REDIRECT_BLOCKED', undefined, 422),
      new MeterFailure('schema', 'RESPONSE_TOO_LARGE'), new MeterFailure('schema', 'INVALID_RESPONSE'),
      new MeterFailure('auth', 'AUTH_INVALID'), new MeterFailure('transient', 'TIMEOUT')]) {
      const reading = await zenmuxAdapter.read({ ...legacy, get: async () => { throw failure } })
      expect(reading).toStrictEqual({ ...base, state: failure.state, reason: failure.reason })
    }
  })

  it('recognizes a direct 422, preserves typed failures, and drops arbitrary error text', async () => {
    const fail = (error: unknown) => zenmuxAdapter.read({ ...zen, get: async () => { throw error } })
    const limited = { ...base, state: 'rate', reason: 'RATE_LIMITED' }
    expect(await fail({ status: 422, retryAfterMs: 1200 })).toStrictEqual({ ...limited, retryAfterMs: 1200 })
    expect(await fail({ status: 422, headers: new Headers({ 'Retry-After': '2' }) })).toStrictEqual({ ...limited, retryAfterMs: 2000 })
    expect(await fail({ status: 422 })).toStrictEqual(limited)
    expect(await fail(new MeterFailure('auth', 'AUTH_INVALID'))).toStrictEqual({ ...base, state: 'auth', reason: 'AUTH_INVALID' })
    expect(await fail(Error(management))).toEqual({
      state: 'transient', reason: 'QUOTA_UNAVAILABLE', observedAt: now, spendPolicy: 'unknown',
    })
  })

  it('honors cancellation before and during I/O without echoing abort reasons', async () => {
    const ac = new AbortController(), signal = ac.signal
    const get = vi.fn(async () => { ac.abort(management); return detail() })
    for (let i = 0; i < 2; i++) {
      const reading = await zenmuxAdapter.read({ ...zen, signal, get })
      expect(reading).toStrictEqual({ ...base, state: 'transient', reason: 'CANCELLED' })
      expect(reading).not.toHaveProperty('proof')
      expect(JSON.stringify(reading)).not.toContain(management)
    }
    expect(get).toHaveBeenCalledTimes(1)
  })
})

describe('StepFun Global account preflight', () => {
  const prepaid = { object: 'account', type: 'prepaid', balance: 40 }
  const global = { variant: 'global', baseURL: 'https://api.stepfun.ai/step_plan/v1' }

  it('accepts only a prepaid account and returns no balance, subscription proof or quota', async () => {
    expect(STEPFUN_ACCOUNT_TARGET.endpoint).toBe('https://api.stepfun.ai/v1/accounts')
    expect(parseStepFunAccount(prepaid)).toEqual({ ok: true, state: 'prepaid' })
    const get = vi.fn(async () => prepaid)
    expect(await checkStepFunPrepaid({ ...global, get })).toEqual({ ok: true, state: 'prepaid' })
    expect(get.mock.calls).toEqual([['accounts']])
  })

  it('refuses postpaid and unknown account types even with a positive balance', async () => {
    for (const type of ['postpaid', 'Prepaid', 'prepaid ', 'other']) {
      const payload = { ...prepaid, type }
      const denied = { ok: false, state: 'forbidden', reason: 'BILLING_DENIED' }
      expect(parseStepFunAccount(payload)).toStrictEqual(denied)
      expect(await checkStepFunPrepaid({ ...global, get: async () => payload })).toStrictEqual(denied)
    }
  })

  it('rejects malformed, wrapped, missing and contradictory responses', () => {
    for (const payload of [null, {}, [], [prepaid], Object.create(prepaid), { data: prepaid }, { type: 'prepaid' }, { object: 'account' },
      { ...prepaid, type: 1 }, { ...prepaid, object: 'accounts' }, { ...prepaid, error: 'failed' },
      { ...prepaid, success: false }, { ...prepaid, ok: false }]) {
      expect(parseStepFunAccount(payload)).toStrictEqual({ ok: false, state: 'schema', reason: 'INVALID_RESPONSE' })
    }
  })

  it('blocks CN, PAYG and alternate account endpoints before I/O', async () => {
    const get = vi.fn(async () => prepaid)
    for (const patch of [{ variant: 'cn' }, { baseURL: 'https://api.stepfun.ai/v1' }, { url: 'https://example.org' }]) {
      expect(await checkStepFunPrepaid({ ...global, ...patch, get })).toStrictEqual({
        ok: false, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET',
      })
    }
    expect(get).not.toHaveBeenCalled()
  })

  it('never approves cancellation, failed transport or a rate limit', async () => {
    const ac = new AbortController()
    const get = vi.fn(async () => { ac.abort(management); return prepaid })
    for (let i = 0; i < 2; i++) {
      const result = await checkStepFunPrepaid({ ...global, get, signal: ac.signal })
      expect(result).toStrictEqual({ ok: false, state: 'transient', reason: 'CANCELLED' })
      expect(JSON.stringify(result)).not.toContain(management)
    }
    expect(get).toHaveBeenCalledTimes(1)
    const fail = (error: unknown) => checkStepFunPrepaid({ ...global, get: async () => { throw error } })
    expect(await fail(new MeterFailure('rate', 'RATE_LIMITED', 800))).toStrictEqual({
      ok: false, state: 'rate', reason: 'RATE_LIMITED', retryAfterMs: 800,
    })
    expect(await fail(Error(management))).toEqual({ ok: false, state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
  })
})
