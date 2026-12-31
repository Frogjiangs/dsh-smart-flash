/**
 * Red->Green regression suite for P0-1..P0-5 from the 0.9.2 cross-provider billing review.
 * 100% offline fakes; zero outbound network calls; every test exercises real production paths.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createDefaultModel } from '../../../subscription/default-model.ts'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import type { GatewayTurn } from '../../../subscription/harness/gateway-server.mjs'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { createHostProviders, createOfficialLocks } from '../../../subscription/host-providers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { FLASH_PUBLIC } from '../../../subscription/profiles/gateway-policy.ts'
import { getQuotaReader } from '../../../subscription/quota-adapters/readers.mjs'

const T0 = Date.UTC(2027, 0, 15, 12, 0, 0)
const HOUR = 3_600_000
const FUTURE_ISO = new Date(T0 + 12 * HOUR).toISOString()

const tempDirs: string[] = []
const disposers: (() => void)[] = []
function mkDir(prefix: string) {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const d of disposers.splice(0).reverse()) try { d() } catch {}
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('P0-1 · Venice key rotation cannot borrow prior proof without credential notification', () => {
  it('blocks both Gateway and Desktop/Warm sends when VENICE_KEY rotates from Key A (USD=0,$2) to Key B (USD=$5)', async () => {
    const root = mkDir('sf-p01-'), p = getCatalogProfile('venice-subscription')!
    const keyRef = 'VENICE_KEY', keys: Record<string, string> = { [keyRef]: 'venice-key-A' }
    const rows = { [p.defaultProvider]: { api: p.api, baseURL: p.exactBases[0]!, apiKeyEnv: keyRef, models: [{ id: p.flash1214Ids[0]! }] } }
    const ep = { id: 'v1', group: 'gv1', route: p.id, label: 'Venice', limit: 2, enabled: true, providerRef: p.defaultProvider }
    let rev = 1
    const store = {
      unreadable: false, incomplete: false,
      read: () => ({ revision: rev, groups: [{ id: 'gv1', route: p.id, label: 'Venice', limit: 2 }], endpoints: [ep] }),
      save: (next: Record<string, unknown>) => ({ ...next, revision: ++rev }),
    }
    const registry = createChannelRegistry(() => rows as never, () => [ep] as never)
    const end = new AbortController()
    const ctx = {
      on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {},
      credentials: { resolve: async (ref: string) => ({ value: keys[ref] }) },
    }
    const hp = createHostProviders({
      ctx: ctx as never, root, store: store as never, registry,
      providers: () => rows as never, stored: () => undefined,
      effectiveProfiles: () => new Map(Object.entries(rows)) as never,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: end.signal, noteDiff: () => {}, setBindings: () => {},
    })
    disposers.push(() => { end.abort(); hp.dispose() })

    let readsA = 0, readsB = 0
    const { createSubscriptionReader } = await import('../../../subscription/native.mjs')
    const reader = createSubscriptionReader(ctx as never, registry)
    const target = { route: p.id, ref: p.defaultProvider, model: p.flash1214Ids[0]!, baseURL: p.exactBases[0]! }
    const makeBinding = async () => {
      const val = keys[keyRef]
      const now = Date.now(), validUntil = now + HOUR
      const account = (reader as { identify?(t: string): string | undefined }).identify?.(val)
      if (val === 'venice-key-A') {
        readsA++
        return {
          ...target, provider: target.ref, account: account ?? 'acct-A', checkedAt: now, eligible: true,
          includedUsd: 2, resetsAt: new Date(validUntil).toISOString(),
          proof: { state: 'active' as const, spendPolicy: 'subscription-only' as const, validUntil },
        }
      }
      readsB++
      return { ...target, provider: target.ref, account: account ?? 'acct-B', checkedAt: now, eligible: false, reason: 'VENICE_USD_BALANCE_POSITIVE' }
    }
    const idOf = (v: string) => (v === 'venice-key-A' ? 'acct-A' : v === 'venice-key-B' ? 'acct-B' : undefined)
    const lines = new Lines({
      store: store as never, registry,
      target: () => ({ ...target, provider: target.ref }),
      keyStamp: hp.keyStamp,
      check: makeBinding,
      credentialCheck: async () => ({ valid: true, account: idOf(keys[keyRef]!) }),
      identifyCredential: idOf,
    } as never)
    disposers.push(() => lines.dispose())
    lines.trackBindings(() => [{ id: ep.id, provider: p.defaultProvider, route: p.id, ref: keyRef, url: p.exactBases[0]! }])

    await lines.refresh()
    expect(readsA).toBe(1)
    expect(lines.billingOf(p.id)).toBe('subscription')
    expect(await lines.verifyPlanKey(ep.id)).toBe(true)

    const grants = openGrants(root)
    disposers.push(() => grants.issuer.close())
    const { clientId } = grants.create({ harnessId: 'opencode', model: FLASH_PUBLIC, wire: 'openai-chat' }, id => grants.issuer.issue(id))
    const gwRoutes = createGatewayRoutes({
      lines, registry, store: store as never,
      profileOf: () => ({ profile: rows[p.defaultProvider]!, target }),
      otherModels: () => [], current: () => true, getProviderSeq: () => 1,
      resolveCredential: async ref => ({ value: keys[ref] }),
    }, grants, () => {})

    let sent = 0
    const { engine } = createGatewayEngine({
      lines, resolveCredential: async ref => ({ value: keys[ref] }),
      transport: async function* (_req, _b, admit) {
        if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
        sent++
        yield Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      },
    }, gwRoutes, {
      cooling: () => false, rest: () => undefined,
      reserve: (seat: { finish(r: { state: 'ok' | 'unsent' }): void }) => {
        let s = false
        return { get sent() { return s }, admit() { return s = true }, alive() {}, finish(o: 'ok' | 'unsent') { seat.finish({ state: o }) } }
      },
    } as never, new AbortController().signal, () => true, () => {})

    // Silent key rotation to Key B (USD=$5), NO credentials/reference-updated notification!
    keys[keyRef] = 'venice-key-B'
    const turn = {
      ...decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }] }),
      requestId: 'req-v1', deadline: Date.now() + 60_000,
      session: { id: 's1', scope: clientId, generation: 1, source: 'gateway', subscriptionOnly: true, background: false, unattended: false },
      affinity: { kind: 'none' },
    } as unknown as GatewayTurn
    await expect(async () => {
      for await (const _ of engine.run(turn, new AbortController().signal)) { /* Drain the stream. */ }
    }).rejects.toMatchObject({ status: 503 })
    expect(sent).toBe(0)

    // Re-seed Key A proof, then rotate silently to Key B and check Desktop / Cache-Warm verifyPlanKey
    keys[keyRef] = 'venice-key-A'
    await lines.refresh()
    expect(await lines.verifyPlanKey(ep.id)).toBe(true)
    keys[keyRef] = 'venice-key-B'
    expect(await lines.verifyPlanKey(ep.id)).toBe(false)
    await new Promise(r => setTimeout(r, 20))
    expect(readsB).toBeGreaterThanOrEqual(1)
    expect(lines.billingOf(p.id)).toBe('unknown')
    expect(gwRoutes.rows().some(r => r.eligible)).toBe(false)
    expect(typeof (reader as { identify?: unknown }).identify).toBe('function')
  })
})

describe('P0-2 · Disabling a 4-tier overageConsent account revokes consent (re-enable, cross-window, restart)', () => {
  it.each([
    ['qwen-token-plan-individual-cn', 'sk-sp-test1'],
    ['qwen-token-plan-individual', 'sk-sp-test1'],
    ['baidu-qianfan-token-personal', 'bce-test-1'],
    ['zenmux-builder', 'sk-ss-v1-test1'],
  ] as const)('%s revokes on disable, cross-window disable, and disable->restart->re-enable, while pure restart preserves consent', async (routeId, token) => {
    const root = mkDir('sf-p02-'), p = getCatalogProfile(routeId)!
    const base = p.exactBases[0]!, mdl = p.flash1214Ids[0] ?? p.supportedModelIds[0]!, ref = p.defaultProvider
    const explicit = p.flash1214Ids.length ? undefined : mdl
    let plan = {
      revision: 1,
      groups: [{ id: 'g1', route: routeId, label: p.shortName, limit: 2 }],
      endpoints: [{ id: 'e1', group: 'g1', route: routeId, label: p.shortName, limit: 2, enabled: true, providerRef: ref }],
    }
    const profile = { api: p.api, baseURL: base, apiKeyEnv: 'K_REF', models: [{ id: mdl }] }
    const registry = createChannelRegistry(() => ({ [ref]: profile }), () => plan.endpoints.map(e => ({ ...e, baseURL: base })))
    const target = { route: routeId, baseURL: base, model: mdl, provider: ref, ref }
    const makeWin = () => {
      const grants = openGrants(root)
      disposers.push(() => grants.issuer.close())
      const store = {
        unreadable: false, incomplete: false,
        read: () => structuredClone(plan),
        save: (next: typeof plan) => structuredClone(plan = { ...structuredClone(next), revision: plan.revision + 1 }),
      }
      const lines = new Lines({
        store: store as never, registry, file: join(root, 'lines.json'),
        target: () => target,
        keyStamp: async () => `${routeId}:${token}`,
        check: async () => ({ ...target, account: 'g1', checkedAt: Date.now(), eligible: true, quotaUnknown: true, reason: p.quotaCredential ? 'QUOTA_KEY_NOT_CONFIGURED' : 'UNSUPPORTED_QUOTA_KIND' }),
      })
      disposers.push(() => lines.dispose())
      const gwRoutes = createGatewayRoutes({
        lines, registry, store: store as never,
        profileOf: () => ({ profile, target }), otherModels: () => explicit ? [{ id: explicit }] : [], current: () => true,
        getProviderSeq: () => 1, resolveCredential: async () => ({ value: token }),
      }, grants, () => {})
      return { lines, gwRoutes }
    }
    const consentCount = () => {
      const f = join(root, 'plan-consent.json')
      return fs.existsSync(f) ? Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).consent).length : 0
    }

    // 1. Confirm -> pure restart preserves consent
    const w1 = makeWin()
    await w1.lines.setOverageConsent('e1', true)
    await w1.lines.refresh()
    expect([w1.lines.billingOf(routeId), w1.gwRoutes.rows().some(r => r.eligible)]).toEqual(['subscription', true])
    w1.lines.dispose()
    const w2 = makeWin()
    const seat = await w2.lines.acquire('s-restart', new AbortController().signal, undefined, undefined, { until: Date.now() + 5000, model: explicit })
    expect([seat.endpointId, seat.admit()]).toEqual(['e1', true])
    seat.finish({ state: 'ok' })

    // 2. Disable -> consent taken & written to disk; re-enable requires fresh confirmation on Desktop & Gateway
    const at = w2.lines.endpointPlan()
    w2.lines.save({ ...at, endpoints: at.endpoints.map(e => ({ ...e, enabled: false })) })
    expect(consentCount()).toBe(0)
    const at2 = w2.lines.endpointPlan()
    w2.lines.save({ ...at2, endpoints: at2.endpoints.map(e => ({ ...e, enabled: true })) })
    expect([w2.lines.billingOf(routeId), w2.gwRoutes.rows().some(r => r.eligible)]).toEqual(['unknown', false])
    await expect(w2.lines.acquire('s-reenable', new AbortController().signal, undefined, undefined, { until: Date.now(), model: explicit }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // 3. Cross-window: Window A confirms, Window B disables & re-enables -> Window A cannot send
    await w2.lines.setOverageConsent('e1', true)
    await w2.lines.refresh()
    const w3 = makeWin()
    const b1 = w3.lines.endpointPlan()
    w3.lines.save({ ...b1, endpoints: b1.endpoints.map(e => ({ ...e, enabled: false })) })
    const b2 = w3.lines.endpointPlan()
    w3.lines.save({ ...b2, endpoints: b2.endpoints.map(e => ({ ...e, enabled: true })) })
    w2.lines.reload()
    expect([w2.lines.billingOf(routeId), w2.gwRoutes.rows().some(r => r.eligible)]).toEqual(['unknown', false])
    await expect(w2.lines.acquire('s-cross', new AbortController().signal, undefined, undefined, { until: Date.now(), model: explicit }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  })
})

describe('P0-3 · MiMo SGP/AMS desktop & warm strictly enforce tp- key on unread, failed-read, and rotated-key paths', () => {
  it.each(['mimo-sgp', 'mimo-ams'] as const)('%s blocks ttp- team and sk- PAYG keys via verifyPlanKey & failRead', async routeId => {
    const root = mkDir('sf-p03-'), p = getCatalogProfile(routeId)!
    let keyVal = 'ttp-team-1'
    const ref = p.defaultProvider, ep = { id: 'm1', group: 'gm1', route: routeId, label: p.shortName, limit: 2, enabled: true, providerRef: ref }
    const rows = { [ref]: { api: p.api, baseURL: p.exactBases[0]!, apiKeyEnv: 'MIMO_K', models: [{ id: 'mimo-v2.6-flash' }] } }
    const registry = createChannelRegistry(() => rows as never, () => [ep] as never)
    const store = {
      unreadable: false, incomplete: false,
      read: () => ({ revision: 1, groups: [{ id: 'gm1', route: routeId, label: p.shortName, limit: 2 }], endpoints: [ep] }),
      save: (n: unknown) => n,
    }
    const end = new AbortController()
    const hp = createHostProviders({
      ctx: { on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {}, credentials: { resolve: async () => ({ value: keyVal }) } } as never,
      root, store: store as never, registry, providers: () => rows as never, stored: () => undefined,
      effectiveProfiles: () => new Map(Object.entries(rows)) as never,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: end.signal, noteDiff: () => {}, setBindings: () => {},
    })
    disposers.push(() => { end.abort(); hp.dispose() })
    const lines = new Lines({
      store: store as never, registry, check: hp.check, keyStamp: hp.keyStamp,
      credentialCheck: hp.credentialCheck,
      target: (endpoint, model, strict) => {
        const { target: { ref, ...target } } = hp.profileOf(endpoint, model, strict)
        return { ...target, provider: ref }
      },
    })
    disposers.push(() => lines.dispose())

    expect((lines as { needsKeyCheck?(r: string): boolean }).needsKeyCheck?.(routeId)).toBe(true)
    // Path 1: unread with ttp- -> verifyPlanKey returns false and pauses auth
    expect(await lines.verifyPlanKey('m1')).toBe(false)
    await expect(lines.acquire('s1', new AbortController().signal, undefined, undefined, { model: 'mimo-v2.6-flash', until: Date.now() }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // Path 2: failed quota read with sk- -> pauses auth and verifyPlanKey returns false
    keyVal = 'sk-payg-1'
    lines.invalidateProviders()
    await lines.refresh()
    expect(await lines.verifyPlanKey('m1')).toBe(false)

    // A personal prefix alone cannot replace a successful reading.
    keyVal = 'tp-' + 'ok1'
    lines.invalidateProviders()
    expect(await lines.verifyPlanKey('m1')).toBe(false)
    keyVal = 'ttp-team-2'
    expect(await lines.verifyPlanKey('m1')).toBe(false)
  })
})

describe('P0-4 · Plugin disable never restores default model when effective standalone config points to PAYG', () => {
  it.each(['mimo-sgp', 'mimo-ams'] as const)('%s standalone PAYG override blocks auto-restore and leaves choice to user', async routeId => {
    const root = mkDir('sf-p04-'), p = getCatalogProfile(routeId)!
    const ref = p.defaultProvider, dictRows = { [ref]: { api: p.api, baseURL: p.exactBases[0]!, apiKeyEnv: 'MK', models: [{ id: 'mimo-v2.6-flash' }] } }
    let eff = { ...dictRows[ref]! }, keyVal = 'tp-' + 'ok1', failRoot = false, onResolve = () => {}
    const registry = createChannelRegistry(() => dictRows as never)
    const end = new AbortController()
    let settled: () => void = () => {}
    const rootHost = {
      settings: { describe: () => {
        if (failRoot) throw Error('settings unavailable')
        return [{ ns: 'llm-pi-ai', value: { providers: dictRows } }, { ns: 'standalone', value: eff }]
      } },
      llm: {
        listConfigurableProviders: () => [{ provider: ref, settingsNs: 'standalone', settingsPath: [] }],
        listProviders: () => [{ id: ref }], listModels: async () => dictRows[ref]!.models,
      },
      credentials: { resolve: async () => { onResolve(); return { value: keyVal } } },
    }
    const hp = createHostProviders({
      ctx: { [Symbol.for('cordis.root')]: rootHost, on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() } } as never,
      root, store: { read: () => ({ revision: 0, groups: [], endpoints: [] }) } as never, registry,
      providers: () => dictRows as never, stored: () => undefined,
      effectiveProfiles: () => new Map(Object.entries(dictRows)),
      account: {} as never, officialLocks: createOfficialLocks(), endSignal: end.signal, noteDiff: () => {}, setBindings: () => {},
    })
    hp.attachLines({ hasVerifiedMeter: () => true } as never)
    disposers.push(() => { end.abort(); hp.dispose() })

    let cur = { provider: ref, model: 'mimo-v2.6-flash' }
    const saves: unknown[] = []
    const host = {
      get: (n: string) => n === 'agentDefaultModel'
        ? { currentSelection: () => cur, saveSelection: async (next: typeof cur) => { cur = next; saves.push(next) } }
        : n === 'profileContext' ? { dir: '/p' } : undefined,
      on: (_name: string, listener: (event: object) => void) => { settled = () => listener({ phase: 'settled' }); return () => {} },
      llm: rootHost.llm,
    }
    const dm = createDefaultModel({
      file: join(root, 'default-model.json'), host: host as never, live: 'smart-flash-live', signal: end.signal,
      subscription: hp.canRestoreDefault, verifyRestore: hp.verifyRestoreDefault,
    })
    dm.fields()
    cur = { provider: 'smart-flash-live', model: 'flash-1214' }
    expect(dm.fields().whenOff?.kind).toBe('back')
    const update = dm.leave()!
    eff = { ...eff, baseURL: 'https://api.xiaomimimo.com/v1' }
    expect.soft(await update()).toBe(false)
    eff = { ...dictRows[ref]! }
    keyVal = 'ttp-team-1'
    expect(await dm.leave()!()).toBe(false)
    keyVal = 'tp-' + 'ok1'
    onResolve = () => { eff.apiKeyEnv = 'OTHER_REF' }
    expect.soft(await dm.leave()!()).toBe(false)
    eff = { ...dictRows[ref]! }
    onResolve = () => { eff.baseURL = 'https://api.xiaomimimo.com/v1' }
    expect.soft(await dm.leave()!()).toBe(false)
    eff = { ...dictRows[ref]! }
    onResolve = () => {}
    dm.left()
    end.abort()
    failRoot = true
    settled()
    await new Promise(resolve => setImmediate(resolve))
    expect(saves).toEqual([])
    failRoot = false
    expect(await dm.leave()!()).toBe(true)
    expect(saves).toEqual([{ provider: ref, model: 'mimo-v2.6-flash' }])
  })
})

describe('P0-5 · Command Code uses strict billing parser and requires fresh verified reading', () => {
  it('rejects purchasedCredits>0, freeCredits-only, and HTTP 403/404/non-JSON failures, and blocks desktop before fresh valid read', async () => {
    const activeSub = [{ status: 'active', currentPeriodStart: new Date(T0 - HOUR).toISOString(), currentPeriodEnd: FUTURE_ISO }]
    const read = getQuotaReader('command-code')
    assert.ok(read, 'Command Code quota reader is registered')
    const readCc = async (creditsRes: Response, subsRes: Response = Response.json(activeSub)) => {
      vi.stubGlobal('fetch', async (url: string) => url.endsWith('/credits') ? creditsRes : url.endsWith('/subscriptions') ? subsRes : Response.json({}))
      return read({
        binding: { route: 'command-code', ref: 'command-code', model: 'deepseek/deepseek-v4.1-flash', baseURL: 'https://api.commandcode.ai/provider/v1' },
        token: 'cc-test', signal: new AbortController().signal,
      })
    }
    const ok = { monthlyCredits: 10, purchasedCredits: 0 }
    for (const value of [50, -1, 'invalid', null, true, '']) {
      for (const body of [
        { credits: { ...ok, purchasedCredits: value } }, { credits: { ...ok, payAsYouGoCredits: value } },
        { credits: ok, payAsYouGoCredits: value }, { credits: ok, purchasedCredits: value },
      ]) expect.soft((await readCc(Response.json(body))).eligible).toBe(false)
    }
    for (const bad of [new Response('{}', { status: 403 }), new Response('{}', { status: 404 }), new Response('non-json'), Response.json({})]) {
      expect.soft((await readCc(Response.json({ credits: ok }), bad)).eligible).toBe(false)
    }
    expect((await readCc(Response.json({ credits: ok, payAsYouGoCredits: '0.00' }))).eligible).toBe(true)
    const smallPaid = await readCc(Response.json({ credits: { monthlyCredits: 0.01, purchasedCredits: 50 }, windowLimits: { fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 } } }))
    expect([smallPaid.eligible, smallPaid.reason, smallPaid.includedUsd]).toEqual([false, 'SUBSCRIPTION_UNPROVEN', 0.01])

    const freePaid = await readCc(Response.json({ credits: { monthlyCredits: 0, freeCredits: 0.0001, purchasedCredits: 50 } }))
    expect([freePaid.eligible, freePaid.reason]).toEqual([false, 'INSUFFICIENT_CREDITS'])

    for (const bad of [new Response('{}', { status: 403 }), new Response('{}', { status: 404 }), new Response('not-json', { status: 200 })]) {
      const r = await readCc(bad)
      expect([r.eligible, r.quotaUnknown]).toEqual([false, undefined])
    }

    // Desktop Lines: before first read & on unproven purchased>0, refuses without sending
    const row = { api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'CC_K', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] }
    const ep = { id: 'cc1', group: 'gcc1', route: 'cc', label: 'CC', limit: 2, enabled: true, providerRef: 'cc' }
    const reg = createChannelRegistry(() => ({ cc: row }), () => [{ ...ep, baseURL: row.baseURL }])
    let meterReply: Record<string, unknown> = smallPaid
    const lines = new Lines({
      store: { unreadable: false, read: () => ({ revision: 1, groups: [{ id: 'gcc1', route: 'cc', label: 'CC', limit: 2 }], endpoints: [ep] }), save: (n: unknown) => n } as never,
      registry: reg,
      target: () => ({ route: 'cc', baseURL: row.baseURL, model: 'deepseek/deepseek-v4.1-flash', provider: 'cc' }),
      check: async () => ({ route: 'cc', baseURL: row.baseURL, model: 'deepseek/deepseek-v4.1-flash', provider: 'cc', account: 'acc-1', checkedAt: Date.now(), ...meterReply }) as never,
    })
    disposers.push(() => lines.dispose())
    await lines.refresh()
    await expect(lines.acquire('s-cc1', new AbortController().signal, undefined, undefined, { until: Date.now() }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // Once valid reading arrives (purchased=0, monthly=10), seat is granted
    meterReply = { eligible: true, includedUsd: 10 }
    await lines.refresh()
    const seat = await lines.acquire('s-cc2', new AbortController().signal, undefined, undefined, { until: Date.now() + 1000 })
    expect(seat.model).toBe('deepseek/deepseek-v4.1-flash')
    seat.finish({ state: 'ok' })
  })
})
