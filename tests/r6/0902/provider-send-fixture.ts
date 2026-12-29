import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { afterEach, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease } from '../../../subscription/contracts.ts'
import { configuredSettings, createHostProviders, createOfficialLocks } from '../../../subscription/host-providers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import * as http from '../../../subscription/quota-adapters/http.mjs'
import { SessionWarmer } from '../../../subscription/session-warmer.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

export function fixture(route: string, options: { persist?: boolean; records?: Map<string, any>; locale?: 'zh' | 'en' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sf-wire-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const p = getCatalogProfile(route)!, provider = p.defaultProvider, baseURL = p.exactBases[0]!
  const model = p.flash1214Ids[0] ?? p.supportedModelIds[0]!, sessionId = 'test-session'
  const first = route === 'zenmux-builder' ? 'sk-ss-v1-test-only' : p.quota === 'mimo' ? 'tp-fixture' : 'opaque-fixture'
  const profile = { api: p.api, baseURL, apiKeyEnv: 'TEST_KEY', models: [{ id: model }] }
  const state = { key: first, profile: { ...profile }, url: baseURL, header: '', error: '', mode: 'ok', beforeHeaders: () => {} }
  const rows = { [provider]: profile }, ep = { id: 'a', group: 'g', route, label: 'Test', limit: 2, enabled: true, providerRef: provider }
  let plan = { revision: 1, groups: [{ id: 'g', route, label: 'Test', limit: 2 }], endpoints: [ep] }
  const store = { read: () => structuredClone(plan), save: (next: typeof plan) => (plan = { ...next, revision: plan.revision + 1 }) }
  const registry = createChannelRegistry(() => rows, () => [{ ...ep, baseURL }])
  const sent: string[] = [], listeners = new Map<string, Function[]>()
  const end = new AbortController(), deferred = Promise.withResolvers<void>()
  const future = new Date(Date.now() + 3600_000).toISOString()
  const requests: string[] = []
  const get = async () => {
    const data = { usage_percentage: 0.25, remaining_flows: 75, resets_at: future }
    if (state.mode === 'pending') await deferred.promise
    if (state.mode === '503') throw Error('SERVICE_HTTP_503')
    if (state.mode === '422') throw { status: 422 }
    if (route === 'zenmux-builder') return { data: {
      plan: { tier: 'max', expires_at: future }, account_status: state.mode === 'frozen' ? 'suspended' : 'healthy',
      quota_5_hour: { ...data, remaining_flows: state.mode === '5h' ? 0 : 75 },
      quota_7_day: { ...data, remaining_flows: state.mode === '7d' ? 0 : 75 },
    } }
    if (p.quota === 'stepfun') {
      const now = Date.now(), expires = now + (state.mode === 'expired' ? -1 : 3_600_000)
      const scope = state.mode === 'enterprise' ? 'organization' : state.mode === 'missing' ? undefined : 'personal_account'
      return { schema_version: 1, observed_at_ms: now, scope,
        plan: { state: state.mode === 'canceled' ? 'canceled' : 'known', family: 'token', name: 'Token-Plus', subscription: { id: '1', expires_at_ms: expires } },
        quota: { state: 'known', allowed: state.mode !== 'denied', reason: null, windows: [], credit_buckets: [
          { type: 'subscription', total: '1000', remaining: state.mode === 'exhausted' ? '0' : '900', expires_at_ms: expires },
          { type: 'booster', total: '1000', remaining: '1000', expires_at_ms: expires }] } }
    }
    if (route === 'stepfun-step-plan-global') return { object: 'account', type: state.mode === 'ok' ? 'prepaid' : state.mode === 'missing' ? undefined : 'postpaid' }
    if (p.quota === 'venice') return { data: {
      accessPermitted: true, apiTier: { id: 'pro-plus', isCharged: false }, keyExpiration: null, nextEpochBegins: future,
      balances: { USD: state.key === first ? 0 : 5, DIEM: 0, BUNDLED_CREDITS: 2 },
    } }
    return { object: 'token_plan', plan_code: 'global-personal', auto_renew: false, claw_enabled: false,
      period: { start_at: new Date(Date.now() - 86400_000).toISOString().slice(0, 19).replace('T', ' '), end_at: future.slice(0, 19).replace('T', ' ') },
      quota: { total_credits: 100, used_credits: 1, remaining_credits: 99 } }
  }
  vi.spyOn(http, 'createQuotaGet').mockImplementation(binding => { requests.push(binding.token); return get as never })
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/alpha/')) throw Error('UNEXPECTED_NETWORK')
    if (state.mode === 'pending') await deferred.promise
    if (url.endsWith('/subscriptions')) return Response.json([{ status: 'active', currentPeriodEnd: future }])
    return Response.json({ credits: { monthlyCredits: 10, purchasedCredits: 0, payAsYouGoCredits: state.mode === 'paid' ? 50 : 0 } })
  })
  const stream = (input: any, next?: Function) => listeners.get('llm/stream')![0]!(input, next)
  const records = options.records ?? new Map<string, any>()
  const notify = (id: string) => listeners.get('credentials/record-updated')?.forEach(fn => fn(id))
  const ctx = {
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: rows } }, { ns: 'standalone', value: state.profile, revision: 1 }] },
    credentials: { resolve: async () => { if (state.error) throw Error(state.error); return { value: state.key } },
      listRecords: async () => [...records].map(([key, { kind }]) => ({ key, kind })),
      readRecord: async (id: string) => records.get(id),
      modifyRecord: async (id: string, update: Function) => { const record = await update(records.get(id)); records.set(id, record); notify(id); return record },
      deleteRecord: async (id: string) => { records.delete(id); notify(id) },
    },
    logger: { warn() {} }, get() {}, effect() {}, emit() {},
    on(event: string, handler: Function) {
      const handlers = listeners.get(event) ?? []
      handlers.unshift(handler)
      listeners.set(event, handlers)
      return () => handlers.splice(handlers.indexOf(handler), 1)
    },
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'standalone', settingsPath: [] }],
      registerAdapter() {},
      async prepareCall(config: any) {
        return { config, adapterDefaults: {}, context: { contextWindow: 1_048_576 },
          stream: (input: any) => stream(input, async function* () {
            state.beforeHeaders()
            const apiKey = state.key, headers = new Headers()
            if (state.header) headers.set('authorization', 'Bearer ' + state.header)
            const hooks = listeners.get('llm-pi-ai/request-headers')!
            const next = (i = 0): Headers => hooks[i] ? hooks[i]!({ ...input, baseURL: state.url }, headers, () => next(i + 1)) : headers
            sent.push(next().get('authorization') ?? 'Bearer ' + apiKey)
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }),
        }
      },
    },
  }
  const { providers, effectiveProfiles } = configuredSettings(ctx as never)
  const hp = createHostProviders({ ctx: ctx as never, root, store: store as never, providers, effectiveProfiles, registry,
    stored: () => undefined, account: {} as never, officialLocks: createOfficialLocks(),
    endSignal: end.signal, noteDiff: () => {}, setBindings: () => {} })
  const lines = new Lines({ file: options.persist ? join(root, 'lines.json') : undefined, store: store as never, registry, check: hp.check, keyStamp: hp.keyStamp,
    credentialCheck: hp.credentialCheck, identifyCredential: hp.identifyCredential, models: () => [model],
    target: () => ({ route, baseURL, model, provider }) })
  cleanup.push(() => { deferred.resolve(); end.abort(); lines.dispose(); hp.dispose() })
  const acquire = async (id: string, signal: AbortSignal): Promise<LiveLease> => {
    const seat = await lines.acquire(id, signal, undefined, undefined, { until: Date.now(), noQuotaWait: true })
    return { ...seat, verifyPlanKey: bind => lines.verifyPlanKey(seat.endpointId, bind) }
  }
  installLiveAdapter(ctx as never, { acquire }, registry, { locale: () => options.locale ?? 'zh' })
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] })]
  const desk = async () => {
    let failure: LlmFailure | undefined
    for await (const chunk of stream({ provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId, messages })) {
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason.failure
    }
    return failure
  }
  const warm = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warmer = new SessionWarmer({ ctx: ctx as never, registry, acquire, options: { intervalMs: 1000, now: () => tick } })
    let tick = Date.now()
    try {
      warmer.touch({ sessionId, route, provider, model, baseURL, endpointId: ep.id, messages, inputTokens: 5000, billing: 'subscription' })
      tick += 1001
      await vi.advanceTimersByTimeAsync(1001)
    } finally { warmer.dispose(); vi.useRealTimers() }
  }
  const keyChanged = () => listeners.get('credentials/reference-updated')?.forEach(fn => fn(profile.apiKeyEnv))
  const settingsChanged = () => [...listeners.get('settings/document-updated') ?? []].reverse().forEach(fn => fn('standalone'))
  const override = () => listeners.get('loader/volatile-update')?.forEach(fn => fn())
  return { override, settingsChanged, keyChanged, store, ep, requests, records, state, first, sent, lines, desk, warm, effectiveProfiles, provider, deferred, model, profile, messages, acquire, registry, root, hp, end, ctx }
}
