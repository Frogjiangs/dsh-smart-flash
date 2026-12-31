export const CHUTES_MODELS = Object.freeze([
  'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE',
  'deepseek-ai/DeepSeek-V3.2-TEE',
])
export const CHUTES_FLASH_1214_IDS = Object.freeze(['deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE'])

const EMPTY = Object.freeze([])
const CHUTES_MODEL_SPECS = Object.freeze({
  'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE': Object.freeze({
    input: Object.freeze(['text', 'image']), contextWindow: 1_048_576, maxTokens: 393_216,
  }),
  'deepseek-ai/DeepSeek-V3.2-TEE': Object.freeze({
    input: Object.freeze(['text']),
  }),
})

export const CHUTES_SUBSCRIPTION = Object.freeze({
  id: 'chutes-subscription',
  aliases: Object.freeze(['chutes', 'chutes-ai']),
  variant: 'default',
  tier: 'A',
  name: 'Chutes Subscription',
  shortName: 'Chutes',
  api: 'openai-completions',
  credentialKind: 'bearer',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  exactBases: Object.freeze(['https://llm.chutes.ai/v1']),
  defaultProvider: 'chutes-subscription',
  providerIds: Object.freeze(['chutes-subscription']),
  supportedModelIds: CHUTES_MODELS,
  flash1214Ids: CHUTES_FLASH_1214_IDS,
  modelSpecs: CHUTES_MODEL_SPECS,
  meterMode: 'http',
  quota: 'chutes',
  billingBoundary: 'requires-proof',
  scope: 'account',
  peakRules: EMPTY,
  defaultLimit: 2,
  sharedAccountCache: false,
  quotaDisplay: 'windows',
  keyPage: 'chutes.ai/account/access/',
  intro: {
    zhName: 'Chutes 订阅', enName: 'Chutes Subscription',
    keywords: ['chutes ai', 'chutesai', '降落伞', 'jiangluosan'],
    planNote: {
      zh: '仅适用于已有订阅。Smart Flash 要求账户显示月费至少 10 美元、预充余额为 0、未开后付费，且密钥能读账户信息。新订阅是否开放尚未核实。不要为接入充值。',
      en: 'Existing subscriptions only. Smart Flash requires a reported monthly fee of at least $10, a $0 prepaid balance, no invoice billing and account-read access. Availability of new subscriptions is unconfirmed. Do not top up to connect.',
    },
    tos: {
      zh: 'Chutes 条款：订阅只供直接交互和少量 API 调用。禁止用多账号或多订阅绕过限制，也不得共享账号或密钥。',
      en: 'Chutes’ terms: direct, interactive use and low-volume API use only. No multiple accounts or subscriptions to evade limits, and no sharing accounts or keys.',
    },
  },
})

export const CHUTES_PROFILES = Object.freeze([CHUTES_SUBSCRIPTION])
