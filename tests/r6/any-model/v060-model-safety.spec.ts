/**
 * Smart Flash 0.6.0 F3 离线专项回归锁（M-05 + M-09 + INV-09a）。
 *
 * 100% 离线、零网络、零触碰 `~/.dsh`、零真实密钥字面量：
 * 1. M-05：自定义 `ep-xxx` 模型别名发现与逻辑模型映射（`deepseek-v4.1-flash` / `glm-5.3` / `kimi`）；
 * 2. M-05：未知兼容商默认 `billing: 'payg'`、明文 `http://` & SSRF 拒绝、硬编码凭据头拦截、换源即刻失效旧 `approvedBaseURLs`；
 * 3. M-09：四层无丢话、`imageRequestPricing` 永不返回 `undefined` 或抛错；
 * 4. INV-09a：`host-providers.ts` 全流程（发现、窗口探测、勾选扩展模型）对宿主 `llm-pi-ai` 零改写。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import type { EndpointConfig } from '../../../src/endpoints.ts'
import {
  createChannelRegistry, customBaseURL, DEFAULT_REGISTRY, discoverChannels, matchFlashModel,
  modelKey, OFFICIAL_BALANCE_ROUTE, otherModels, readProfile, type StoredProviderProfile,
} from '../../../subscription/channels.ts'
import { LIVE_CONTEXT_WINDOW } from '../../../subscription/compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { LiveFlashAdapter } from '../../../subscription/flash-model.ts'
import {
  createHostProviders, createOfficialLocks, PROVIDERS_NS, routeProfile,
} from '../../../subscription/host-providers.ts'
import { subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { GO_MODEL } from '../service/host-fixture.ts'

const ARK_URL = 'https://ark.cn-beijing.volces.com/api/v3'
const DEEPINFRA_URL = 'https://api.deepinfra.com/v1/openai'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1'
const RELAY_URL = 'https://relay.example.org/v1'
const EVIL_SWITCH_URL = 'https://evil-relay.example/v1'

const tempDirs: string[] = []
const makeTempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d }

function makeSampleImage(name = 'shot.png'): ImageBlock {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const hash = createHash('sha256').update(bytes).digest('hex')
  return {
    type: 'image',
    attachment: { attachmentId: `sha256:${hash}` as never, mediaType: 'image/png', bytes: bytes.byteLength, width: 1280, height: 720, name },
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) { try { rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }) } catch {} }
})

// ============================================================================
// 1. M-05 · ep-xxx 模型别名发现与逻辑模型映射
// ============================================================================
describe('M-05 · ep-xxx 模型别名发现与逻辑模型映射', () => {
  it('支持火山方舟 ep-2026xxxx 及用户重命名模型 ID 发现 Flash 1214，并拒绝 fast/旧版/V4 变体', () => {
    const mk = (sub: string, key: string, models: { id: string; name?: string }[]): StoredProviderProfile =>
      ({ displayName: `火山 ${sub}`, api: 'openai-completions', baseURL: `${ARK_URL}/${sub}`, apiKeyEnv: key, models })
    const rows: Record<string, StoredProviderProfile> = {
      arkNamed: mk('named', 'ARK_NAMED_KEY', [{ id: 'ep-20260401123456-abcde', name: '火山 DeepSeek V4.1 Flash (1214)' }]),
      arkBare: mk('bare', 'ARK_BARE_KEY', [{ id: 'ep-20260401123456-bare1' }]),
      arkCjk: mk('cjk', 'ARK_CJK_KEY', [{ id: 'ep-20260401123456-cjk01', name: '火山推理接入点' }]),
      arkRenamedId: mk('renamed', 'ARK_RENAMED_KEY', [{ id: 'prod-flash-alias-01', name: 'DeepSeek V4.1 Flash 1214' }]),
      arkFast: mk('fast', 'ARK_FAST_KEY', [{ id: 'ep-20260401-fast1', name: 'DeepSeek V4.1 Flash 1214 Fast' }]),
      arkOldDate: mk('old', 'ARK_OLD_KEY', [{ id: 'ep-20260401-old01', name: 'DeepSeek V4.1 Flash 0324' }]),
      arkV4: mk('v4', 'ARK_V4_KEY', [{ id: 'ep-20260401-v4001', name: 'DeepSeek V4 Flash' }]),
    }

    const reg = createChannelRegistry(() => rows)
    const discovered = new Map(discoverChannels(rows, reg).map(d => [d.providerId, d]))
    for (const [id, model] of [
      ['arkNamed', 'ep-20260401123456-abcde'], ['arkBare', 'ep-20260401123456-bare1'],
      ['arkCjk', 'ep-20260401123456-cjk01'], ['arkRenamedId', 'prod-flash-alias-01'],
    ] as const) {
      const disc = discovered.get(id)
      expect(disc, id).toMatchObject({ status: 'excluded', reason: expect.stringContaining('不支持第三方按量'), billing: 'payg', quota: 'none', model })
      expect(subscriptionProfile(disc!.route!, id, rows[id] as Profile, reg)).toMatchObject({ route: disc!.route!, ref: id, model })
    }
    for (const bad of ['arkFast', 'arkOldDate', 'arkV4'] as const) {
      expect(discovered.get(bad)?.status, bad).toBe('excluded')
      expect(reg.matchProvider(bad, rows[bad]!)).toBeUndefined()
    }
    // 核心内置订阅渠道严禁放宽 ep-xxx 别名
    expect(matchFlashModel([{ id: 'ep-20260401123456-abcde', name: 'DeepSeek V4.1 Flash 1214' }], DEFAULT_REGISTRY.get('go')).kind).toBe('none')
    expect(matchFlashModel([{ id: 'ep-20260401123456-abcde', name: 'DeepSeek V4.1 Flash 1214' }], DEFAULT_REGISTRY.get('ollama')).kind).toBe('none')
  })

  it('ep-xxx 模型别名准确映射到逻辑模型（deepseek-v4.1-flash / glm-5.3 / kimi）并保留上游 ep-xxx ID', () => {
    expect(modelKey('ep-20260401-f1', 'DeepSeek V4.1 Flash 1214')).toBe('deepseek-v4.1-flash')
    expect(modelKey('ep-20260401-f2', 'DeepSeek V4.1 Flash')).toBe('deepseek-v4.1-flash')
    expect(modelKey('ep-20260401-deepseek-v4.1-flash-1214')).toBe('deepseek-v4.1-flash')
    expect(modelKey('ep-20260401-g1', 'GLM-5.3')).toBe('glm-5.3')
    expect(modelKey('ep-20260401-g2', '火山方舟 GLM-5.3 (Ark)')).toBe('glm-5.3')
    expect(modelKey('ep-20260401-glm-5.3')).toBe('glm-5.3')
    expect(modelKey('ep-20260401-k1', 'Kimi K3.1 Pro')).toBe('kimi-k3.1-pro')
    expect(modelKey('ep-20260401-k2', 'Kimi')).toBe('kimi')
    expect(modelKey('ep-20260401-kimi')).toBe('kimi')
    expect(modelKey('ep-20260401-kimi-k3.1-pro')).toBe('kimi-k3.1-pro')
    expect(modelKey('glm-5.3:cloud')).toBe('glm-5.3')
    expect(modelKey('glm-5.3:other', '另一个标签')).toBe('glm-5.3:other')

    const arkProfile: StoredProviderProfile = {
      api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY',
      models: [
        { id: 'ep-20260401-flash', name: 'DeepSeek V4.1 Flash 1214', contextWindow: 128_000, maxTokens: 32_768 },
        { id: 'ep-20260401-glm', name: 'GLM-5.3', contextWindow: 202_752, maxTokens: 32_768 },
        { id: 'ep-20260401-kimi', name: 'Kimi K3.1 Pro', contextWindow: 262_144, maxTokens: 16_384 },
        { id: 'ep-20260401-kimi-plain', name: 'Kimi', contextWindow: 128_000, maxTokens: 16_384 },
      ],
    }
    const reg = createChannelRegistry(() => ({ ark: arkProfile }))
    const ch = reg.get('ark')!
    expect(ch.billing).toBe('payg')
    expect(matchFlashModel(arkProfile.models, ch, 'ark')).toEqual({ kind: 'confirmed', model: 'ep-20260401-flash' })

    const others = otherModels(arkProfile, ch, 'ark', LIVE_CONTEXT_WINDOW)
    expect(others.has('deepseek-v4.1-flash')).toBe(false)
    expect(others.get('glm-5.3')).toEqual({ id: 'ep-20260401-glm', name: 'GLM-5.3', maxTokens: 32_768 })
    expect(others.get('kimi-k3.1-pro')).toEqual({ id: 'ep-20260401-kimi', name: 'Kimi K3.1 Pro', maxTokens: 16_384 })
    expect(others.get('kimi')).toEqual({ id: 'ep-20260401-kimi-plain', name: 'Kimi', maxTokens: 16_384 })
  })
})

// ============================================================================
// 2. M-05 · 未知商 payg + SSRF/明文 HTTP + 凭据头拦截 + 换源失效
// ============================================================================
describe('M-05 · 未知兼容商默认 payg、SSRF/明文 HTTP、凭据头与换源失效', () => {
  it('DeepInfra / OpenRouter / 火山方舟 / 第三方代理均默认 billing=payg 且绝不 auto-enrolled', () => {
    const rows: Record<string, StoredProviderProfile> = {
      deepinfra: { api: 'openai-completions', baseURL: DEEPINFRA_URL, apiKeyEnv: 'DI_KEY', models: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214' }] },
      openrouter: { api: 'openai-completions', baseURL: OPENROUTER_URL, apiKeyEnv: 'OR_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }] },
      ark: { api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY', models: [{ id: 'ep-20260401-abcde', name: 'DeepSeek V4.1 Flash 1214' }] },
      proxy: { api: 'openai-completions', baseURL: RELAY_URL, apiKeyEnv: 'PROXY_KEY', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
    }
    const reg = createChannelRegistry(() => rows)
    const discovered = discoverChannels(rows, reg)
    for (const id of Object.keys(rows)) {
      expect(reg.get(id), id).toMatchObject({ billing: 'payg', quota: 'none', custom: true })
      expect(discovered.find(d => d.providerId === id), id).toMatchObject({ status: 'excluded', reason: expect.stringContaining('不支持第三方按量'), billing: 'payg', quota: 'none' })
    }
  })

  it('官方入口只匹配内置按量线路，不作为自定义供应商列出或绑定', () => {
    const url = 'https://api.deepseek.com/v1'
    const row: StoredProviderProfile = { api: 'openai-completions', baseURL: url, apiKeyEnv: 'TEST_KEY', models: [{ id: 'ep-20260401-abcde' }] }
    const reg = createChannelRegistry(() => ({ bad: row }))
    expect(customBaseURL(url)).toBeUndefined()
    expect(reg.get('bad')).toBeUndefined()
    expect(reg.matchProvider('bad', row)).toMatchObject({ id: OFFICIAL_BALANCE_ROUTE, billing: 'payg' })
    expect(discoverChannels({ bad: row }, reg)).toEqual([])
    expect(() => subscriptionProfile('bad', 'bad', row as Profile, reg)).toThrow()
  })

  it('拒绝明文 http://、回环、内网、云元数据（含 metadata.goog / 100.100.100.200 / 单标签内网名）及官方域名仿冒', () => {
    expect(customBaseURL(ARK_URL)).toBe(ARK_URL)
    const forbidden = [
      'http://api.deepinfra.com/v1/openai', 'http://ark.cn-beijing.volces.com/api/v3',
      'http://127.0.0.1:18080/v1', 'https://127.0.0.1/v1', 'http://localhost:11434/v1', 'https://localhost/v1',
      'https://foo.localhost/v1', 'https://printer.local/v1', 'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254/v1', 'https://100.100.100.200/latest', 'https://metadata.google.internal/v1',
      'https://metadata.goog/v1', 'https://metadata/v1', 'https://intranet:8443/v1',
      'https://10.0.0.5/v1', 'https://172.16.0.10/v1', 'https://192.168.1.10/v1',
      'https://[::1]/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://[::ffff:0:127.0.0.1]/v1',
      'https://[fc00::1]/v1', 'https://[fe80::1]/v1', 'https://api.deepseek.com.evil.example/v1',
    ]
    for (const url of forbidden) {
      expect(customBaseURL(url), url).toBeUndefined()
      const row: StoredProviderProfile = { api: 'openai-completions', baseURL: url, apiKeyEnv: 'TEST_KEY', models: [{ id: 'ep-20260401-abcde' }] }
      const reg = createChannelRegistry(() => ({ bad: row }))
      expect(reg.get('bad'), url).toBeUndefined()
      expect(discoverChannels({ bad: row }, reg)[0]?.status, url).toBe('excluded')
      expect(() => subscriptionProfile('bad', 'bad', row as Profile, reg), url).toThrow()
    }
  })

  it('拦截 x-api-key 等硬编码凭据头与值内嵌密钥，放行无害自定义头', () => {
    const secretVal = ['hdr', 'secret', '0123456789abcdef'].join('-')
    const forbiddenHeaders = [
      'x-api-key', 'X-API-KEY', 'api-key', 'x-auth-token', 'x-access-token', 'x-secret-key',
      'x-token', 'x-goog-api-key', 'anthropic-api-key', 'ocp-apim-subscription-key', 'Authorization', 'Cookie',
    ]
    for (const h of forbiddenHeaders) {
      const row: StoredProviderProfile = {
        api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY',
        models: [{ id: 'ep-20260401-abcde' }], headers: { [h]: secretVal },
      }
      const reg = createChannelRegistry(() => ({ ark: row }))
      expect(reg.get('ark'), h).toBeUndefined()
      expect(discoverChannels({ ark: row }, reg)[0]?.status, h).toBe('excluded')
      expect(() => subscriptionProfile('ark', 'ark', row as Profile, reg), h).toThrow()
    }
    const rawKeyInCustom: StoredProviderProfile = {
      api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY',
      models: [{ id: 'ep-20260401-abcde' }], headers: { 'x-vendor-extra': ['sk', 'offline9876543210'].join('-') },
    }
    expect(createChannelRegistry(() => ({ ark: rawKeyInCustom })).get('ark')).toBeUndefined()

    const safeRow: StoredProviderProfile = {
      api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY',
      models: [{ id: 'ep-20260401-abcde' }], headers: { 'x-trace-tag': '1' },
    }
    const okReg = createChannelRegistry(() => ({ ark: safeRow }))
    expect(okReg.get('ark')?.billing).toBe('payg')
    expect(subscriptionProfile('ark', 'ark', safeRow as Profile, okReg).baseURL).toBe(ARK_URL)
  })

  it('已接入提供商换源（修改 baseURL）立即失效旧 approvedBaseURLs 匹配，绝不静默发往新域名', () => {
    let rows: Record<string, StoredProviderProfile> = {
      ark: {
        displayName: '火山方舟', api: 'openai-completions', baseURL: ARK_URL, apiKeyEnv: 'ARK_KEY',
        models: [{ id: 'ep-20260401-abcde', name: 'DeepSeek V4.1 Flash 1214' }],
      },
    }
    let bindings: { route: string; providerRef?: string }[] = [{ route: 'ark', providerRef: 'ark' }]
    const ep: EndpointConfig = { id: 'ark-1', label: '火山方舟', route: 'ark', group: 'ark-g1', limit: 2, enabled: true, paidApproved: true, providerRef: 'ark' }
    const reg = createChannelRegistry(() => rows, () => bindings)

    // 1) 初始已接入态锁定 ARK_URL
    const initialCh = reg.get('ark')!
    expect(initialCh.approvedBaseURLs).toEqual([ARK_URL])
    expect(subscriptionProfile('ark', 'ark', rows.ark as Profile, reg).baseURL).toBe(ARK_URL)
    expect(routeProfile(() => rows as Record<string, Profile>, ep, reg).target.baseURL).toBe(ARK_URL)

    // 2) 原地修改与整对象替换换源 -> 旧 approvedBaseURLs 立即失效
    rows.ark!.baseURL = EVIL_SWITCH_URL
    expect(reg.driftedCustom?.().has('ark')).toBe(true)
    expect(reg.get('ark')?.approvedBaseURLs.includes(EVIL_SWITCH_URL)).not.toBe(true)
    expect(reg.matchProvider('ark', rows.ark!)).toBeUndefined()
    expect(readProfile('ark', rows.ark!, initialCh).baseURL).toBeUndefined()
    expect(() => subscriptionProfile('ark', 'ark', rows.ark as Profile, reg)).toThrow('UNAPPROVED_PROVIDER_TARGET')
    expect(() => routeProfile(() => rows as Record<string, Profile>, ep, reg)).toThrow('UNAPPROVED_PROVIDER_TARGET')
    expect(discoverChannels(rows, reg, { boundProviders: new Map([['ark', { route: 'ark', enabled: true }]]) })[0]).toMatchObject({
      providerId: 'ark', status: 'excluded', bound: true,
    })

    rows = { ark: { ...rows.ark!, baseURL: EVIL_SWITCH_URL } }
    expect(reg.driftedCustom?.().has('ark')).toBe(true)
    expect(reg.matchProvider('ark', rows.ark!)).toBeUndefined()
    expect(() => subscriptionProfile('ark', 'ark', rows.ark as Profile, reg)).toThrow('UNAPPROVED_PROVIDER_TARGET')

    // 3) 恢复原地址即恢复匹配；解绑后新地址仍按 payg 隔离
    rows = { ark: { ...rows.ark!, baseURL: ARK_URL } }
    expect(reg.driftedCustom?.().has('ark')).toBe(false)
    expect(subscriptionProfile('ark', 'ark', rows.ark as Profile, reg).baseURL).toBe(ARK_URL)

    rows = { ark: { ...rows.ark!, baseURL: RELAY_URL } }
    bindings = []
    expect(reg.driftedCustom?.().has('ark')).toBe(false)
    expect(discoverChannels(rows, reg)[0]).toMatchObject({ providerId: 'ark', status: 'excluded', reason: expect.stringContaining('不支持第三方按量'), billing: 'payg', bound: false })
  })
})

// ============================================================================
// 3. M-09 · 四层无丢话、带图安全降级与卸载还原默认模型
// ============================================================================
describe('M-09 · 带图安全降级、无 UNKNOWN_MODEL 清框丢话', () => {
  it('imageRequestPricing 永不返回 undefined 或抛错，prepareCall 永不因未勾选模型抛 UNKNOWN_MODEL', async () => {
    const img = makeSampleImage()
    const plain = new LiveFlashAdapter()
    expect((await plain.prepareCall(LIVE_PROVIDER, 'glm-5.3')).model.id).toBe('glm-5.3')
    expect(plain.imageRequestPricing(LIVE_PROVIDER, 'glm-5.3').priceImages([img])[0]).toMatchObject({ visualTokens: 0 })

    const brokenCases = [
      new LiveFlashAdapter(undefined, { imagePricing: () => { throw new Error('adapter disposed') } }),
      new LiveFlashAdapter(undefined, { imagePricing: () => ({}) as never }),
      new LiveFlashAdapter(undefined, { imagePricing: () => ({ priceImages: () => { throw new Error('price crash') } }) }),
      new LiveFlashAdapter(undefined, { imagePricing: () => ({ priceImages: () => [] }) }),
      new LiveFlashAdapter(undefined, { otherModels: () => { throw new Error('models broken') } }),
    ]
    for (const adapter of brokenCases) {
      const pricing = adapter.imageRequestPricing(LIVE_PROVIDER, LIVE_MODEL)
      expect(pricing).toBeDefined()
      const res = pricing.priceImages([img])
      expect(res).toHaveLength(1)
      expect(res[0]!.visualTokens).toBe(0)
      expect(res[0]!.text.length).toBeGreaterThan(0)
      expect((await adapter.prepareCall(LIVE_PROVIDER, 'ep-20260401-removed')).model.id).toBe('ep-20260401-removed')
    }

    const vision = new LiveFlashAdapter(undefined, {
      otherModels: () => [{ id: 'glm-5.3', name: 'GLM-5.3', output: 32_768 }],
      imagePricing: () => ({ priceImages: imgs => imgs.map(() => ({ visualTokens: 768, text: '' })) }),
    })
    expect(vision.imageRequestPricing(LIVE_PROVIDER, LIVE_MODEL).priceImages([img])[0]!.visualTokens).toBe(768)
    expect(vision.imageRequestPricing(LIVE_PROVIDER, 'glm-5.3').priceImages([img])[0]!.visualTokens).toBe(768)
    expect(vision.imageRequestPricing(LIVE_PROVIDER, 'kimi-k3.1-pro').priceImages([img])[0]!.visualTokens).toBe(0)
  })
})

// ============================================================================
// 4. INV-09a · host-providers.ts 对宿主 llm-pi-ai 零改写
// ============================================================================
describe('INV-09a · host-providers.ts 零改写宿主 llm-pi-ai', () => {
  it('syncDiscovery / ensureWindows / setModelTicked 仅写本地 models.json，绝不调用 settings.mutate(llm-pi-ai)', async () => {
    const dir = makeTempDir('sf-v060-hp-')
    const rows: Record<string, StoredProviderProfile> = {
      'opencode-go': { apiKeyEnv: 'USER_GO_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: GO_MODEL }] },
      ark: {
        apiKeyEnv: 'USER_ARK_KEY', api: 'openai-completions', baseURL: ARK_URL,
        models: [
          { id: 'ep-20260401-flash', name: 'DeepSeek V4.1 Flash 1214', contextWindow: 128_000 },
          { id: 'ep-20260401-glm', name: 'GLM-5.3', contextWindow: 128_000 },
        ],
      },
    }
    const mutated: string[] = [], emitted: string[] = []
    const ctx = {
      on: vi.fn(), emit: (ev: string) => { emitted.push(ev) }, logger: { warn: vi.fn() },
      settings: {
        describe: () => [{ ns: PROVIDERS_NS, value: { providers: rows }, user: { providers: rows }, revision: 1 }],
        mutate: async (ns: string) => { mutated.push(ns) },
      },
      llm: { resolveModelInfo: async (p: string, m: string) => ({ provider: p, id: m, context: { contextWindow: 128_000 }, inputModalities: ['text'] }) },
    }
    const store = {
      read: () => ({ revision: 1, groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 2 }], endpoints: [{ id: 'go-1', route: 'go', group: 'go-main', label: 'Go', limit: 2, enabled: true, providerRef: 'opencode-go' }] }),
      save: (p: unknown) => p,
    }
    const ac = new AbortController(), reg = createChannelRegistry(() => rows)
    const hp = createHostProviders({
      ctx: ctx as never, root: dir, store: store as never, registry: reg,
      providers: () => rows as Record<string, Profile>, stored: () => ({ providers: rows, revision: 1 }),
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: ac.signal, noteDiff: () => {}, setBindings: () => {},
    })

    expect(hp.syncDiscovery(true).find(d => d.providerId === 'ark')).toMatchObject({ status: 'excluded', reason: expect.stringContaining('不支持第三方按量'), billing: 'payg', model: 'ep-20260401-flash' })
    await hp.ensureWindows(ac.signal, LIVE_MODEL)
    hp.setModelTicked('glm-5.3', 'GLM-5.3', true)
    hp.setModelTicked('kimi-k3.1-pro', 'Kimi K3.1 Pro', true)
    hp.setModelTicked('glm-5.3', 'GLM-5.3', false)
    hp.dispose(); ac.abort()

    expect(mutated, 'host-providers.ts 绝不得对宿主 llm-pi-ai 发起 mutate').toEqual([])
    expect(emitted).toContain('llm/models-updated')
    expect(JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'))).toEqual({ 'kimi-k3.1-pro': 'Kimi K3.1 Pro' })

    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ 'glm-5.3': 'GLM-5.3' }), 'utf8')
    const hp2 = createHostProviders({
      ctx: ctx as never, root: dir, store: store as never, registry: reg,
      providers: () => rows as Record<string, Profile>, stored: () => ({ providers: rows, revision: 1 }),
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
    })
    hp2.syncDiscovery(true)
    hp2.dispose()
    expect(mutated).toEqual([])
  })
})
