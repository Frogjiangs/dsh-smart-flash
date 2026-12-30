import { describe, expect, it } from 'vitest'
import { builtinCatalogOf, isCatalogUnreadable, materializeBuiltinProvider, materializeBuiltinProviders, type CatalogModel } from '../../../subscription/accounts.ts'
import { createChannelRegistry, discoverChannels, otherModels, type StoredProviderProfile } from '../../../subscription/channels.ts'
import { setLocale } from '../../../subscription/client-i18n.ts'
import { routeIssue } from '../../../subscription/client-live-issues.ts'
import { fixText } from '../../../subscription/client-live-sections.tsx'
import { LIVE_CONTEXT_WINDOW } from '../../../subscription/compaction.ts'
import { CATALOG_UNREADABLE_REASON } from '../../../subscription/failures.ts'
import { hideKeys } from '../../../subscription/hide-keys.ts'
import { routeProfile } from '../../../subscription/host-providers-helpers.ts'
import { statusOf } from '../../../subscription/panel-view.ts'
import { PlanConsent, wrongPlanKeyMessage } from '../../../subscription/plan-consent.ts'
import { resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { matchPlan } from '../../../subscription/profiles/resolve.ts'
import { hideSecrets } from '../../../subscription/secret-shape.ts'

const CN_BASE = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
const CN_ALT = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const INTL_BASE = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'
const MIMO_BASE = 'https://token-plan-cn.xiaomimimo.com/v1'

const FAKE_CATALOGS: Record<string, readonly CatalogModel[]> = {
  'qwen-token-plan-individual-cn': [
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', api: 'openai-completions', baseURL: CN_BASE, contextWindow: 1_000_000, maxTokens: 32_768 },
    { id: 'qwen4-max', name: 'Qwen4 Max', api: 'openai-completions', baseURL: CN_BASE, contextWindow: 1_000_000, maxTokens: 65_536 },
  ],
  'qwen-token-plan-individual': [
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', api: 'openai-completions', baseURL: INTL_BASE, contextWindow: 1_000_000 },
  ],
  'xiaomi-token-plan-cn': [
    { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', api: 'openai-completions', baseURL: MIMO_BASE, contextWindow: 1_048_576, maxTokens: 131_072 },
    { id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', api: 'openai-completions', baseURL: MIMO_BASE, contextWindow: 1_048_576, maxTokens: 131_072 },
  ],
}
const readFake = (id: string) => FAKE_CATALOGS[id]

describe('materializeBuiltinProvider (built-in pi-ai catalog)', () => {
  it('materializes bare CN/Intl Bailian accounts from the installed catalog without fabricating Flash 1214', () => {
    const raw = { apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY' }
    const out = materializeBuiltinProvider('qwen-token-plan-individual-cn', raw, readFake)
    expect(out.api).toBe('openai-completions')
    expect(out.baseURL).toBe(CN_BASE)
    expect(out.models).toEqual([
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', api: 'openai-completions', contextWindow: 1_000_000 },
      { id: 'qwen4-max', name: 'Qwen4 Max', api: 'openai-completions', contextWindow: 1_000_000 },
    ])
    // Does not mutate input or copy catalog maxTokens/baseURL onto model rows
    expect(raw).toEqual({ apiKeyEnv: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY' })
    const reg = createChannelRegistry()
    const [found] = discoverChannels({ 'qwen-token-plan-individual-cn': out as StoredProviderProfile }, reg)
    expect(found).toMatchObject({
      providerId: 'qwen-token-plan-individual-cn',
      route: 'qwen-token-plan-individual-cn',
      status: 'opt-in-required',
      model: 'deepseek-v4.1-flash-1017',
    })
    expect(found?.model).not.toBe('deepseek-v4.1-flash-1214')
    expect(found?.reason).toContain('手动选择')
    const ch = reg.get('qwen-token-plan-individual-cn')!
    expect([...otherModels(out, ch, 'qwen-token-plan-individual-cn', LIVE_CONTEXT_WINDOW).keys()]).toEqual(['deepseek-v4.1-flash-1017', 'qwen4-max'])
  })

  it('materializes short typed/flash Bailian rows using the installed baseURL while preserving explicit model lists', () => {
    const typedShort = materializeBuiltinProvider('qwen-token-plan-individual-cn', {
      apiKeyEnv: 'QWEN_KEY',
      models: [{ id: 'deepseek-v4.1-flash-1017', name: undefined, api: undefined, contextWindow: undefined }],
    }, readFake)
    expect(typedShort.api).toBe('openai-completions')
    expect(typedShort.baseURL).toBe(CN_BASE)
    expect(typedShort.models).toEqual([
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', api: 'openai-completions', contextWindow: 1_000_000 },
    ])

    const flashShort = materializeBuiltinProvider('qwen-token-plan-individual-cn', {
      apiKeyEnv: 'QWEN_KEY',
      models: [{ id: 'deepseek-v4.1-flash-1214' }],
    }, readFake)
    expect(flashShort.api).toBe('openai-completions')
    expect(flashShort.baseURL).toBe(CN_BASE)
    expect(flashShort.models).toEqual([{ id: 'deepseek-v4.1-flash-1214' }])

    // Explicit approved alternate baseURL is preserved without conflicting model-level baseURLs
    const preset = materializeBuiltinProvider('qwen-token-plan-individual-cn', {
      apiKeyEnv: 'QWEN_KEY',
      api: 'openai-completions',
      baseURL: CN_ALT,
      models: [{ id: 'deepseek-v4.1-flash-1214' }, { id: 'deepseek-v4.1-flash-1017' }],
    }, readFake)
    expect(preset.baseURL).toBe(CN_ALT)
    const ch = createChannelRegistry().get('qwen-token-plan-individual-cn')!
    expect(matchPlan('qwen-token-plan-individual-cn', preset, ch.catalog!, 'deepseek-v4.1-flash-1017')?.baseURL).toBe(CN_ALT)
  })

  it('materializes bare and short-typed Xiaomi MiMo Token Plan CN so discovery and routing recognize it', () => {
    const bare = materializeBuiltinProvider('xiaomi-token-plan-cn', { apiKeyEnv: 'XIAOMI_TOKEN_PLAN_CN_API_KEY' }, readFake)
    expect(bare.api).toBe('openai-completions')
    expect(bare.baseURL).toBe(MIMO_BASE)
    expect(bare.models).toHaveLength(2)

    const reg = createChannelRegistry()
    const [foundBare] = discoverChannels({ 'xiaomi-token-plan-cn': bare as StoredProviderProfile }, reg)
    expect(foundBare).toMatchObject({ providerId: 'xiaomi-token-plan-cn', route: 'mimo-cn-personal', status: 'opt-in-required', model: 'mimo-v2.6-flash' })

    const shortTyped = materializeBuiltinProvider('xiaomi-token-plan-cn', {
      apiKeyEnv: 'XIAOMI_TOKEN_PLAN_CN_API_KEY',
      models: [{ id: 'mimo-v2.6-flash' }],
    }, readFake)
    expect(shortTyped.models).toHaveLength(1)
    const [foundShort] = discoverChannels({ 'xiaomi-token-plan-cn': shortTyped as StoredProviderProfile }, reg)
    expect(foundShort).toMatchObject({ providerId: 'xiaomi-token-plan-cn', route: 'mimo-cn-personal', status: 'opt-in-required', model: 'mimo-v2.6-flash' })
  })

  it('fails closed on missing/malformed catalog, PAYG user baseURL, unsupported api, modelOverrides.id forging, or __proto__', async () => {
    const bare = { apiKeyEnv: 'KEY' }
    // Missing or invalid catalog on allowBuiltinBare Tier B plans must fail closed (never fall back to exactBases[0]/1214).
    const missing = materializeBuiltinProvider('qwen-token-plan-individual-cn', bare, () => undefined)
    expect(missing).toEqual({ apiKeyEnv: 'KEY', baseURL: '' })
    expect(isCatalogUnreadable(missing)).toBe(true)
    expect(resolveProfileBinding({ providerId: 'qwen-token-plan-individual-cn', ...missing }).ok).toBe(false)
    expect(discoverChannels({ 'qwen-token-plan-individual-cn': missing as StoredProviderProfile }, createChannelRegistry())).toEqual([])
    const reg = createChannelRegistry()
    const ep = { id: 'qwen-1', label: 'Bailian CN', route: 'qwen-token-plan-individual-cn', group: 'g1', limit: 2, enabled: true, providerRef: 'qwen-token-plan-individual-cn' }
    expect(() => routeProfile(() => ({ 'qwen-token-plan-individual-cn': missing as StoredProviderProfile }), ep, reg)).toThrow('CATALOG_UNREADABLE')
    expect(statusOf({ on: true, problem: 'CATALOG_UNREADABLE', busy: 0, limit: 2, metered: false } as never, Date.now())).toEqual({ kind: 'fault' })
    expect(wrongPlanKeyMessage('bearer-sk-sp', 'catalog')).toContain(CATALOG_UNREADABLE_REASON)
    expect(await new PlanConsent(undefined, async () => { throw Error('CATALOG_UNREADABLE') }).give('qwen-1', () => true)).toBe('catalog')
    expect(fixText({ status: { kind: 'fault' }, reason: CATALOG_UNREADABLE_REASON })).toBe(CATALOG_UNREADABLE_REASON)
    expect(fixText({ status: { kind: 'fault' }, reason: '刚出错' })).toBeUndefined()
    const diag = { status: { kind: 'fault' as const }, state: 'unavailable' as const, code: 'fault' as const, tag: '线路故障', tone: 'warn' as const, windows: [], realZero: false, expired: false, fix: CATALOG_UNREADABLE_REASON }
    expect(routeIssue('qwen-token-plan-individual-cn', diag, false, true, Date.now())?.summary).toBe(CATALOG_UNREADABLE_REASON)
    setLocale('en')
    try {
      const enIssue = routeIssue('qwen-token-plan-individual-cn', diag, false, true, Date.now())
      expect(enIssue?.summary).toContain('built-in model catalog')
      expect(enIssue?.next).toBe('')
    } finally { setLocale('zh') }

    const badCatalogBase = materializeBuiltinProvider('qwen-token-plan-individual-cn', bare, () => [
      { id: 'deepseek-v4.1-flash-1017', api: 'openai-completions', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    ])
    expect(resolveProfileBinding({ providerId: 'qwen-token-plan-individual-cn', ...badCatalogBase }).ok).toBe(false)

    // Mixed/invalid catalog model entry (one valid, one unparseable/missing baseURL) must also fail closed.
    const mixedCatalog = materializeBuiltinProvider('qwen-token-plan-individual-cn', bare, () => [
      { id: 'deepseek-v4.1-flash-1017', api: 'openai-completions', baseURL: CN_BASE },
      { id: 'qwen4-max', api: 'openai-completions', baseURL: 'https://evil.test:99/v1' },
    ])
    expect(resolveProfileBinding({ providerId: 'qwen-token-plan-individual-cn', ...mixedCatalog }).ok).toBe(false)

    // modelOverrides cannot forge a model id (such as Flash 1214) that the catalog lacks.
    const forged = materializeBuiltinProvider('qwen-token-plan-individual-cn', {
      apiKeyEnv: 'KEY',
      modelOverrides: { 'qwen4-max': { id: 'deepseek-v4.1-flash-1214', name: 'Renamed' } },
    }, readFake)
    expect((forged.models as { id: string }[]).map(m => m.id)).toEqual(['deepseek-v4.1-flash-1017', 'qwen4-max'])

    // __proto__ provider key must not mutate the returned dictionary's prototype.
    const withProto = Object.fromEntries([
      ['__proto__', { apiKeyEnv: 'EVIL' }],
      ['xiaomi-token-plan-cn', { apiKeyEnv: 'MIMO_KEY' }],
    ])
    const sanitized = materializeBuiltinProviders(withProto, readFake)!
    expect(Object.getPrototypeOf(sanitized)).toBe(Object.prototype)
    expect(Object.hasOwn(sanitized, '__proto__')).toBe(true)

    const paygRow = { apiKeyEnv: 'KEY', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
    expect(materializeBuiltinProvider('qwen-token-plan-individual-cn', paygRow, readFake)).toBe(paygRow)
    const badApiRow = { apiKeyEnv: 'KEY', api: 'anthropic-messages' }
    expect(materializeBuiltinProvider('qwen-token-plan-individual-cn', badApiRow, readFake)).toBe(badApiRow)
    const goRow = { apiKeyEnv: 'OPENCODE_GO_API_KEY' }
    expect(materializeBuiltinProvider('opencode-go', goRow, readFake)).toBe(goRow)
    const customRow = { apiKeyEnv: 'MY_KEY' }
    expect(materializeBuiltinProvider('my-qwen', customRow, readFake)).toBe(customRow)
  })

  it('redacts bare Xiaomi MiMo keys in hideKeys and hideSecrets without mangling ordinary tp- labels', async () => {
    const secret = ['tp', 'fake0000111122223333'].join('-')
    expect(hideSecrets(`401: Invalid API Key ${secret}`)).toBe('401: Invalid API Key ***')
    for (const parts of [['TP', 'LINK', 'GATEWAY'], ['tp', 'gateway-prod.corp.example'], ['tp', 'platform-eng-01'], ['TP', 'LINK_ROUTER_01'], ['tp', 'link-archer-ax73']]) {
      const benign = parts.join('-')
      expect(hideSecrets(benign), benign).toBe(benign)
    }

    const registry = createChannelRegistry()
    const ctx = {
      on: () => {},
      settings: {
        describe: () => [{ ns: 'llm-pi-ai', value: { providers: { 'xiaomi-token-plan-cn': { apiKeyEnv: 'XIAOMI_KEY' } } } }],
      },
      llm: { listConfigurableProviders: () => [] },
      credentials: { resolve: async (ref: string) => (ref === 'XIAOMI_KEY' ? { value: secret } : undefined) },
    }
    const hidden = hideKeys({ ctx, registry } as never, async function* () {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'AUTH_INVALID', status: 401, message: `401: Invalid API Key ${secret} (prefix ${secret.slice(0, 16)})`, retryable: false } },
      } as never
    })
    let out = ''
    for await (const chunk of hidden.redacted({ sessionId: 's1' } as never)) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') out = chunk.reason.failure.message
    }
    expect(out).not.toContain('fake00001111')
    expect(out).not.toContain(secret)
    hidden.forget()
  })

  it('reads the real installed pi-ai catalog synchronously for Bailian CN/Intl and MiMo CN', () => {
    const cn = builtinCatalogOf('qwen-token-plan-individual-cn')
    const intl = builtinCatalogOf('qwen-token-plan-individual')
    const mimo = builtinCatalogOf('xiaomi-token-plan-cn')
    expect(cn?.length).toBeGreaterThan(0)
    expect(intl?.length).toBeGreaterThan(0)
    expect(mimo?.length).toBeGreaterThan(0)
    expect(cn?.some(m => m.id === 'deepseek-v4.1-flash-1017')).toBe(true)
    expect(mimo?.some(m => m.id === 'mimo-v2.6-flash')).toBe(true)

    const map = materializeBuiltinProviders({ 'xiaomi-token-plan-cn': { apiKeyEnv: 'MIMO_KEY' }, 'opencode-go': { apiKeyEnv: 'GO_KEY' } })
    expect(map?.['xiaomi-token-plan-cn']?.baseURL).toBe(MIMO_BASE)
    expect(map?.['opencode-go']).toEqual({ apiKeyEnv: 'GO_KEY' })
  })
})
