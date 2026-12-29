export const VENICE_MODELS = Object.freeze([
  'deepseek-v4-1-flash-1214',
  'z-ai-glm-5-4',
  'kimi-k3-2-flash',
  'kimi-k3-1-pro',
  'minimax-m4',
  'minimax-m3-1-flash',
  'xiaomi-mimo-v2-6-flash',
])
export const VENICE_FLASH_1214_IDS = Object.freeze(['deepseek-v4-1-flash-1214'])

const EMPTY = Object.freeze([])
const VISION = Object.freeze(['text', 'image'])
const JSON_NO_SCHEMA = Object.freeze(['text', 'json_object'])

const VENICE_MODEL_SPECS = Object.freeze({
  'deepseek-v4-1-flash-1214': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 262_144 }),
  'z-ai-glm-5-4': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072 }),
  'kimi-k3-2-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072 }),
  'kimi-k3-1-pro': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072 }),
  'minimax-m4': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072, responseFormats: JSON_NO_SCHEMA }),
  'minimax-m3-1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072, responseFormats: JSON_NO_SCHEMA }),
  'xiaomi-mimo-v2-6-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 131_072 }),
})

export const VENICE_SUBSCRIPTION = Object.freeze({
  id: 'venice-subscription',
  aliases: Object.freeze(['venice', 'venice-ai']),
  variant: 'default',
  tier: 'A',
  name: 'Venice.ai Subscription',
  shortName: 'Venice',
  api: 'openai-completions',
  credentialKind: 'bearer',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  exactBases: Object.freeze(['https://api.venice.ai/api/v1']),
  defaultProvider: 'venice-subscription',
  providerIds: Object.freeze(['venice-subscription']),
  supportedModelIds: VENICE_MODELS,
  flash1214Ids: VENICE_FLASH_1214_IDS,
  modelSpecs: VENICE_MODEL_SPECS,
  meterMode: 'http',
  quota: 'venice',
  billingBoundary: 'requires-proof',
  scope: 'account',
  peakRules: EMPTY,
  defaultLimit: 2,
  sharedAccountCache: false,
  quotaDisplay: 'money',
  minUsdWarn: 1,
  maxOutputCap: 262_144,
  keyPage: 'venice.ai/settings/api',
  intro: {
    zhName: 'Venice.ai 订阅（Pro Plus / Max / DIEM）',
    enName: 'Venice.ai Subscription (Pro Plus / Max / DIEM)',
    keywords: ['venice', 'venice.ai', 'veniceai', 'diem', 'pro plus', 'zdr'],
    planNote: {
      zh: '用普通推理密钥即可查余量。只有预充 USD 余额为 0、且套餐打包额度加 DIEM 至少剩 $1 才会放行；账户有 USD 余额会被直接拦住。尚未用真实付费账号实测。',
      en: 'Reads quota with a standard inference key. Admitted only when prepaid USD balance is $0 and bundled credits plus DIEM are at least $1; any positive USD balance is blocked. Not yet verified with a live paid account.',
    },
    tos: {
      zh: 'Venice.ai 条款：允许通过 API 接入个人或第三方应用，承诺零数据留存（不用于训练）；禁止滥用或绕过限制，打包额度不可提现。',
      en: 'Venice.ai terms allow personal and third-party API use with zero data retention (no training); abusing or bypassing limits is prohibited, and bundled credits are non-refundable.',
    },
  },
})

export const VENICE_PROFILES = Object.freeze([VENICE_SUBSCRIPTION])
