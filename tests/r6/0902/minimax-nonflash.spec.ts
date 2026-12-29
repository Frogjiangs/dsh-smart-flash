import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { createHostProviders, createOfficialLocks } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { followup, hostFixture, textReply } from '../service/host-fixture.ts'

const MINIMAX = 'minimax-m-plan-cn', KIMI = 'kimi-code-plan-cn', HOUR = 3_600_000
const mmPlan = getCatalogProfile(MINIMAX)!, BASE = mmPlan.exactBases[0]!
const asked: string[] = []

vi.mock('../../../subscription/quota-adapters/http.mjs', async load => {
  const real = await load<typeof import('../../../subscription/quota-adapters/http.mjs')>()
  return {
    ...real,
    createQuotaGet: (binding: never) => real.createQuotaGet(binding, {
      lookup: async () => [{ address: '1.1.1.1', family: 4 }],
      transport: async (r: { servername: string; path: string; headers: Record<string, string> }) => {
        asked.push(`${r.servername}${r.path}`)
        if (r.servername === new URL(BASE).hostname) {
          return Response.json({
            base_resp: { status_code: 0 },
            model_remains: [{
              model_name: 'general', current_interval_status: 1, current_interval_used_percent: '6%', end_time: Date.now() + 4 * HOUR,
              current_weekly_status: 1, current_weekly_used_percent: '14%', weekly_end_time: Date.now() + 100 * HOUR,
            }],
          })
        }
        if (r.servername === 'api.kimi.com') {
          return Response.json({
            goods_version: 2,
            usages: {
              limit_5h: { used_ratio: 0.2, reset_time: new Date(Date.now() + 3 * HOUR).toISOString() },
              limit_month_total: { used_ratio: 0.3, reset_time: new Date(Date.now() + 240 * HOUR).toISOString() },
            },
          })
        }
        throw Error('Unexpected offline request: ' + r.servername)
      },
    } as never),
  }
})

let root = '', close: (() => Promise<void>) | undefined
beforeEach(() => { asked.length = 0; root = fs.mkdtempSync(join(tmpdir(), 'sf-mm-m4-')) })
afterEach(async () => {
  vi.unstubAllGlobals()
  await close?.(); close = undefined
  fs.rmSync(root, { recursive: true, force: true })
})

describe('MiniMax with only MiniMax-M4 (no Flash 1214) & requires-proof non-Flash fallback', () => {
  it('reads quota and accepts overage consent while blocking Flash misrouting and pre-consent sends', async () => {
    const rows = {
      [mmPlan.defaultProvider]: { api: mmPlan.api, baseURL: BASE, apiKeyEnv: 'FIXTURE_MM', models: [{ id: 'MiniMax-M4' }] },
    }
    const plan = {
      revision: 1,
      groups: [{ id: 'g-mm', route: MINIMAX, label: 'MiniMax', limit: 2 }],
      endpoints: [{ id: 'mm-1', group: 'g-mm', route: MINIMAX, label: 'MiniMax', limit: 2, enabled: true, providerRef: mmPlan.defaultProvider }],
    }
    const keys: Record<string, string> = { FIXTURE_MM: 'sk-cp-fixture-1' }
    const registry = createChannelRegistry(() => rows as never, () => plan.endpoints as never)
    const hp = createHostProviders({
      ctx: { on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {}, credentials: { resolve: async (ref: string) => ({ value: keys[ref] }) } } as never,
      root, store: { read: () => plan } as never, registry,
      providers: () => rows as never, stored: () => undefined,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
    })
    const lines = new Lines({
      store: { unreadable: false, read: () => structuredClone(plan), save: (n: unknown) => n } as never,
      registry, check: hp.check, keyStamp: hp.keyStamp,
      target: (ep, model, strict) => { const { target: { ref, ...t } } = hp.profileOf(ep, model, strict); return { ...t, provider: ref } },
      file: join(root, 'lines.json'),
    })
    hp.attachLines(lines)
    try {
      // Flash 1214 is not configured -> profileOf for LIVE_MODEL must fail with MODEL_NOT_CONFIGURED.
      expect(() => hp.profileOf(plan.endpoints[0]!)).toThrow('MODEL_NOT_CONFIGURED')

      // Even before consent, quota can be read and keyStamp succeeds via meterProfile fallback to MiniMax-M4.
      await lines.refresh()
      expect(lines.view('').meters[MINIMAX]?.eligible).toBe(true)
      expect(asked.some(u => u.includes('/remains_percent'))).toBe(true)
      expect(await hp.keyStamp(plan.endpoints[0]!)).toContain(BASE)

      // Before consent: zero sends allowed for Flash 1214 OR MiniMax-M4.
      expect(lines.billingOf(MINIMAX)).toBe('unknown')
      await expect(lines.acquire('s1', new AbortController().signal, undefined, undefined, { until: Date.now() }))
        .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      await expect(lines.acquire('s2', new AbortController().signal, undefined, undefined, { model: 'minimax-m4', until: Date.now() }))
        .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

      // Confirm on account card -> succeeds, still blocks Flash 1214, allows MiniMax-M4.
      await lines.setOverageConsent('mm-1', true)
      expect(lines.view('').channels.find(c => c.id === MINIMAX)?.overageConsent?.confirmed).toEqual(['mm-1'])
      expect(lines.billingOf(MINIMAX)).toBe('subscription')
      const seat = await lines.acquire('s3', new AbortController().signal, undefined, undefined, { model: 'minimax-m4' })
      expect([seat.route, seat.model, seat.billing, seat.admit()]).toEqual([MINIMAX, 'MiniMax-M4', 'subscription', true])
      seat.finish({ state: 'ok' })
      await expect(lines.acquire('s4', new AbortController().signal, undefined, undefined, { until: Date.now() }))
        .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

      // Uncheck -> blocked immediately.
      await lines.setOverageConsent('mm-1', false)
      await expect(lines.acquire('s5', new AbortController().signal, undefined, undefined, { model: 'minimax-m4', until: Date.now() }))
        .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
    } finally {
      lines.dispose()
      hp.dispose()
    }
  })

  it('allows requires-proof non-Flash plans (Kimi Code) to read quota via meterProfile without admitting sends', async () => {
    const kimi = getCatalogProfile(KIMI)!
    const rows = { [kimi.defaultProvider]: { api: kimi.api, baseURL: kimi.exactBases[0]!, apiKeyEnv: 'K_KIMI', models: [{ id: kimi.supportedModelIds[0]! }] } }
    const ep = { id: 'kimi-1', group: 'g-kimi', route: KIMI, label: 'Kimi', limit: 2, enabled: true, providerRef: kimi.defaultProvider }
    const plan = { revision: 1, groups: [{ id: 'g-kimi', route: KIMI, label: 'Kimi', limit: 2 }], endpoints: [ep] }
    const registry = createChannelRegistry(() => rows as never, () => [ep] as never)
    const hp = createHostProviders({
      ctx: { on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {}, credentials: { resolve: async () => ({ value: 'sk-kimi-fixture-1' }) } } as never,
      root, store: { read: () => plan } as never, registry,
      providers: () => rows as never, stored: () => undefined,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
    })
    try {
      expect(() => hp.profileOf(ep)).toThrow('MODEL_NOT_CONFIGURED')
      const binding = await hp.check(ep, new AbortController().signal)
      expect(binding.route).toBe(KIMI)
      expect(binding.windows?.length).toBeGreaterThan(0)
    } finally {
      hp.dispose()
    }
  })

  it('real DSH host: MiniMax configured with only MiniMax-M4 reads quota, confirms on card, and sends nothing before confirmation', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'from go'), {
      mutable: true,
      providers: {
        [mmPlan.defaultProvider]: {
          displayName: 'MiniMax', api: mmPlan.api, baseURL: BASE, apiKeyEnv: 'FIXTURE_MM',
          models: [{ id: 'DeepSeek-Flash' }, { id: 'MiniMax-M4' }],
        },
      } as never,
      credentials: { FIXTURE_MM: 'sk-cp-fixture-1' },
    })
    close = host.close
    const upstream = globalThis.fetch, sent: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (new URL(req.url).origin !== new URL(BASE).origin) return upstream(req)
      sent.push(req.headers.get('authorization') ?? '')
      return textReply((await req.json() as { model: string }).model, 'from minimax')
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const agent = await host.create('mm-m4')
    const rpc = (command: unknown) => host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'mm-m4', command },
    }) as Promise<LiveView>

    const added = await rpc({ kind: 'changePlan', change: { addProvider: mmPlan.defaultProvider } })
    const endpoint = added.endpointPlan.endpoints.find(e => e.route === MINIMAX)!.id

    // Remove DeepSeek-Flash in DSH settings so MiniMax only has MiniMax-M4 left.
    const desc = host.ctx.settings.describe({ redactSecrets: true })
    const piAi = desc.find(s => String(s.ns) === 'llm-pi-ai')!
    await host.ctx.settings.mutate('llm-pi-ai' as never, [
      { op: 'set', path: ['providers', mmPlan.defaultProvider, 'models'], value: [{ id: 'MiniMax-M4' }] },
    ], piAi.revision)

    const refreshed = await rpc({ kind: 'refresh' })
    expect(refreshed.meters[MINIMAX]?.eligible).toBe(true)
    expect(refreshed.channels.find(c => c.id === MINIMAX)?.overageConsent?.confirmed).toEqual([])

    // Before consent, picking MiniMax sends zero requests.
    await rpc({ kind: 'pick', value: MINIMAX })
    await followup(agent, 'before consent')
    expect(sent).toEqual([])

    // Checking the overage consent box on the account card succeeds even with only MiniMax-M4 configured.
    const after = await rpc({ kind: 'setOverageConsent', endpoint, allow: true })
    expect(after.channels.find(c => c.id === MINIMAX)?.overageConsent?.confirmed).toEqual([endpoint])
    expect(after.meters[MINIMAX]?.eligible).toBe(true)
    // Flash 1214 chat still sends nothing to MiniMax because only MiniMax-M4 is configured.
    await followup(agent, 'flash without flash model')
    expect(sent).toEqual([])
  }, 60_000)

  it('real DSH host: brand-new MiniMax with ONLY MiniMax-M4 (never had Flash) discovers, adds via addProvider and saveEndpoints, reads quota, and confirms', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'from go'), {
      providers: {
        [mmPlan.defaultProvider]: {
          displayName: 'MiniMax', api: mmPlan.api, baseURL: BASE, apiKeyEnv: 'FIXTURE_MM',
          models: [{ id: 'MiniMax-M4' }],
        },
      } as never,
      credentials: { FIXTURE_MM: 'sk-cp-fixture-1' },
    })
    close = host.close
    const upstream = globalThis.fetch, sent: Array<{ auth: string; model: string }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (new URL(req.url).origin !== new URL(BASE).origin) return upstream(req)
      const body = await req.json() as { model: string }
      sent.push({ auth: req.headers.get('authorization') ?? '', model: body.model })
      return textReply(body.model, 'from minimax')
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const agent = await host.create('mm-fresh-m4')
    const rpc = (command: unknown) => host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'mm-fresh-m4', command },
    }) as Promise<LiveView>

    // 1. Discovery must expose MiniMax-M4-only as opt-in-required (NOT excluded).
    const initial = await rpc({ kind: 'read' })
    expect(initial.discovered?.find(d => d.providerId === mmPlan.defaultProvider)).toMatchObject({
      route: MINIMAX, model: 'MiniMax-M4', status: 'opt-in-required', bound: false,
    })

    // 2. Direct saveEndpoints must also succeed without Flash 1214 configured.
    const savedDirect = await rpc({
      kind: 'saveEndpoints',
      plan: {
        ...initial.endpointPlan,
        groups: [...initial.endpointPlan.groups, { id: `${MINIMAX}-g1`, route: MINIMAX, label: 'MiniMax', limit: 2 }],
        endpoints: [...initial.endpointPlan.endpoints, {
          id: `${MINIMAX}-1`, group: `${MINIMAX}-g1`, route: MINIMAX, label: 'MiniMax', limit: 2, enabled: true, providerRef: mmPlan.defaultProvider,
        }],
      },
    })
    expect(savedDirect.endpointPlan.endpoints.some(e => e.route === MINIMAX && e.enabled)).toBe(true)

    // Remove it and verify addProvider path on a brand-new account too.
    await rpc({ kind: 'changePlan', change: { remove: [`${MINIMAX}-1`] } })
    const added = await rpc({ kind: 'changePlan', change: { addProvider: mmPlan.defaultProvider } })
    const endpoint = added.endpointPlan.endpoints.find(e => e.route === MINIMAX)!.id

    // 3. Quota reads via /remains_percent even before overage consent.
    const refreshed = await rpc({ kind: 'refresh' })
    expect(asked.some(u => u.includes('/remains_percent'))).toBe(true)
    expect(refreshed.meters[MINIMAX]?.eligible).toBe(true)
    expect(refreshed.channels.find(c => c.id === MINIMAX)?.overageConsent?.confirmed).toEqual([])

    // 4. Pre-consent sends zero requests to MiniMax.
    await rpc({ kind: 'pick', value: MINIMAX })
    await followup(agent, 'before consent')
    expect(sent).toEqual([])

    // 5. Confirm on account card -> succeeds; Flash 1214 still never routes to MiniMax-M4.
    const confirmed = await rpc({ kind: 'setOverageConsent', endpoint, allow: true })
    expect(confirmed.channels.find(c => c.id === MINIMAX)?.overageConsent?.confirmed).toEqual([endpoint])
    expect(confirmed.meters[MINIMAX]?.eligible).toBe(true)
    await followup(agent, 'flash still blocked')
    expect(sent).toEqual([])
  }, 60_000)
})
