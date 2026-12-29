import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { textReply } from '../service/host-fixture.ts'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease } from '../../../subscription/contracts.ts'
import { createDefaultModel } from '../../../subscription/default-model.ts'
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

function fixture(route: string) {
  const root = mkdtempSync(join(tmpdir(), 'sf-wire-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const p = getCatalogProfile(route)!, provider = p.defaultProvider, baseURL = p.exactBases[0]!
  const model = p.flash1214Ids[0] ?? p.supportedModelIds[0]!, sessionId = 'test-session'
  const first = p.quota === 'mimo' ? 'tp-fixture' : 'opaque-fixture'
  const profile = { api: p.api, baseURL, apiKeyEnv: 'TEST_KEY', models: [{ id: model }] }
  const state = { key: first, profile: { ...profile }, url: baseURL, header: '', error: '', mode: 'ok', beforeHeaders: () => {} }
  const rows = { [provider]: profile }, ep = { id: 'a', group: 'g', route, label: 'Test', limit: 2, enabled: true, providerRef: provider }
  const store = { read: () => ({ revision: 1, groups: [{ id: 'g', route, label: 'Test', limit: 2 }], endpoints: [ep] }) }
  const registry = createChannelRegistry(() => rows, () => [{ ...ep, baseURL }])
  const sent: string[] = [], listeners = new Map<string, Function[]>()
  const end = new AbortController(), deferred = Promise.withResolvers<void>()
  const future = new Date(Date.now() + 3600_000).toISOString()
  const get = async () => {
    if (state.mode === 'pending') await deferred.promise
    if (state.mode === '503') throw Error('SERVICE_HTTP_503')
    if (p.quota === 'venice') return { data: {
      accessPermitted: true, apiTier: { id: 'pro-plus', isCharged: false }, keyExpiration: null, nextEpochBegins: future,
      balances: { USD: state.key === first ? 0 : 5, DIEM: 0, BUNDLED_CREDITS: 2 },
    } }
    return { object: 'token_plan', plan_code: 'global-personal', auto_renew: false, claw_enabled: false,
      period: { start_at: new Date(Date.now() - 86400_000).toISOString().slice(0, 19).replace('T', ' '), end_at: future.slice(0, 19).replace('T', ' ') },
      quota: { total_credits: 100, used_credits: 1, remaining_credits: 99 } }
  }
  vi.spyOn(http, 'createQuotaGet').mockReturnValue(get as never)
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/alpha/')) throw Error('UNEXPECTED_NETWORK')
    if (state.mode === 'pending') await deferred.promise
    if (url.endsWith('/subscriptions')) return Response.json([{ status: 'active', currentPeriodEnd: future }])
    return Response.json({ credits: { monthlyCredits: 10, purchasedCredits: 0, payAsYouGoCredits: state.mode === 'paid' ? 50 : 0 } })
  })
  const stream = (input: any, next?: Function) => listeners.get('llm/stream')![0]!(input, next)
  const ctx = {
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: rows } }, { ns: 'standalone', value: state.profile }] },
    credentials: { resolve: async () => { if (state.error) throw Error(state.error); return { value: state.key } } },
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
  const lines = new Lines({ store: store as never, registry, check: hp.check, keyStamp: hp.keyStamp,
    credentialCheck: hp.credentialCheck, identifyCredential: hp.identifyCredential, models: () => [model],
    target: () => ({ route, baseURL, model, provider }) })
  cleanup.push(() => { deferred.resolve(); end.abort(); lines.dispose(); hp.dispose() })
  const acquire = async (id: string, signal: AbortSignal): Promise<LiveLease> => {
    const seat = await lines.acquire(id, signal, undefined, undefined, { until: Date.now(), noQuotaWait: true })
    return { ...seat, verifyPlanKey: bind => lines.verifyPlanKey(seat.endpointId, bind) }
  }
  installLiveAdapter(ctx as never, { acquire }, registry)
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] })]
  const desk = async () => Array.fromAsync(stream({ provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId, messages }))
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
  return { state, first, sent, lines, desk, warm, effectiveProfiles, provider, deferred, model, profile, messages, acquire, registry, root, hp, end, ctx }
}

for (const route of ['mimo-sgp', 'mimo-ams', 'venice-subscription', 'command-code']) {
  for (const path of ['desk', 'warm'] as const) {
    it(route + ' ' + path + ' checks the actual send after the host resolves its SDK key', async () => {
      const f = fixture(route)
      await f.lines.refresh()
      expect(f.lines.gatewayRows()[0]?.meter).toMatchObject({ eligible: true })
      await f[path]()
      expect(f.sent).toEqual(['Bearer ' + f.first])
      f.sent.length = 0
      f.state.beforeHeaders = () => { f.state.key = route.startsWith('mimo') ? 'ttp-team' : 'other-key' }
      await f[path]()
      expect(f.sent).toEqual(['Bearer ' + f.first])
      f.sent.length = 0
      f.state.key = f.first
      f.state.beforeHeaders = () => { f.state.header = 'other-key' }
      await f[path]()
      expect(f.sent).toEqual([])
      f.state.header = ''
      f.state.beforeHeaders = () => { f.state.profile = { ...f.state.profile, apiKeyEnv: 'OTHER_KEY' } }
      await f[path]()
      expect(f.sent).toEqual([])
      f.state.beforeHeaders = () => { f.state.url = 'https://api.xiaomimimo.com/v1' }
      await f[path]()
      expect(f.sent).toEqual([])
    })
  }
  it(route + ' never sends during the first pending read or a stale refresh', async () => {
    const f = fixture(route)
    f.state.mode = 'pending'
    const read = f.lines.refresh()
    await f.desk()
    await f.warm()
    expect(f.sent).toEqual([])
    f.deferred.resolve()
    await read
    if (route === 'command-code') {
      const seat = await f.lines.acquire('stale', new AbortController().signal)
      const next = Promise.withResolvers<void>()
      vi.stubGlobal('fetch', () => next.promise)
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000)
      void f.lines.refresh()
      expect(seat.admit()).toBe(false)
      seat.finish({ state: 'unsent' })
      await f.desk()
      await f.warm()
      expect(f.sent).toEqual([])
      next.resolve()
    }
  })
  if (route.startsWith('mimo')) it(route + ' blocks a failed read', async () => {
    const f = fixture(route)
    f.state.mode = '503'
    await f.lines.refresh()
    await f.desk()
    await f.warm()
    expect(f.sent).toEqual([])
  })
}

it('reads the independent reference without a notification and never projects thrown credential values', async () => {
  const f = fixture('venice-subscription')
  expect(f.effectiveProfiles(true)?.get(f.provider)?.apiKeyEnv).toBe('TEST_KEY')
  f.state.profile = { ...f.state.profile, apiKeyEnv: 'NEXT_KEY' }
  expect.soft(f.effectiveProfiles(true)?.get(f.provider)?.apiKeyEnv).toBe('NEXT_KEY')
  f.state.error = 'PrivateValueWithNoPrefix'
  await f.lines.refresh()
  expect(JSON.stringify(f.lines.view('desk'))).not.toContain(f.state.error)
})

it('DSH pi-ai dispatch uses the verified Venice key even if the adapter resolves another key', async () => {
  const f = fixture('venice-subscription')
  await f.lines.refresh()
  vi.stubEnv('DSH_HOME', f.root)
  vi.stubEnv('DSH_AGENTS_HOME', join(f.root, 'agents'))
  const ctx = new Context(), sent: string[] = []
  try {
    ctx.provide('credentials', { resolve: async () => ({ value: 'other-key' }) })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: { [f.provider]: { ...f.profile, models: [{ id: f.model, contextWindow: 128_000 }] } } } as never)
    await ctx.plugin({ name: 'test-plan-send', inject: ['llm'], apply: (scope: Context) =>
      installLiveAdapter(scope, { acquire: f.acquire }, f.registry) })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init)
      sent.push(r.headers.get('authorization') ?? '')
      return textReply(f.model)
    })
    await Array.fromAsync(ctx.llm.stream({ provider: LIVE_PROVIDER, model: LIVE_MODEL, messages: f.messages, sessionId: 'desk' } as never))
    expect(sent).toEqual(['Bearer ' + f.first])
  } finally { await ctx.fiber.dispose(); vi.unstubAllEnvs() }
})

it('a rejected Command Code account cannot become the default on uninstall or update', async () => {
  const f = fixture('command-code')
  f.state.mode = 'paid'
  f.hp.attachLines(f.lines)
  await f.lines.refresh()
  expect(f.lines.gatewayRows()[0]?.meter).toMatchObject({ eligible: false, reason: 'SUBSCRIPTION_UNPROVEN' })
  await f.desk()
  expect(f.sent).toEqual([])
  let selected = { provider: f.provider, model: f.model }
  const saveSelection = vi.fn(), on = vi.fn()
  const dm = createDefaultModel({
    file: join(f.root, 'default-model.json'), live: LIVE_PROVIDER, signal: f.end.signal,
    host: { on, llm: f.ctx.llm, get: name => name === 'agentDefaultModel'
      ? { currentSelection: () => selected, saveSelection } : { dir: '/fixture' } },
    subscription: f.hp.canRestoreDefault, verifyRestore: f.hp.verifyRestoreDefault,
  })
  dm.fields()
  selected = { provider: LIVE_PROVIDER, model: LIVE_MODEL }
  expect(dm.fields().whenOff?.kind).toBe('paid')
  expect(dm.leave()).toBeUndefined()
  dm.left()
  f.end.abort()
  expect(on).not.toHaveBeenCalled()
  expect(saveSelection).not.toHaveBeenCalled()
})
