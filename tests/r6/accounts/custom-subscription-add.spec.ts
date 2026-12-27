/** 0.6.6 · 自定义订阅商（Command Code / Synthetic）识别、planAccount → bindAccount → runAccountCommand 全链路与第三方按量商严格隔离。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import {
  isAccountCommand, listSources, planAccount, runAccountCommand, settingsOps, subscriptionOf, suggestName,
  type AccountCommand, type AccountPlan, type DirectoryRow,
} from '../../../subscription/accounts.ts'
import {
  DEFAULT_REGISTRY, createChannelRegistry, type StoredProviderProfile,
} from '../../../subscription/channels.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { createRemoteHandler, type RemoteHandlerDeps } from '../../../subscription/host-commands.ts'
import { createSubscriptionReader, subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const SYN_BASE = 'https://api.synthetic.new/openai/v1'
const DEEPINFRA_BASE = 'https://api.deepinfra.com/v1/openai'
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1'

const CC_MODEL = 'deepseek/deepseek-v4.1-flash'
const SYN_MODEL = 'hf:deepseek-ai/DeepSeek-V4.1-Flash'
const FLASH_1214 = 'deepseek-v4.1-flash-1214'

const row = (provider: string, displayName: string): DirectoryRow => ({
  provider, displayName, settingsNs: 'llm-pi-ai', declared: true,
})

const ccProfile = (displayName = 'Command Code', baseURL = CC_BASE): StoredProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL,
  apiKeyEnv: 'COMMAND_CODE_API_KEY',
  models: [{ id: CC_MODEL }],
})

const synProfile = (displayName = 'Synthetic', baseURL = SYN_BASE): StoredProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL,
  apiKeyEnv: 'SYNTHETIC_API_KEY',
  models: [{ id: SYN_MODEL }],
})

const deepinfraProfile = (): StoredProviderProfile => ({
  displayName: 'DeepInfra',
  api: 'openai-completions',
  baseURL: DEEPINFRA_BASE,
  apiKeyEnv: 'DEEPINFRA_API_KEY',
  models: [{ id: FLASH_1214 }],
})

const openrouterProfile = (): StoredProviderProfile => ({
  displayName: 'OpenRouter',
  api: 'openai-completions',
  baseURL: OPENROUTER_BASE,
  apiKeyEnv: 'OPENROUTER_API_KEY',
  models: [{ id: `deepseek/${FLASH_1214}` }],
})

const asProfile = (p: AccountPlan['profile']): Profile => ({
  ...p,
  models: p.models.map(m => ({ ...m, id: String(m.id) })),
})

type Host = Awaited<ReturnType<typeof hostFixture>>
const opened: Host[] = []
afterEach(async () => {
  for (const h of opened.splice(0).reverse()) await h.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function rpc(host: Host, id: string, command: unknown) {
  return host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId: id, command },
  }) as Promise<Record<string, unknown>>
}

type VerifyMode = 'ok' | 'offline' | '503' | 'exhausted'

function stubCustomQuotaFetch(vendor: 'command-code' | 'synthetic', modeRef: { current: VerifyMode }, upstream?: typeof fetch) {
  const origin = new URL(vendor === 'command-code' ? CC_BASE : SYN_BASE).origin
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (upstream && new URL(req.url).origin !== origin) return upstream(req)
    const mode = modeRef.current
    if (req.url.endsWith('/subscriptions') || req.url.endsWith('/summary')) {
      if (mode === 'offline') throw new TypeError('fetch failed')
      return Response.json({}, { status: 404 })
    }
    if (mode === 'offline') throw new TypeError('fetch failed')
    if (mode === '503') return new Response('service unavailable', { status: 503 })
    if (mode === 'exhausted') {
      return vendor === 'command-code'
        ? Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 0 } })
        : Response.json({ subscription: { limit: 135, requests: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
    }
    return vendor === 'command-code'
      ? Response.json({ credits: { monthlyCredits: 25 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: 0 } } })
      : Response.json({ subscription: { limit: 135, requests: 12, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
  })
}

describe('subscriptionOf / listSources / planAccount · 自定义订阅商识别与按量隔离', () => {
  it('正确识别 Command Code 与 Synthetic（含标准 ID、自定义 ID、规范化路由与同址多账号归组）', () => {
    expect(subscriptionOf('command-code', ccProfile())).toBe('command-code')
    expect(subscriptionOf('synthetic', synProfile())).toBe('synthetic')
    expect(subscriptionOf('command-code', { baseURL: CC_BASE + '/' })).toBe('command-code')
    expect(subscriptionOf('synthetic', { baseURL: 'https://synthetic.new/openai/v1' })).toBe('synthetic')
    expect(subscriptionOf('cc-work', ccProfile('Command Code Work'))).toBe('cc-work')
    expect(subscriptionOf('syn-team', synProfile('Synthetic Team'))).toBe('syn-team')
    expect(subscriptionOf('CommandCode', ccProfile())).toBe('commandcode')
    expect(subscriptionOf('1234', ccProfile())).toBe('p-1234')

    const profiles = {
      'command-code': ccProfile(),
      'cc-work': ccProfile('CC Work'),
      'cc-work-2': { ...ccProfile('CC Work 2'), apiKeyEnv: 'CC_WORK_2_API_KEY' },
      synthetic: synProfile(),
      deepinfra: deepinfraProfile(),
      openrouter: openrouterProfile(),
    }
    const rows = [
      row('command-code', 'Command Code'),
      row('cc-work', 'CC Work'),
      row('cc-work-2', 'CC Work 2'),
      row('synthetic', 'Synthetic'),
      row('deepinfra', 'DeepInfra'),
      row('openrouter', 'OpenRouter'),
    ]
    const { sources } = listSources(rows, profiles)
    const byRoute = new Map(sources.map(s => [s.route, s]))

    expect(byRoute.get('command-code')?.subscription).toBe('cc-work')
    expect(byRoute.get('cc-work')?.subscription).toBe('cc-work')
    expect(byRoute.get('cc-work-2')?.subscription).toBe('cc-work')
    expect(byRoute.get('synthetic')?.subscription).toBe('synthetic')
    expect(byRoute.get('deepinfra')?.subscription).toBeUndefined()
    expect(byRoute.get('openrouter')?.subscription).toBeUndefined()

    const synSource = byRoute.get('synthetic')!
    const synPlan = planAccount(synSource, suggestName(synSource, Object.keys(profiles), ['Synthetic']), undefined)
    expect(synPlan.subscription).toBe('synthetic')
    expect(synPlan.route).toBe('synthetic-2')
    expect(synPlan.profile).toMatchObject({
      displayName: 'Synthetic 2',
      api: 'openai-completions',
      baseURL: SYN_BASE,
      apiKeyEnv: 'SYNTHETIC_2_API_KEY',
      models: [{ id: SYN_MODEL }],
    })
  })

  it('严格拒绝第三方按量商（DeepInfra / OpenRouter），即使伪装成 command-code / synthetic 名称也绝不识别', () => {
    const cases: [string, StoredProviderProfile][] = [
      ['deepinfra', deepinfraProfile()],
      ['openrouter', openrouterProfile()],
      ['command-code', { ...deepinfraProfile(), displayName: 'Command Code' }],
      ['synthetic', { ...openrouterProfile(), displayName: 'Synthetic' }],
      ['command-code', {}],
      ['synthetic', {}],
    ]
    for (const [id, profile] of cases) {
      expect(subscriptionOf(id, profile), id).toBeUndefined()
    }

    const { sources } = listSources(
      [row('deepinfra', 'DeepInfra'), row('openrouter', 'OpenRouter')],
      { deepinfra: deepinfraProfile(), openrouter: openrouterProfile() },
    )
    for (const id of ['deepinfra', 'openrouter']) {
      const source = sources.find(s => s.route === id)!
      expect(source.subscription).toBeUndefined()
      const plan = planAccount(source, { name: `${source.displayName} 2`, route: `${id}-2` }, undefined)
      expect(plan.subscription).toBeUndefined()
    }
  })

  it('严格拒绝非 HTTPS、域名伪造、保留内置 ID、不支持协议、非 Flash 模型与危险请求头', () => {
    const rejected: [string, StoredProviderProfile][] = [
      ['command-code', ccProfile('CC', 'http://api.commandcode.ai/provider/v1')],
      ['command-code', ccProfile('CC', 'https://evil-commandcode.ai/provider/v1')],
      ['command-code', ccProfile('CC', 'https://api.commandcode.ai.evil.com/provider/v1')],
      ['synthetic', synProfile('Syn', 'https://synthetic.new.evil.org/openai/v1')],
      ['command-code', ccProfile('CC', 'https://user:pass@api.commandcode.ai/provider/v1')],
      ['command-code', ccProfile('CC', 'https://api.commandcode.ai/provider/v1?x=1')],
      ['command-code', ccProfile('CC', 'https://api.commandcode.ai/provider/../v1')],
      ['command-code', ccProfile('CC', ' https://api.commandcode.ai/provider/v1 ')],
      ['deepseek', ccProfile('DeepSeek')],
      ['deepseek-official', ccProfile('DeepSeek Official')],
      ['deepseek-account', ccProfile('DeepSeek Account')],
      ['smart-flash-live', ccProfile('Live')],
      ['command-code', { ...ccProfile(), api: 'anthropic-messages' }],
      ['synthetic', { ...synProfile(), api: 'openai-responses' }],
      ['command-code', { ...ccProfile(), models: [{ id: 'gpt-5' }] }],
      ['command-code', { ...ccProfile(), models: [{ id: `${CC_MODEL}-fast` }] }],
      ['command-code', { ...ccProfile(), models: [] }],
      ['command-code', { ...ccProfile(), apiKeyEnv: 'not a key' }],
      ['command-code', { ...ccProfile(), headers: { Authorization: 'Bearer nope' } }],
    ]
    for (const [id, profile] of rejected) {
      expect(subscriptionOf(id, profile), `${id} / ${JSON.stringify(profile)}`).toBeUndefined()
    }
  })
})

describe('planAccount → bindAccount → runAccountCommand · Command Code / Synthetic 全状态闭环', () => {
  const vendors = [
    { kind: 'command-code' as const, providerId: 'command-code', displayName: 'Command Code', profile: ccProfile() },
    { kind: 'command-code' as const, providerId: 'cc-work', displayName: 'Command Code Work', profile: ccProfile('Command Code Work') },
    { kind: 'synthetic' as const, providerId: 'synthetic', displayName: 'Synthetic', profile: synProfile() },
    { kind: 'synthetic' as const, providerId: 'syn-team', displayName: 'Synthetic Team', profile: synProfile('Synthetic Team') },
  ]

  it.each(vendors)('$providerId 经 planAccount → bindAccount → runAccountCommand 覆盖正常 / 断网 / 503 / 额度用完与共享额度组', async ({ kind, providerId, displayName, profile }) => {
    const providers: Record<string, StoredProviderProfile> = { [providerId]: profile }
    const { sources } = listSources([row(providerId, displayName)], providers)
    const source = sources.find(s => s.route === providerId)!
    expect(source.subscription).toBe(providerId)

    const suggested = suggestName(source, [providerId], [displayName])
    const plan = planAccount(source, suggested, undefined)
    expect(plan.subscription).toBe(providerId)

    const secondProfile = asProfile(plan.profile)
    providers[plan.route] = secondProfile

    const cmd: AccountCommand = {
      kind: 'bindAccount',
      route: plan.subscription!,
      ref: plan.route,
      label: plan.displayName,
      source: source.route,
      share: false,
    }
    expect(isAccountCommand(cmd)).toBe(true)

    const basePlan: EndpointPlan = {
      ...defaultEndpoints(),
      groups: [...defaultEndpoints().groups, { id: `${providerId}-g1`, route: providerId, label: displayName, limit: 2 }],
      endpoints: [...defaultEndpoints().endpoints, {
        id: `${providerId}-1`, route: providerId, group: `${providerId}-g1`, label: displayName, limit: 2, enabled: true, providerRef: providerId,
      }],
    }
    const registry = createChannelRegistry(() => providers, () => basePlan.endpoints)
    const ctx = { credentials: { resolve: async () => ({ value: 'sk-test-custom-001' }) }, on: vi.fn() }
    const reader = createSubscriptionReader(ctx, registry)

    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch(kind, modeRef)

    const runCase = async (mode: VerifyMode, share = false) => {
      modeRef.current = mode
      let saved: EndpointPlan | undefined
      const out = await runAccountCommand({ ...cmd, share }, {
        read: () => structuredClone(basePlan),
        check: ep => {
          const ch = registry.get(ep.route)
          expect(ch?.billing).toBe('subscription')
          subscriptionProfile(ep.route, ep.providerRef!, secondProfile, registry)
        },
        save: next => { saved = next },
        verify: ep => {
          const binding = subscriptionProfile(ep.route, ep.providerRef!, secondProfile, registry)
          return reader.read(binding, secondProfile, new AbortController().signal)
        },
      })
      return { out, saved: saved! }
    }

    const ok = await runCase('ok', false)
    expect(ok.out).toEqual({ endpointId: `${providerId}-2`, verified: true })
    expect(ok.saved.endpoints.at(-1)).toMatchObject({ route: providerId, providerRef: plan.route, enabled: true, limit: 2 })
    expect(ok.saved.endpoints.at(-1)!.group).not.toBe(`${providerId}-g1`)

    const shared = await runCase('ok', true)
    expect(shared.saved.endpoints.at(-1)!.group).toBe(`${providerId}-g1`)

    const offline = await runCase('offline')
    expect(offline.out).toEqual({ endpointId: `${providerId}-2`, verified: false, reason: 'QUOTA_UNAVAILABLE' })

    const s503 = await runCase('503')
    expect(s503.out).toEqual({ endpointId: `${providerId}-2`, verified: false, reason: 'SERVICE_HTTP_503' })

    const exhausted = await runCase('exhausted')
    expect(exhausted.out).toEqual({ endpointId: `${providerId}-2`, verified: true, reason: 'QUOTA_LOW' })
  })
})

describe('真实 DSH Host RPC · planAccount → settingsOps → bindAccount 端到端闭环', () => {
  it.each([
    { kind: 'command-code' as const, providerId: 'command-code', displayName: 'Command Code', profile: ccProfile(), mode: 'ok' as const },
    { kind: 'command-code' as const, providerId: 'cc-work', displayName: 'Command Code Work', profile: ccProfile('Command Code Work'), mode: 'offline' as const },
    { kind: 'synthetic' as const, providerId: 'synthetic', displayName: 'Synthetic', profile: synProfile(), mode: '503' as const },
    { kind: 'synthetic' as const, providerId: 'syn-team', displayName: 'Synthetic Team', profile: synProfile('Synthetic Team'), mode: 'exhausted' as const },
  ])('$kind ($providerId) 在真实宿主上经 planAccount → settingsOps → bindAccount 完成接入（$mode）', async ({ kind, providerId, displayName, profile, mode }) => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { [providerId]: profile } as never,
      credentials: { [String(profile.apiKeyEnv)]: 'offline-custom-first' },
    })
    opened.push(host)

    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch(kind, modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('custom-add-s1')
    await rpc(host, 'custom-add-s1', { kind: 'changePlan', change: { addProvider: providerId } })

    const { sources } = listSources([row(providerId, displayName)], host.providers())
    const source = sources.find(s => s.route === providerId)!
    expect(source.subscription).toBe(providerId)

    const suggested = suggestName(source, Object.keys(host.providers()), [displayName])
    const plan = planAccount(source, suggested, undefined)
    expect(plan.subscription).toBe(providerId)

    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-custom-second')

    modeRef.current = mode
    const bound = await rpc(host, 'custom-add-s1', {
      kind: 'bindAccount',
      route: plan.subscription!,
      ref: plan.route,
      label: plan.displayName,
      source: source.route,
      share: false,
    })
    const view = await rpc(host, 'custom-add-s1', { kind: 'read' }) as unknown as LiveView
    const ep = view.endpoints.find(e => e.providerRef === plan.route)

    if (mode === 'ok') {
      expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
      expect(ep).toMatchObject({ route: providerId, enabled: true, state: 'ready', status: { kind: 'ok' } })
    } else if (mode === 'offline') {
      expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'QUOTA_UNAVAILABLE' })
      expect(ep).toMatchObject({ route: providerId, enabled: true, state: 'ready', status: { kind: 'unread' } })
    } else if (mode === '503') {
      expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'SERVICE_HTTP_503' })
      expect(ep).toMatchObject({ route: providerId, enabled: true, state: 'ready', status: { kind: 'unread' } })
    } else {
      expect(bound).toEqual({ endpointId: expect.any(String), verified: true, reason: 'QUOTA_LOW' })
      expect(ep).toMatchObject({ route: providerId, enabled: true, status: { kind: 'quota' } })
    }
  })

  it('同址先绑长名 cc-work 后增短名 cc 时，客户端无 bindings 算出的 route 也能在 Host 正确绑定到已固定线路 cc-work', async () => {
    const first = ccProfile('CC Work')
    const shortAlias = { ...ccProfile('CC Short'), apiKeyEnv: 'CC_SHORT_KEY' }
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { 'cc-work': first } as never,
      credentials: { COMMAND_CODE_API_KEY: 'offline-cc-1', CC_SHORT_KEY: 'offline-cc-short' },
    })
    opened.push(host)

    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch('command-code', modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('custom-pin-s1')
    await rpc(host, 'custom-pin-s1', { kind: 'changePlan', change: { addProvider: 'cc-work' } })

    // Add a shorter alias at the same URL later: Host keeps route 'cc-work' via pinned bindings,
    // while stateless client listSources groups both under shorter 'cc'.
    await host.ctx.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'cc'], value: shortAlias }], undefined)

    const { sources } = listSources([row('cc-work', 'CC Work'), row('cc', 'CC Short')], host.providers())
    const source = sources.find(s => s.route === 'cc-work')!
    expect(source.subscription).toBe('cc')

    const plan = planAccount(source, suggestName(source, Object.keys(host.providers()), ['CC Work', 'CC Short']), undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-cc-2')

    const bound = await rpc(host, 'custom-pin-s1', {
      kind: 'bindAccount',
      route: plan.subscription!,
      ref: plan.route,
      label: plan.displayName,
      source: source.route,
      share: false,
    })
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
    const view = await rpc(host, 'custom-pin-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === plan.route)).toMatchObject({ route: 'cc-work', enabled: true })
  })

  it('第三方按量商（DeepInfra / OpenRouter）在真实宿主中既不被 planAccount 识别，也无法通过伪造 bindAccount RPC 接入', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { deepinfra: deepinfraProfile(), openrouter: openrouterProfile() } as never,
      credentials: { DEEPINFRA_API_KEY: 'offline-di', OPENROUTER_API_KEY: 'offline-or' },
    })
    opened.push(host)
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('custom-payg-s1')

    for (const id of ['deepinfra', 'openrouter'] as const) {
      const { sources } = listSources([row(id, id)], host.providers())
      const source = sources.find(s => s.route === id)!
      expect(source.subscription).toBeUndefined()
      const plan = planAccount(source, { name: `${id} 2`, route: `${id}-2` }, undefined)
      expect(plan.subscription).toBeUndefined()

      await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
      await expect(rpc(host, 'custom-payg-s1', {
        kind: 'bindAccount', route: id, ref: plan.route, label: plan.displayName, source: id, share: false,
      })).rejects.toThrow(/不支持第三方按量/)
    }
    const view = await rpc(host, 'custom-payg-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.some(e => e.providerRef?.startsWith('deepinfra') || e.providerRef?.startsWith('openrouter'))).toBe(false)
  })

  it('未点「加入选路」的 Command Code 自定义商仍不可被 bindAccount 绕过自动加入（保留 opt-in 防线）', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { 'command-code': ccProfile() } as never,
      credentials: { COMMAND_CODE_API_KEY: 'offline-cc-optin' },
    })
    opened.push(host)
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('custom-optin-s1')

    const { sources } = listSources([row('command-code', 'Command Code')], host.providers())
    const source = sources.find(s => s.route === 'command-code')!
    const plan = planAccount(source, { name: 'Command Code 2', route: 'command-code-2' }, undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-cc-optin-2')

    await expect(rpc(host, 'custom-optin-s1', {
      kind: 'bindAccount', route: plan.subscription!, ref: plan.route, label: plan.displayName, source: source.route, share: false,
    })).rejects.toThrow(/加入选路/)
  })
})

describe('0.6.6 审阅回归 · P1-1 syncDiscovery 同步 / P1-2 subscriptionOf 严格边界 / P2-1 路由碰撞与原型键保护', () => {
  it('P1-2：传入 registry 且 matchProvider 显式拒收（残缺配置 / 撞名按量商 / driftedCustom / DEFAULT_REGISTRY）时直接返回 undefined，绝不落入宽松兜底', () => {
    const incomplete: StoredProviderProfile = { displayName: 'Broken CC', baseURL: CC_BASE }
    const incompleteReg = createChannelRegistry(() => ({ 'cc-broken': incomplete }))
    expect(incompleteReg.matchProvider('cc-broken', incomplete)).toBeUndefined()
    expect(subscriptionOf('cc-broken', incomplete, incompleteReg)).toBeUndefined()

    // 残缺配置 CC 不得在 listSources 中落回兜底并撞上 DeepInfra 的按量路由 'cc'
    const mixedProfiles = { cc: deepinfraProfile(), CC: incomplete }
    const { sources } = listSources([row('cc', 'DeepInfra'), row('CC', 'Broken CC')], mixedProfiles)
    expect(sources.find(s => s.route === 'cc')?.subscription).toBeUndefined()
    expect(sources.find(s => s.route === 'CC')?.subscription).toBeUndefined()

    // 漂移锁定（driftedCustom）被 bound registry 拒收后，subscriptionOf 必须返回 undefined
    let activeUrl = CC_BASE
    const boundReg = createChannelRegistry(
      () => ({ 'cc-work': activeUrl === CC_BASE ? ccProfile('CC Work') : synProfile('CC Work Drifted') }),
      () => [{ route: 'cc-work', providerRef: 'cc-work', baseURL: CC_BASE }],
    )
    expect(subscriptionOf('cc-work', ccProfile('CC Work'), boundReg)).toBe('cc-work')
    activeUrl = SYN_BASE
    const drifted = synProfile('CC Work Drifted')
    expect(boundReg.driftedCustom?.().has('cc-work')).toBe(true)
    expect(boundReg.matchProvider('cc-work', drifted)).toBeUndefined()
    expect(subscriptionOf('cc-work', drifted, boundReg)).toBeUndefined()

    // 传入不含自定义渠道的 DEFAULT_REGISTRY 时，matchProvider 拒收也不得落入兜底
    expect(subscriptionOf('command-code', ccProfile(), DEFAULT_REGISTRY)).toBeUndefined()
  })

  it('P1-1：bindAccount 进入 resolveCustomBindRoute 前与 save 成功后均同步调用 syncDiscovery(true)，新账号立即进入 boundCustom 与 pinned', async () => {
    const providers: Record<string, Profile> = {
      'cc-work': asProfile({ ...ccProfile('CC Work'), displayName: 'CC Work', api: 'openai-completions', baseURL: CC_BASE, apiKeyEnv: 'CC_1_KEY', models: [{ id: CC_MODEL }] }),
      'cc-work-2': asProfile({ ...ccProfile('CC Work 2'), displayName: 'CC Work 2', api: 'openai-completions', baseURL: CC_BASE, apiKeyEnv: 'CC_2_KEY', models: [{ id: CC_MODEL }] }),
    }
    let plan: EndpointPlan = {
      ...defaultEndpoints(),
      groups: [...defaultEndpoints().groups, { id: 'cc-work-g1', route: 'cc-work', label: 'CC Work', limit: 2 }],
      endpoints: [...defaultEndpoints().endpoints, {
        id: 'cc-work-1', route: 'cc-work', group: 'cc-work-g1', label: 'CC Work', limit: 2, enabled: true, providerRef: 'cc-work',
      }],
    }
    let bindings = plan.endpoints
    const registry = createChannelRegistry(() => providers, () => bindings)
    // 预热初始绑定（此时仅含 cc-work）
    expect(registry.boundCustom?.().has('cc-work')).toBe(true)
    expect(registry.boundCustom?.().has('cc-work-2')).toBe(false)

    const events: string[] = []
    const deps = {
      registry,
      providers: () => providers,
      record: () => {},
      canPick: (route: string) => plan.endpoints.some(e => e.route === route && e.enabled),
      lines: {
        endpointPlan: () => plan,
        save: (next: EndpointPlan) => { plan = next; events.push('save') },
        verify: async () => ({ eligible: true }),
      },
      invalidateDiscovery: () => { events.push('invalidateDiscovery') },
      syncDiscovery: (force?: boolean) => {
        events.push(`syncDiscovery(${Boolean(force)})`)
        bindings = plan.endpoints
        // 模拟 host-providers.syncDiscovery 中的 discoverChannels 刷新 registry 内部状态与 pinned
        for (const [id, p] of Object.entries(providers)) registry.matchProvider(id, p)
        return []
      },
      officialLocks: { get: () => undefined },
    } as unknown as RemoteHandlerDeps
    const handle = createRemoteHandler(deps, {} as never)

    const out = await handle('', {
      kind: 'bindAccount', route: 'cc-work', ref: 'cc-work-2', label: 'CC Work 2', source: 'cc-work', share: false,
    })
    expect(out).toEqual({ endpointId: 'cc-work-2', verified: true })
    expect(events).toEqual(['syncDiscovery(true)', 'save', 'invalidateDiscovery', 'syncDiscovery(true)'])

    // 无任何后续面板 read：新绑定账号已立即进入 boundCustom（供 hide-keys 脱敏）
    expect(registry.boundCustom?.().has('cc-work-2')).toBe(true)

    // 立刻删掉原 cc-work 并将 cc-work-2 篡改到另一订阅地址：因 save 已触发 syncDiscovery(true) 完成钉扎，漂移立即被检出
    delete providers['cc-work']
    providers['cc-work-2'] = { ...providers['cc-work-2']!, baseURL: SYN_BASE, models: [{ id: SYN_MODEL }] }
    expect(registry.driftedCustom?.().has('cc-work-2')).toBe(true)
    expect(registry.matchProvider('cc-work-2', providers['cc-work-2']!)).toBeUndefined()
  })

  it('P1-1：真实宿主中 bindAccount 后不打开面板直接删旧号并增短别名 cc，再从 cc 加账号仍成功绑定到原固定线路 cc-work', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { 'cc-work': { ...ccProfile('CC Work'), apiKeyEnv: 'CC_WORK_KEY' } } as never,
      credentials: { CC_WORK_KEY: 'offline-cc-1' },
    })
    opened.push(host)
    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch('command-code', modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p1-1-stale-s1')
    await rpc(host, 'p1-1-stale-s1', { kind: 'changePlan', change: { addProvider: 'cc-work' } })

    // 经 bindAccount 绑定第 2 个号 cc-work-2（随后不触发任何 read RPC）
    const { sources: s1 } = listSources([row('cc-work', 'CC Work')], host.providers())
    const p2 = planAccount(s1[0]!, { name: 'CC Work 2', route: 'cc-work-2' }, undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(p2), undefined)
    host.changeCredential(p2.ref, 'offline-cc-2')
    expect(await rpc(host, 'p1-1-stale-s1', {
      kind: 'bindAccount', route: p2.subscription!, ref: p2.route, label: p2.displayName, source: 'cc-work', share: false,
    })).toEqual({ endpointId: expect.any(String), verified: true })

    // 在设置页删除 cc-work 并同址新增短别名 cc（无面板监听）
    await host.ctx.settings.mutate('llm-pi-ai', [
      { op: 'unset', path: ['providers', 'cc-work'] },
      { op: 'set', path: ['providers', 'cc'], value: { ...ccProfile('CC'), apiKeyEnv: 'CC_SHORT_KEY' } },
    ], undefined)
    host.changeCredential('CC_SHORT_KEY', 'offline-cc-short')

    // 再从短别名 cc 新增 cc-2：因 bindAccount 后 bindings 已含 cc-work-2，Host 仍保持路由 cc-work 且正确绑定
    const { sources: s2 } = listSources([row('cc', 'CC'), row('cc-work-2', 'CC Work 2')], host.providers())
    const p3 = planAccount(s2.find(x => x.route === 'cc')!, { name: 'CC 2', route: 'cc-2' }, undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(p3), undefined)
    host.changeCredential(p3.ref, 'offline-cc-3')

    const b3 = await rpc(host, 'p1-1-stale-s1', {
      kind: 'bindAccount', route: p3.subscription!, ref: p3.route, label: p3.displayName, source: 'cc', share: false,
    })
    expect(b3).toEqual({ endpointId: expect.any(String), verified: true })
    const view = await rpc(host, 'p1-1-stale-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === 'cc-2')).toMatchObject({ route: 'cc-work', enabled: true })
    expect(view.endpoints.find(e => e.providerRef === 'cc-work-2')).toMatchObject({ route: 'cc-work', enabled: true })
  })

  it('P2-1：存在按量商 cc 与同址别名 CC 时，resolveCustomBindRoute 不因命中按量路由早退而误拒合法 Command Code 加账号', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: {
        cc: { ...deepinfraProfile(), apiKeyEnv: 'DI_KEY' },
        'cc-work': { ...ccProfile('CC Work'), apiKeyEnv: 'CC_WORK_KEY' },
      } as never,
      credentials: { DI_KEY: 'offline-di', CC_WORK_KEY: 'offline-cc-1', CC_UP_KEY: 'offline-cc-up' },
    })
    opened.push(host)
    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch('command-code', modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p2-1-payg-col-s1')
    await rpc(host, 'p2-1-payg-col-s1', { kind: 'changePlan', change: { addProvider: 'cc-work' } })
    await host.ctx.settings.mutate('llm-pi-ai', [
      { op: 'set', path: ['providers', 'CC'], value: { ...ccProfile('CC Upper'), apiKeyEnv: 'CC_UP_KEY' } },
    ], undefined)

    const { sources } = listSources(
      [row('cc', 'DeepInfra'), row('cc-work', 'CC Work'), row('CC', 'CC Upper')],
      host.providers(),
    )
    const src = sources.find(s => s.route === 'cc-work')!
    expect(src.subscription).toBe('cc')

    const plan = planAccount(src, suggestName(src, Object.keys(host.providers()), ['DeepInfra', 'CC Work', 'CC Upper']), undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-cc-2')

    const bound = await rpc(host, 'p2-1-payg-col-s1', {
      kind: 'bindAccount', route: plan.subscription!, ref: plan.route, label: plan.displayName, source: 'cc-work', share: false,
    })
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
    const view = await rpc(host, 'p2-1-payg-col-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === plan.route)).toMatchObject({ route: 'cc-work', enabled: true })
    expect(view.endpoints.some(e => e.providerRef === 'cc')).toBe(false)
  })

  it('P2-1：双自定义订阅商归一化碰撞（a_b 与 a.b）两端路由互换时，双向加账号均成功且严格隔离不串线', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { a_b: { ...ccProfile('CC Team'), apiKeyEnv: 'CC_KEY' } } as never,
      credentials: { CC_KEY: 'offline-cc', SYN_KEY: 'offline-syn' },
    })
    opened.push(host)
    const upstream = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const origin = new URL(req.url).origin
      if (origin === new URL(CC_BASE).origin) {
        if (req.url.endsWith('/credits')) return Response.json({ credits: { monthlyCredits: 18 } })
        return Response.json({}, { status: 404 })
      }
      if (origin === new URL(SYN_BASE).origin) {
        return Response.json({ subscription: { limit: 135, requests: 5, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
      }
      return upstream(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p2-1-swap-s1')
    await rpc(host, 'p2-1-swap-s1', { kind: 'changePlan', change: { addProvider: 'a_b' } })
    await host.ctx.settings.mutate('llm-pi-ai', [
      { op: 'set', path: ['providers', 'a.b'], value: { ...synProfile('Syn Team'), apiKeyEnv: 'SYN_KEY' } },
    ], undefined)
    await rpc(host, 'p2-1-swap-s1', { kind: 'changePlan', change: { addProvider: 'a.b' } })

    const { sources } = listSources([row('a_b', 'CC Team'), row('a.b', 'Syn Team')], host.providers())
    expect(sources.find(s => s.route === 'a_b')?.subscription).toBe('p-a-b')
    expect(sources.find(s => s.route === 'a.b')?.subscription).toBe('a-b')

    // 1. Command Code（Host 路由 a-b，无状态算出 p-a-b）加第 2 个号
    const ccPlan = planAccount(sources.find(s => s.route === 'a_b')!, { name: 'CC Team 2', route: 'a-b-cc-2' }, undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(ccPlan), undefined)
    host.changeCredential(ccPlan.ref, 'offline-cc-2')
    expect(await rpc(host, 'p2-1-swap-s1', {
      kind: 'bindAccount', route: ccPlan.subscription!, ref: ccPlan.route, label: ccPlan.displayName, source: 'a_b', share: false,
    })).toEqual({ endpointId: expect.any(String), verified: true })

    // 2. Synthetic（Host 路由 p-a-b，无状态算出 a-b）加第 2 个号
    const synPlan = planAccount(sources.find(s => s.route === 'a.b')!, { name: 'Syn Team 2', route: 'a-b-syn-2' }, undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(synPlan), undefined)
    host.changeCredential(synPlan.ref, 'offline-syn-2')
    expect(await rpc(host, 'p2-1-swap-s1', {
      kind: 'bindAccount', route: synPlan.subscription!, ref: synPlan.route, label: synPlan.displayName, source: 'a.b', share: false,
    })).toEqual({ endpointId: expect.any(String), verified: true })

    const view = await rpc(host, 'p2-1-swap-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === 'a-b-cc-2')).toMatchObject({ route: 'a-b', enabled: true })
    expect(view.endpoints.find(e => e.providerRef === 'a-b-syn-2')).toMatchObject({ route: 'p-a-b', enabled: true })
  })

  it('P2-1：新增 ref 短于 source（如 command-code-10 -> command-code-2）且存在归一化碰撞时，仍能匹配写入前的无状态路由', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { 'command_code_10': { ...ccProfile('CC 10'), apiKeyEnv: 'CC_10_KEY' } } as never,
      credentials: { CC_10_KEY: 'offline-cc-10', SYN_10_KEY: 'offline-syn-10' },
    })
    opened.push(host)
    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch('command-code', modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p2-1-shortref-s1')
    await rpc(host, 'p2-1-shortref-s1', { kind: 'changePlan', change: { addProvider: 'command_code_10' } })
    await host.ctx.settings.mutate('llm-pi-ai', [
      { op: 'set', path: ['providers', 'command-code-10'], value: { ...synProfile('Syn 10'), apiKeyEnv: 'SYN_10_KEY' } },
    ], undefined)
    await rpc(host, 'p2-1-shortref-s1', { kind: 'changePlan', change: { addProvider: 'command-code-10' } })

    // 无状态 listSources：'-' < '_'，故 command-code-10（Syn）得 command-code-10，command_code_10（CC）得 p-command-code-10
    const { sources } = listSources([row('command_code_10', 'CC 10'), row('command-code-10', 'Syn 10')], host.providers())
    const ccSrc = sources.find(s => s.route === 'command_code_10')!
    expect(ccSrc.subscription).toBe('p-command-code-10')

    // suggestName 对 command_code_10 产出更短的 command-code-2（14 字符 < 15 字符）
    const plan = planAccount(ccSrc, suggestName(ccSrc, Object.keys(host.providers()), ['CC 10', 'Syn 10']), undefined)
    expect(plan.route).toBe('command-code-2')
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-cc-shortref')

    const bound = await rpc(host, 'p2-1-shortref-s1', {
      kind: 'bindAccount', route: plan.subscription!, ref: plan.route, label: plan.displayName, source: 'command_code_10', share: false,
    })
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
    const view = await rpc(host, 'p2-1-shortref-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === 'command-code-2')).toMatchObject({ route: 'command-code-10', enabled: true })
  })

  it('P2-1：原型链键（toString / constructor / __proto__）与按量/跨渠道伪造 bindAccount 均严格拦截', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: {
        'cc-work': { ...ccProfile('CC Work'), apiKeyEnv: 'CC_KEY' },
        'syn-work': { ...synProfile('Syn Work'), apiKeyEnv: 'SYN_KEY' },
        deepinfra: { ...deepinfraProfile(), apiKeyEnv: 'DI_KEY' },
      } as never,
      credentials: { CC_KEY: 'offline-cc', SYN_KEY: 'offline-syn', DI_KEY: 'offline-di' },
    })
    opened.push(host)
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p2-1-proto-s1')
    await rpc(host, 'p2-1-proto-s1', { kind: 'changePlan', change: { addProvider: 'cc-work' } })
    await rpc(host, 'p2-1-proto-s1', { kind: 'changePlan', change: { addProvider: 'syn-work' } })

    const forged = [
      { kind: 'bindAccount', route: 'command-code', ref: 'toString', label: 'X', source: 'cc-work', share: false },
      { kind: 'bindAccount', route: 'command-code', ref: 'cc-work', label: 'X', source: 'constructor', share: false },
      { kind: 'bindAccount', route: 'command-code', ref: '__proto__', label: 'X', source: 'cc-work', share: false },
      { kind: 'bindAccount', route: 'cc-work', ref: 'deepinfra', label: 'DI', source: 'cc-work', share: false },
      { kind: 'bindAccount', route: 'command-code', ref: 'deepinfra', label: 'DI', source: 'cc-work', share: false },
      { kind: 'bindAccount', route: 'cc-work', ref: 'syn-work', label: 'Cross', source: 'cc-work', share: false },
    ]
    for (const cmd of forged) {
      await expect(rpc(host, 'p2-1-proto-s1', cmd), JSON.stringify(cmd)).rejects.toThrow()
    }
  })

  it('反序兼容：先绑短名 cc、再加长名 cc-work 后删 cc，从 cc-work 经 bindAccount 仍归回原线路 cc', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: {
        cc: { ...ccProfile('CC Short'), apiKeyEnv: 'CC_SHORT_KEY' },
        'cc-work': { ...ccProfile('CC Work'), apiKeyEnv: 'CC_WORK_KEY' },
      } as never,
      credentials: { CC_SHORT_KEY: 'offline-cc-s', CC_WORK_KEY: 'offline-cc-l' },
    })
    opened.push(host)
    const modeRef: { current: VerifyMode } = { current: 'ok' }
    stubCustomQuotaFetch('command-code', modeRef, globalThis.fetch)

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('p2-1-rev-s1')
    const after1 = await rpc(host, 'p2-1-rev-s1', { kind: 'changePlan', change: { addProvider: 'cc' } }) as unknown as LiveView
    const epShort = after1.endpoints.find(e => e.providerRef === 'cc')!
    expect(epShort.route).toBe('cc')
    await rpc(host, 'p2-1-rev-s1', { kind: 'changePlan', change: { addProvider: 'cc-work' } })
    await rpc(host, 'p2-1-rev-s1', { kind: 'changePlan', change: { remove: [epShort.id], seen: ['cc'] } })
    await host.ctx.settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', 'cc'] }], undefined)

    const { sources } = listSources([row('cc-work', 'CC Work')], host.providers())
    const src = sources.find(s => s.route === 'cc-work')!
    expect(src.subscription).toBe('cc-work')
    const plan = planAccount(src, suggestName(src, Object.keys(host.providers()), ['CC Work']), undefined)
    await host.ctx.settings.mutate('llm-pi-ai', settingsOps(plan), undefined)
    host.changeCredential(plan.ref, 'offline-cc-3')

    const bound = await rpc(host, 'p2-1-rev-s1', {
      kind: 'bindAccount', route: plan.subscription!, ref: plan.route, label: plan.displayName, source: 'cc-work', share: false,
    })
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
    const view = await rpc(host, 'p2-1-rev-s1', { kind: 'read' }) as unknown as LiveView
    expect(view.endpoints.find(e => e.providerRef === plan.route)).toMatchObject({ route: 'cc', enabled: true })
    expect(view.endpoints.find(e => e.providerRef === 'cc-work')).toMatchObject({ route: 'cc', enabled: true })
  })
})
