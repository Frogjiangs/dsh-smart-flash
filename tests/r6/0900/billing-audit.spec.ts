/** Would any of the plans that joined in 0.9.0 cost the user extra, or stop more than it has to? Each case is an answer the
 * official pages of 2026-12-28 allow, or one they rule out. No provider here was tried with a real account. */
import { describe, expect, it } from 'vitest'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { classify429 } from '../../../subscription/failures.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { parseChutesReading } from '../../../subscription/quota-adapters/chutes.mjs'
import { parseMiniMaxRemains } from '../../../subscription/quota-adapters/minimax.mjs'
import { parseStepFunUsage } from '../../../subscription/quota-adapters/stepfun.mjs'
import { judge } from '../../../subscription/send-helpers.ts'

const HOUR = 3_600_000, DAY = 86_400_000, T0 = Date.UTC(2027, 0, 10, 12)
const registry = createChannelRegistry()
const verdict = (route: string, model: string, failure: object) => judge({ registry } as never, {
  approved: true, headerCalls: 1, scope: { signal: new AbortController().signal }, lease: { route, endpointId: 'a', model },
} as never, failure as never, false, false, false)

describe('StepFun: what its usage page may prove', () => {
  const plan = (patch: object = {}, quota: object = {}, bucket: object = {}, more: object[] = []) => ({
    schema_version: 1, observed_at_ms: T0, scope: 'personal_account',
    plan: { state: 'known', family: 'token', name: 'Token-Plus', subscription: { id: '1', expires_at_ms: T0 + 20 * DAY } },
    quota: { state: 'known', allowed: true, reason: null, windows: [], credit_buckets: [
      { type: 'subscription', total: '1000', remaining: '600', used_percent: 40, resets_at_ms: null, expires_at_ms: T0 + 20 * DAY, ...bucket }, ...more,
    ], ...quota },
    ...patch,
  })
  const booster = (patch: object = {}) => ({ type: 'booster', total: '9000', remaining: '9000', used_percent: 0, resets_at_ms: null, expires_at_ms: T0 + 30 * DAY, ...patch })

  it('takes a personal plan with quota left', () => {
    expect(parseStepFunUsage(plan(), T0)).toMatchObject({ state: 'measured', spendPolicy: 'balance-denied' })
  })
  it.each([
    // An organisation's key draws on its own funds and then on a credit line that is billed later.
    ['an organisation', plan({ scope: 'organization' })],
    ['no scope', plan({ scope: undefined })],
    ['no subscription', plan({ plan: { state: 'known', family: 'token', subscription: null } })],
    ['a subscription without an end', plan({ plan: { state: 'known', family: 'token', subscription: { id: '1', expires_at_ms: null } } })],
    ['a subscription that ended', plan({ plan: { state: 'known', family: 'token', subscription: { id: '1', expires_at_ms: T0 - 1 } } })],
    ['allowed, with a reason why not', plan({}, { reason: 'insufficient_credit' })],
    ['only a booster pack', plan({}, { credit_buckets: [booster()] })],
    ['a bucket that ended', plan({}, {}, { expires_at_ms: T0 - 1 })],
  ])('refuses %s', (_name, reply) => {
    expect(parseStepFunUsage(reply, T0).state).not.toBe('measured')
  })
  it('stops when the plan is used up, though a booster pack bought by hand is left', () => {
    const r = parseStepFunUsage(plan({}, {}, { remaining: '0', used_percent: 100 }, [booster()]), T0)
    expect([r.state, r.windows?.[0]?.percent]).toEqual(['exhausted', 100])
  })
  it('shows the plan alone: a booster pack neither adds to it nor, once over, makes the reading old', () => {
    for (const more of [booster(), booster({ expires_at_ms: T0 - DAY })]) {
      const r = parseStepFunUsage(plan({}, {}, {}, [more]), T0)
      expect([r.state, r.windows?.[0]?.limit, r.windows?.[0]?.resetsAt]).toEqual(['measured', 1000, new Date(T0 + 20 * DAY).toISOString()])
    }
  })
})

describe('MiniMax and Chutes: what their pages may prove', () => {
  const entry = (patch: object = {}) => ({
    model_name: 'general', current_interval_status: 1, current_interval_used_percent: '8%', current_interval_total_percent: '100%', end_time: T0 + 4 * HOUR,
    current_weekly_status: 1, current_weekly_used_percent: '19%', current_weekly_total_percent: '100%', weekly_end_time: T0 + 5 * DAY, ...patch,
  })
  const reply = (...remains: object[]) => parseMiniMaxRemains({ base_resp: { status_code: 0 }, model_remains: remains }, T0)

  it('MiniMax: only the pool named general speaks for the plan', () => {
    expect(reply(entry()).state).toBe('measured')
    expect(reply(entry({ model_name: 'video' })).state).toBe('schema')
    expect(reply(entry({ model_name: undefined })).state).toBe('schema')
  })
  it('MiniMax: a pool of nothing is used up, and a total nobody can read proves nothing', () => {
    expect(reply(entry({ current_weekly_used_percent: '0%', current_weekly_total_percent: '0%' })).state).toBe('exhausted')
    expect(reply(entry({ current_weekly_used_percent: '50%', current_weekly_total_percent: '50%' })).state).toBe('exhausted')
    expect(reply(entry({ current_weekly_total_percent: 'all' })).state).toBe('schema')
    expect(reply(entry({ current_weekly_used_percent: '110%', current_weekly_total_percent: '150%' })).state).toBe('measured')
  })
  it('MiniMax: no window at all is what a key without a plan may get, and credits work without one', () => {
    expect(reply(entry({ current_interval_status: 3, current_weekly_status: 3 })).state).toBe('schema')
  })
  it('Chutes: without the permission bits nobody can say that nothing is invoiced', () => {
    const reset = new Date(T0 + HOUR).toISOString()
    const usage = { subscription: true, custom: false, monthly_price: 10,
      four_hour: { usage: 1, cap: 4, remaining: 3, reset_at: reset }, monthly: { usage: 1, cap: 50, remaining: 49, reset_at: reset } }
    expect(parseChutesReading(usage, { balance: 0, permissions_bitmask: 0, permissions: [] }, T0).proof).toBeTruthy()
    for (const me of [{ balance: 0, permissions: [] }, { balance: null, permissions_bitmask: 0 }, { balance: '0', permissions_bitmask: 0 },
      { balance: -3, permissions_bitmask: 256 }, { balance: 0, permissions_bitmask: 0, permissions: ['Invoice billing option'] }]) {
      expect(parseChutesReading(usage, me, T0).proof, JSON.stringify(me)).toBeUndefined()
    }
  })
})

describe('An error stops what it is about, and no more', () => {
  const FLASH = 'deepseek-v4.1-flash', STEP = 'stepfun-step-plan-cn', TX = 'tencent-tokenhub-personal'

  it('StepFun: a rate limit is a rate limit, for as long as it says', () => {
    expect(verdict(STEP, FLASH, { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded, 10 requests per minute limit', providerRetryAfterMs: 2_000 }))
      .toMatchObject({ reason: 'rate', retryMs: 2_000 })
  })
  it('StepFun: a per-minute quota is a rate limit, not a day without Flash', () => {
    expect(verdict(STEP, FLASH, { code: 'RATE_LIMIT', status: 429, message: 'Requests per minute quota exceeded' }))
      .toMatchObject({ reason: 'rate' })
  })
  it('StepFun: a request it cannot take says nothing about quota', () => {
    expect(verdict(STEP, FLASH, { code: 'INVALID_REQUEST', status: 400, message: 'max_tokens is over the limit of this model' })).toMatchObject({ reason: 'request' })
  })
  it('StepFun: an invalid parameter mentioning quota is still a bad request', () => {
    expect(verdict(STEP, FLASH, { code: 'INVALID_REQUEST', status: 400, message: 'Unsupported parameter: quota' }))
      .toMatchObject({ reason: 'request' })
  })
  it('StepFun: Flash used up its share of the month, so Flash rests and the account does not', () => {
    for (const failure of [
      { code: 'PAYMENT_REQUIRED', status: 402, message: '余额不足' },
      { code: 'QUOTA', status: 429, message: 'monthly credits exhausted' },
      { code: 'UPSTREAM_ERROR', status: 400, message: 'monthly quota exhausted' },
    ]) {
      const v = verdict(STEP, FLASH, failure)
      expect(v).toMatchObject({ reason: 'quota', ofModel: true, exclude: true })
      expect(v.retryMs).toBeLessThanOrEqual(DAY)
    }
    expect(verdict(STEP, 'step-5', { code: 'PAYMENT_REQUIRED', status: 402, message: '余额不足' })).toMatchObject({ reason: 'billing' })
  })
  it('Tencent: only its own code or words mean the month is used up', () => {
    for (const message of ['20097 | month allocated quota  exceeded', '429: {"error":{"code":"20097","message":"x"}}', '{"error":{"code":20097}}']) {
      expect(verdict(TX, 'deepseek-v4.1-flash-1214', { code: 'RATE_LIMIT', status: 429, message })).toMatchObject({ reason: 'quota' })
    }
    for (const message of ['tpm rate limit exceeded', '{"error":{"code":429,"message":"rate","details":{"code":20097}}}', 'tpm rate limit exceeded, request 20097', '{"error":{"code":"429","message":"rate","request_id":"20097"}}']) {
      expect(verdict(TX, 'deepseek-v4.1-flash-1214', { code: 'RATE_LIMIT', status: 429, message, providerRetryAfterMs: 1_000 })).toMatchObject({ reason: 'rate', retryMs: 1_000 })
    }
  })
  it('a number in another provider\'s message is no quota', () => {
    expect(classify429({ message: 'Too many requests (id 20097)' })).toBe('rate')
  })

  it('StepFun, two accounts: the one whose Flash is used up still serves other models, and the other one serves Flash', async () => {
    const p = getCatalogProfile(STEP)!, asked: string[] = []
    let left = 60
    const lines = new Lines({
      registry,
      store: { unreadable: false, save: (x: unknown) => x, read: () => ({ revision: 1,
        groups: ['a', 'b'].map(id => ({ id: 'g-' + id, route: p.id, label: id, limit: 2 })),
        endpoints: ['a', 'b'].map(id => ({ id, group: 'g-' + id, route: p.id, label: id, limit: 2, enabled: true, providerRef: 'step-' + id })) }) } as never,
      target: (ep: { providerRef?: string }, model?: string) => ({ route: p.id, baseURL: p.exactBases[0]!, model: model ?? FLASH, provider: ep.providerRef! }),
      check: async (ep: { id: string; providerRef?: string; group: string }) => {
        asked.push(ep.id)
        const percent = ep.id === 'a' ? 100 - left : 10
        return { route: p.id, baseURL: p.exactBases[0]!, model: FLASH, provider: ep.providerRef!, account: ep.group, checkedAt: Date.now(), eligible: percent < 100,
          ...percent < 100 ? {} : { reason: 'QUOTA_EXHAUSTED' },
          windows: [{ key: 'monthly', percent, status: percent < 100 ? 'ok' : 'exhausted', resetsAt: new Date(Date.now() + 20 * DAY).toISOString() }] }
      },
    } as never)
    const seat = (session: string, model?: string, exclude: string[] = []) =>
      lines.acquire(session, new AbortController().signal, undefined, undefined, { until: Date.now(), ...model ? { model } : {}, excludeEndpoints: exclude })
    try {
      await lines.refresh()
      const first = await seat('s1', undefined, ['b'])
      expect(first.endpointId).toBe('a')
      expect(first.admit()).toBe(true)
      asked.length = 0
      first.finish({ state: 'refused', reason: 'quota', retryMs: 6 * HOUR, ofModel: true })
      expect(asked).toEqual(['a'])
      await expect(seat('s2', undefined, ['b'])).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect((await seat('s2')).endpointId).toBe('b')
      expect((await seat('s3', 'step-5', ['b'])).endpointId).toBe('a')

      // The whole plan was out: its reading says so, and from then on the reading alone says when it is back.
      left = 0
      const step = await seat('s4', 'step-5', ['b'])
      expect(step.admit()).toBe(true)
      step.finish({ state: 'refused', reason: 'quota', retryMs: 6 * HOUR, ofModel: true })
      await new Promise(r => setTimeout(r, 0))
      await expect(seat('s5', 'step-5', ['b'])).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      left = 50
      await lines.refresh()
      expect((await seat('s6', 'step-5', ['b'])).endpointId).toBe('a')
    } finally { lines.dispose() }
  })
})

describe('Only the plan address is the plan', () => {
  const PLAN: Record<string, string[]> = {
    'stepfun-step-plan-cn': ['https://api.stepfun.com/v1', 'https://api.stepfun.com/step_plan', 'https://api.stepfun.com/step_plan/v2', 'https://api.stepfun.com/step_plan/v1/../../v1', 'https://api.stepfun.ai/step_plan/v1', 'https://api.stepfun.com/STEP_PLAN/v1'],
    'chutes-subscription': ['https://api.chutes.ai/v1', 'https://llm.chutes.ai', 'https://llm.chutes.ai/v2', 'https://my-chute.chutes.ai/v1', 'https://llm.chutes.ai.example.com/v1'],
    'minimax-m-plan-cn': ['https://api.minimax.io/v1', 'https://api-us.minimax.io/v1', 'https://api.minimax.cn/anthropic', 'https://api.minimax.cn/v1/text', 'https://api.minimaxi.com/v1'],
    'minimax-m-plan-global': ['https://api.minimax.cn/v1', 'https://api-us.minimax.io/v1', 'https://api.minimax.io/anthropic'],
    'tencent-tokenhub-personal': ['https://tokenhub.tencentmaas.com/v1', 'https://tokenhub.tencentmaas.com/plan', 'https://tokenhub-intl.tencentmaas.com/plan/v3', 'https://tokenhub.tencentmaas.com/plan/anthropic', 'https://api.lkeap.cloud.tencent.com/coding/v3', 'https://tokenhub.tencentmaas.com/plan/v3?x=1', 'https://tokenhub.tencentmaas.com:8443/plan/v3'],
  }
  it.each(Object.entries(PLAN))('%s', (id, wrong) => {
    const p = getCatalogProfile(id)!, model = p.flash1214Ids[0]!
    const row = (baseURL: string, api = 'openai-completions') => ({ api, baseURL, apiKeyEnv: 'SOME_KEY', models: [{ id: model }] })
    // Under the plan's own id, one of its aliases, and a name of the user's.
    for (const provider of [p.defaultProvider, p.aliases[0]!, 'my-account']) for (const baseURL of wrong) {
      const rows = { [provider]: row(baseURL) }, own = createChannelRegistry(() => rows)
      expect(own.matchProvider(provider, rows[provider]!)?.id, `${provider} ${baseURL}`).not.toBe(id)
      for (const found of discoverChannels(rows, own)) {
        expect(found.route, `${provider} ${baseURL}`).not.toBe(id)
        expect(found.billing, `${provider} ${baseURL}`).not.toBe('subscription')
      }
    }
    const right = { mine: row(p.exactBases[0]!) }
    expect(createChannelRegistry(() => right).matchProvider('mine', right.mine)?.id).toBe(id)
    const otherWire = { mine: row(p.exactBases[0]!, 'anthropic-messages') }
    expect(discoverChannels(otherWire, createChannelRegistry(() => otherWire)).map(d => d.status)).toEqual(['excluded'])
  })
})
