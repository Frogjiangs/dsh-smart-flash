export const ZENMUX_MODELS = Object.freeze(['deepseek/deepseek-v4.1-flash'])
export const ZENMUX_FLASH_1214_IDS = Object.freeze(['deepseek/deepseek-v4.1-flash'])

const EMPTY = Object.freeze([])
const VISION = Object.freeze(['text', 'image'])
const ZENMUX_MODEL_SPECS = Object.freeze({
  'deepseek/deepseek-v4.1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
})

/** Accepts ONLY `sk-ss-v1-` subscription keys; rejects PAYG (`sk-ai-v1-`) and management (`sk-mg-v1-`) keys. */
export function isValidZenMuxSubscriptionKey(secret) {
  return typeof secret === 'string' && /^sk-ss-v1-[!-~]+$/.test(secret)
}

export const ZENMUX_BUILDER = Object.freeze({
  id: 'zenmux-builder',
  aliases: Object.freeze(['zenmux', 'zenmux-subscription']),
  variant: 'default',
  tier: 'A',
  name: 'ZenMux Builder Plan',
  shortName: 'ZenMux',
  api: 'openai-completions',
  credentialKind: 'bearer-sk-ss-v1',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  exactBases: Object.freeze(['https://zenmux.ai/api/v1']),
  defaultProvider: 'zenmux-builder',
  providerIds: Object.freeze(['zenmux-builder']),
  supportedModelIds: ZENMUX_MODELS,
  flash1214Ids: ZENMUX_FLASH_1214_IDS,
  modelSpecs: ZENMUX_MODEL_SPECS,
  meterMode: 'http',
  quota: 'zenmux',
  quotaCredential: Object.freeze({ kind: 'bearer-sk-mg-v1', optional: true, keyPage: 'zenmux.ai/platform/management', env: 'ZENMUX_MANAGEMENT_KEY' }),
  billingBoundary: 'mixed',
  overageConsent: 'zenmux-extra-usage',
  overageWarning: 'zenmux-extra-usage-unmetered',
  quotaErrorCodes: Object.freeze(['quote_exceeded']),
  scope: 'account',
  peakRules: EMPTY,
  defaultLimit: 2,
  sharedAccountCache: false,
  quotaDisplay: 'windows',
  keyPage: 'zenmux.ai/platform/subscription',
  intro: {
    zhName: 'ZenMux Builder Plan（订阅版）',
    enName: 'ZenMux Builder Plan',
    keywords: ['zenmux', 'builder', 'builder plan', 'zenmux.ai'],
    planNote: {
      zh: '只收 sk-ss-v1- 开头的订阅密钥，不收 sk-ai-v1-（按量）和 sk-mg-v1-（管理密钥）。如需查看 5 小时和 7 天用量，可在账号卡片另填管理密钥。请在控制台关闭 Extra Usage，再逐号确认。Starter 档模型可能轮换，尚未用真实账号实测。',
      en: 'Accepts sk-ss-v1- subscription keys only (rejects sk-ai-v1- PAYG and sk-mg-v1- management keys). Add a separate management key on the account card to see 5-hour and 7-day usage. Turn off Extra Usage and confirm each account. Starter models may rotate; not yet verified with a live account.',
    },
    overageSwitch: {
      zh: 'ZenMux：到 zenmux.ai/platform/subscription，关掉 Extra Usage（Automatic overage switching）。',
      en: 'ZenMux: open zenmux.ai/platform/subscription and turn off Extra Usage (Automatic overage switching).',
    },
    tos: {
      zh: 'ZenMux 条款：仅限个人开发、学习与非商业项目；严禁生产环境、商业产品、多账号轮换与多人共享账号。',
      en: 'ZenMux terms: personal development, learning and non-commercial use only; production, commercial products, multi-account pooling and account sharing are prohibited.',
    },
  },
})

export const ZENMUX_PROFILES = Object.freeze([ZENMUX_BUILDER])
