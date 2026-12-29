import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createChannelRegistry } from '../../../../subscription/channels.ts'
import { formatQuotaProbeResult } from '../../../../subscription/probe-format-i18n.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile, resolveProfileBinding } from '../../../../subscription/profiles/catalog-0615.mjs'
import { QUOTA_TARGETS } from '../../../../subscription/quota-adapters/http.mjs'
import { DECLARED_HTTP_QUOTA_KINDS, QUOTA_ADAPTERS } from '../../../../subscription/quota-adapters/registry.mjs'
import type { QuotaProbeResult } from '../../../../subscription/quota-probe.mjs'
import { previewHost, savedRow } from './preview-host.ts'

const FLASH = 'deepseek-v4.1-flash-1214', TAGGED = 'deepseek-v4.1-flash:1214', VENDOR = 'deepseek/' + FLASH
const CODING = ['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5']
const PERSONAL = [FLASH, 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813',
  'deepseek-v4-flash-0731', 'qwen4-max', 'qwen4-35b-a3b', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max',
  'qwen3.7-plus', 'qwen3.6-flash', 'glm-5.4', 'glm-5.3', 'glm-5.2', 'auto']
const KIMI = ['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed', 'k3', 'k3-256k']
const MPLAN = ['DeepSeek-Flash', 'MiniMax-M4', 'MiniMax-M3.1-Flash']
const MIMO = ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']
const NANOGPT = [VENDOR, VENDOR + ':thinking', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash:thinking',
  'deepseek/deepseek-v4-flash-latest', 'deepseek/deepseek-v4-flash-latest:thinking',
  'deepseek/deepseek-v4-flash-latest-thinking', 'deepseek-v4-flash-latest', 'deepseek-v4-flash-latest:thinking',
  'deepseek-v4-flash-latest-thinking']
const SYNTHETIC = ['hf:deepseek-ai/DeepSeek-V4.1-Flash-1214', 'syn:large:text', 'infinite:small:vision']
const STEPFUN = ['deepseek-v4.1-flash', 'step-5', 'step-3.7-flash', 'step-3.5-flash', 'step-3.5-flash-2603']
const CHUTES = ['deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE', 'deepseek-ai/DeepSeek-V3.2-TEE']
const VENICE = ['deepseek-v4-1-flash-1214', 'z-ai-glm-5-4', 'kimi-k3-2-flash', 'kimi-k3-1-pro', 'minimax-m4', 'minimax-m3-1-flash', 'xiaomi-mimo-v2-6-flash']
const ZENMUX = ['deepseek/deepseek-v4.1-flash']
const TENCENT = [FLASH, 'deepseek/deepseek-flash', 'hy4-flash', 'glm-5.4', 'kimi-k3.1-pro', 'minimax-m4', 'mimo-v2.6-flash', 'step-5']
const QIANFAN = [FLASH, 'deepseek-v4.1-flash-1017', 'deepseek-v4-pro-0813', 'ernie-5.5-flash-preview', 'ernie-light-dt-1.0', 'glm-5.3', 'glm-5.3-flash']
// Written out by hand: a changed region, model, meter or billing rule has to be reviewed here too.
const products: [id: string, tier: string, quota: string, billing: string, key: string, bases: string[], models: string[]][] = [
  ['opencode-go', 'legacy', 'go', 'mixed', 'bearer', ['https://opencode.ai/inference/go/openai/v1'], ['deepseek-v4.1-flash']],
  ['ollama-cloud', 'legacy', 'ollama', 'mixed', 'bearer', ['https://ollama.com/v1'], [TAGGED]],
  ['command-code', 'legacy', 'command-code', 'mixed', 'bearer', ['https://api.commandcode.ai/provider/v1'], ['deepseek/deepseek-v4.1-flash', VENDOR, FLASH]],
  ['synthetic', 'legacy', 'synthetic', 'mixed', 'bearer', ['https://api.synthetic.new/v1', 'https://api.synthetic.new/openai/v1'], SYNTHETIC],
  ['deepseek-official', 'C', 'deepseek', 'official-only', 'bearer',
    ['https://api.deepseek.com', 'https://api.deepseek.com/v1'], ['deepseek-flash', FLASH]],
  ['nanogpt-subscription', 'A', 'nanogpt', 'requires-proof', 'bearer', ['https://api.nano-gpt.com/api/v1'], NANOGPT],
  ['mimo-cn-personal', 'A', 'mimo', 'hard-stop', 'bearer-tp', ['https://token-plan-cn.xiaomimimo.com/v1'], MIMO],
  ['stepfun-step-plan-cn', 'A', 'stepfun', 'hard-stop', 'bearer', ['https://api.stepfun.com/step_plan/v1'], STEPFUN],
  ['stepfun-step-plan-global', 'A', 'stepfun-account', 'mixed', 'bearer', ['https://api.stepfun.ai/step_plan/v1'], STEPFUN],
  ['chutes-subscription', 'A', 'chutes', 'requires-proof', 'bearer', ['https://llm.chutes.ai/v1'], CHUTES],
  ['venice-subscription', 'A', 'venice', 'requires-proof', 'bearer', ['https://api.venice.ai/api/v1'], VENICE],
  ['mimo-sgp', 'A', 'mimo', 'hard-stop', 'bearer-tp', ['https://token-plan-sgp.xiaomimimo.com/v1'], MIMO],
  ['mimo-ams', 'A', 'mimo', 'hard-stop', 'bearer-tp', ['https://token-plan-ams.xiaomimimo.com/v1'], MIMO],
  ['volcengine-ark-coding', 'B', 'none', 'requires-proof', 'bearer-ark', ['https://ark.cn-beijing.volces.com/api/coding/v3'], [FLASH]],
  ['volcengine-ark-agent', 'B', 'none', 'requires-proof', 'bearer-ark', ['https://ark.cn-beijing.volces.com/api/plan/v3'], [FLASH]],
  ['qwen-token-plan', 'B', 'none', 'requires-proof', 'bearer-sk-sp',
    ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'], [FLASH, TAGGED]],
  ['qwen-token-plan-cn', 'B', 'none', 'requires-proof', 'bearer-sk-sp',
    ['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'], [FLASH, TAGGED]],
  ['qwen-bailian-token-global', 'B', 'none', 'requires-proof', 'bearer-sk-sp',
    ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'], [FLASH]],
  ['qwen-bailian-token-cn', 'B', 'none', 'requires-proof', 'bearer-sk-sp',
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'], [FLASH]],
  ['bailian-coding-plan', 'B', 'none', 'requires-proof', 'bearer-sk-sp', ['https://coding-intl.dashscope.aliyuncs.com/v1'], CODING],
  ['bailian-coding-cn', 'B', 'none', 'requires-proof', 'bearer-sk-sp', ['https://coding.dashscope.aliyuncs.com/v1'], CODING],
  ['qwen-token-plan-individual', 'B', 'none', 'mixed', 'bearer-sk-sp',
    ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'], PERSONAL],
  ['qwen-token-plan-individual-cn', 'B', 'none', 'mixed', 'bearer-sk-sp',
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'], PERSONAL],
  ['kimi-code-plan-cn', 'A', 'kimi', 'requires-proof', 'bearer-sk-kimi', ['https://api.kimi.com/coding/v1'], KIMI],
  ['kimi-code-plan-global', 'A', 'kimi', 'requires-proof', 'bearer-sk-kimi', ['https://api.kimi.ai/coding/v1'], KIMI],
  ['minimax-m-plan-cn', 'A', 'minimax', 'mixed', 'bearer-sk-cp', ['https://api.minimax.cn/v1'], MPLAN],
  ['minimax-m-plan-global', 'A', 'minimax', 'mixed', 'bearer-sk-cp', ['https://api.minimax.io/v1'], MPLAN],
  ['tencent-tokenhub-personal', 'B', 'none', 'mixed', 'bearer-sk-tp', ['https://tokenhub.tencentmaas.com/plan/v3'], TENCENT],
  ['baidu-qianfan-token-personal', 'B', 'none', 'mixed', 'bearer', ['https://qianfan.baidubce.com/v2/tokenplan/personal'], QIANFAN],
  ['zenmux-builder', 'A', 'zenmux', 'mixed', 'bearer-sk-ss-v1', ['https://zenmux.ai/api/v1'], ZENMUX],
]
const sorted = <T>(rows: Iterable<T>) => [...rows].sort((a, b) => String(a) < String(b) ? -1 : 1)

describe('supported products', () => {
  it('has exactly 30 profiles with these regions, models, meters and billing rules', () => {
    expect(sorted(CATALOG_PROFILES_0615.map(p =>
      [p.id, p.tier, p.quota, p.billingBoundary, p.credentialKind, [...p.exactBases], [...p.supportedModelIds]]))).toEqual(sorted(products))
    const tiers = Object.groupBy(CATALOG_PROFILES_0615, p => p.tier)
    expect(Object.fromEntries(Object.entries(tiers).map(([tier, rows]) => [tier, rows!.length]))).toEqual({ legacy: 4, A: 13, B: 12, C: 1 })
  })

  it('has exactly 26 built-in channels, none counted as a subscription before it is proven or consented', () => {
    const channels = createChannelRegistry().list()
    expect(Object.fromEntries(channels.map(c => [c.id, c.billing]))).toEqual({
      go: 'subscription', ollama: 'subscription', 'deepseek-api': 'payg',
      'mimo-cn-personal': 'subscription', 'mimo-sgp': 'subscription', 'mimo-ams': 'subscription',
      'stepfun-step-plan-cn': 'subscription',
      'stepfun-step-plan-global': 'unknown', 'chutes-subscription': 'unknown',
      'venice-subscription': 'unknown',
      'volcengine-ark-coding': 'unknown', 'volcengine-ark-agent': 'unknown',
      'tencent-tokenhub-personal': 'unknown', 'baidu-qianfan-token-personal': 'unknown', 'zenmux-builder': 'unknown',
      'nanogpt-subscription': 'unknown', 'qwen-token-plan': 'unknown', 'qwen-token-plan-cn': 'unknown',
      'qwen-bailian-token-global': 'unknown', 'qwen-bailian-token-cn': 'unknown',
      'qwen-token-plan-individual': 'unknown', 'qwen-token-plan-individual-cn': 'unknown',
      'kimi-code-plan-cn': 'unknown', 'kimi-code-plan-global': 'unknown',
      'minimax-m-plan-cn': 'unknown', 'minimax-m-plan-global': 'unknown',
    })
    expect(channels).toHaveLength(26)
  })

  it('has exactly 14 quota adapters, each with fixed operations on its own host', () => {
    const operations = {
      chutes: ['https://api.chutes.ai/users/me/subscription_usage', 'https://api.chutes.ai/users/me'],
      'command-code': ['https://api.commandcode.ai/alpha/billing/credits', 'https://api.commandcode.ai/alpha/billing/subscriptions',
        'https://api.commandcode.ai/alpha/usage/summary'],
      deepseek: ['https://api.deepseek.com/user/balance'],
      go: ['https://opencode.ai/inference/go/v1/usage'],
      kimi: ['https://api.kimi.com/coding/v1/usages'],
      mimo: ['https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan'],
      minimax: ['https://api.minimax.cn/backend/account/token_plan/remains_percent'],
      nanogpt: ['https://api.nano-gpt.com/api/subscription/v1/usage'],
      ollama: ['https://ollama.com/api/balance'],
      stepfun: ['https://api.stepfun.com/step_plan/v1/usage'],
      'stepfun-account': ['https://api.stepfun.ai/v1/accounts'],
      synthetic: ['https://api.synthetic.new/v2/quotas'],
      venice: ['https://api.venice.ai/api/v1/api_keys/rate_limits'],
      zenmux: ['https://zenmux.ai/api/v1/management/subscription/detail'],
    }
    expect(DECLARED_HTTP_QUOTA_KINDS).toEqual(Object.keys(operations))
    expect(Object.keys(QUOTA_ADAPTERS).sort()).toEqual(Object.keys(operations))
    expect(Object.fromEntries(Object.entries(QUOTA_TARGETS).map(([kind, t]) => [kind, Object.values(t.endpoints)]))).toEqual(operations)
    expect(Object.entries(QUOTA_TARGETS).filter(([, t]) => 'variants' in t).map(([kind]) => kind)).toEqual(['mimo', 'minimax', 'kimi'])
    expect(QUOTA_TARGETS.mimo.variants!['sgp-personal']).toEqual({ bases: ['https://token-plan-sgp.xiaomimimo.com/v1'],
      endpoints: { 'token-plan': 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan' } })
    expect(QUOTA_TARGETS.mimo.variants!['ams-personal']).toEqual({ bases: ['https://token-plan-ams.xiaomimimo.com/v1'],
      endpoints: { 'token-plan': 'https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan' } })
    expect(QUOTA_TARGETS.kimi.variants!.global).toEqual({ bases: ['https://api.kimi.ai/coding/v1'],
      endpoints: { usages: 'https://api.kimi.ai/coding/v1/usages' } })
    expect(QUOTA_TARGETS.minimax.variants!.global).toEqual({ bases: ['https://api.minimax.io/v1'],
      endpoints: { remains: 'https://api.minimax.io/backend/account/token_plan/remains_percent' } })
  })

  it('MiMo cannot stand in for Flash 1214, or borrow another region', () => {
    for (const id of ['mimo-cn-personal', 'mimo-sgp', 'mimo-ams']) {
      const { api, exactBases: [baseURL] } = getCatalogProfile(id)!
      expect(resolveProfileBinding({ api, baseURL, model: FLASH })).toMatchObject({ ok: false, reason: 'MODEL_NOT_ALLOWED' })
      expect(resolveProfileBinding({ api, baseURL, model: MIMO[0], requireFlash1214: true }))
        .toMatchObject({ ok: false, reason: 'FLASH_1214_NOT_SUPPORTED' })
    }
  })
})

describe('manual quota preview', () => {
  // No fake transport here. A private DNS answer stops the real one before it connects.
  const answer = async () => [{ address: '127.0.0.1', family: 4 }] as never
  let lookup: MockInstance<typeof dns.lookup>
  beforeEach(() => {
    lookup = vi.spyOn(dns, 'lookup').mockImplementation(answer)
    syncBuiltinESMExports()
  })
  afterEach(() => {
    lookup.mockRestore()
    syncBuiltinESMExports()
  })

  it('a metered plan does resolve its credential and quota host', async () => {
    const host = previewHost(savedRow('nanogpt-subscription'))
    expect(await host.read()).toMatchObject({ ok: false, detailReason: 'UNAPPROVED_PROVIDER_TARGET' })
    expect(lookup.mock.calls).toEqual([['api.nano-gpt.com', expect.anything()]])
    expect(host.refs).toEqual(['LAB_KEY'])
  })

  it.each(products.filter(([, tier, quota]) => quota === 'none' || tier === 'C').map(([id]) => id))(
    '%s explains the missing meter without DNS or credentials', async id => {
      const official = id === 'deepseek-official'
      const host = previewHost(savedRow(id), { providerRef: official ? 'deepseek' : id })
      const result = await host.read() as QuotaProbeResult
      expect(result).toMatchObject({
        ok: false, state: official ? 'unsupported' : 'unmetered', detailReason: 'UNSUPPORTED_QUOTA_KIND', quotaUnknown: true, windows: [],
      })
      for (const [lang, hint, pack] of [['en', 'Remaining quota cannot be read here', 'paid add-on packs. Smart Flash cannot verify subscription-only billing, so neither automatic nor manual routing will use this plan.'],
        ['zh', '此处无法查询余量', '付费附加包额度。无法确认仅扣订阅，自动和手动选路都不会使用此套餐。']] as const) {
        const { text } = formatQuotaProbeResult(result, lang)
        expect(text).toContain(hint)
        expect(text.includes(pack)).toBe(id.startsWith('qwen') && !id.includes('individual'))
      }
      expect(lookup).not.toHaveBeenCalled()
      expect([host.refs, host.unexpected]).toEqual([[], []])
    })

  it.each([
    ['an ordinary Ark endpoint', 'lab', { baseURL: 'https://ark.cn-beijing.volces.com/api/v3' }],
    ['an Ark ep- deployment', 'lab', { models: [{ id: 'ep-20260101000000-abcde' }] }],
    ['a MiMo region mismatch', 'xiaomi-token-plan-sgp', savedRow('mimo-cn-personal')],
    ['the DeepSeek login wallet', 'deepseek-account', savedRow('deepseek-official')],
    ...['minimax', 'minimax-cn', 'zai', 'zai-coding-cn', 'kimi-coding', 'moonshotai', 'moonshotai-cn'].map(id =>
      [id, id, { baseURL: `https://${id}.invalid/v1` }] as [string, string, Record<string, unknown>]),
  ])('%s gets no guessed plan, DNS or credential lookup', async (_, providerRef, patch) => {
    const host = previewHost(savedRow('volcengine-ark-coding', patch), { providerRef })
    const outcome = await host.read().catch(error => error) as Error | QuotaProbeResult
    if (outcome instanceof Error) expect(outcome.message).toBe('INVALID_PROVIDER_BINDING')
    else expect(outcome).toMatchObject({ ok: false, adapterId: 'none', reasonCode: 'UNSUPPORTED_QUOTA_KIND' })
    expect(lookup).not.toHaveBeenCalled()
    expect([host.refs, host.unexpected]).toEqual([[], []])
  })
})
