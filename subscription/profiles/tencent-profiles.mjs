export const TENCENT_TOKENHUB_MODELS = Object.freeze([
  'deepseek-v4.1-flash-1214',
  'deepseek/deepseek-flash',
  'hy4-flash',
  'glm-5.4',
  'kimi-k3.1-pro',
  'minimax-m4',
  'mimo-v2.6-flash',
  'step-5',
])
export const TENCENT_FLASH_1214_IDS = Object.freeze([
  'deepseek-v4.1-flash-1214',
  'deepseek/deepseek-flash',
])
export const TENCENT_REJECTED_BASES = Object.freeze([
  'https://tokenhub.tencentmaas.com/v1',
  'https://tokenhub-intl.tencentmaas.com/plan/v3',
  'https://tokenhub-intl.tencentmaas.com/v1',
  'https://api.lkeap.cloud.tencent.com/coding/v3',
  'https://tokenhub.tencentmaas.com/plan/anthropic',
])
export const BAIDU_QIANFAN_MODELS = Object.freeze([
  'deepseek-v4.1-flash-1017',
  'deepseek-v4-pro-0813',
  'ernie-5.5-flash-preview',
  'ernie-light-dt-1.0',
  'glm-5.3',
  'glm-5.3-flash',
])

const PEAK_STD = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])])
const EMPTY = Object.freeze([])

/** Accepts ONLY `sk-tp-` TokenHub subscription keys; rejects PAYG and malformed keys. */
export function isValidTencentTokenPlanKey(secret) {
  return typeof secret === 'string' && /^sk-tp-[!-~]+$/.test(secret)
}

/** Human-readable explanation when a user configures an unsupported Tencent TokenHub/Coding URL. */
export function unsupportedTencentUrlReason(baseURL) {
  if (typeof baseURL !== 'string') return undefined
  const norm = baseURL.trim().replace(/\/+$/, '').toLowerCase()
  if (norm === 'https://tokenhub.tencentmaas.com/v1') {
    return '这是腾讯云按量付费地址（/v1），不是套餐地址；请改用 https://tokenhub.tencentmaas.com/plan/v3。'
  }
  if (norm.startsWith('https://tokenhub-intl.tencentmaas.com')) {
    return '暂不支持腾讯云新加坡站，仅支持中国区通用 Token Plan 个人版（https://tokenhub.tencentmaas.com/plan/v3）。'
  }
  if (norm.startsWith('https://api.lkeap.cloud.tencent.com/coding')) {
    return '暂不支持腾讯云 Coding Plan（当前仅列 Auto 模型且不含独立 Flash 1214）。'
  }
  return undefined
}

export const TENCENT_TOKENHUB_PERSONAL = Object.freeze({
  id: 'tencent-tokenhub-personal',
  aliases: Object.freeze(['tencent-tokenhub', 'tokenhub', 'tencent-token-plan']),
  variant: 'cn',
  tier: 'B',
  name: 'Tencent TokenHub Personal',
  shortName: 'TokenHub',
  api: 'openai-completions',
  credentialKind: 'bearer-sk-tp',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  exactBases: Object.freeze(['https://tokenhub.tencentmaas.com/plan/v3']),
  defaultProvider: 'tencent-tokenhub-personal',
  providerIds: Object.freeze(['tencent-tokenhub-personal']),
  supportedModelIds: TENCENT_TOKENHUB_MODELS,
  flash1214Ids: TENCENT_FLASH_1214_IDS,
  meterMode: 'none',
  quota: 'none',
  billingBoundary: 'mixed',
  overageConsent: 'tencent-personal-plan',
  overageWarning: 'tencent-personal-unmetered',
  quotaErrorCodes: Object.freeze(['20097']),
  scope: 'account',
  peakRules: PEAK_STD,
  defaultLimit: 2,
  sharedAccountCache: false,
  quotaDisplay: 'none',
  maxOutputCap: 384_000,
  keyPage: 'console.cloud.tencent.com/tokenhub',
  intro: {
    zhName: '腾讯云 TokenHub 通用 Token Plan（个人版）', enName: 'Tencent TokenHub Personal',
    keywords: ['腾讯云', '腾讯', 'tengxun', 'tengxunyun', 'token plan', '通用', '个人版', 'tencentmaas'],
    planNote: {
      zh: '查不到余量，请到腾讯云控制台看。只支持中国区通用套餐个人版（sk-tp- 开头的密钥）。加完后到「管理线路和账号」确认是个人版，才会用它。',
      en: 'Quota cannot be read here; check the Tencent Cloud console. Only the China general plan, personal edition (sk-tp- key), is supported. Confirm it in Manage routes & accounts. It is not used before that.',
    },
    tos: {
      zh: '腾讯云须知：仅限订阅人本人在 AI 工具里用，严禁账号共享，禁止用于自动化脚本、应用后端或非交互式批量调用。',
      en: 'Tencent Cloud: for the subscriber’s own use in AI tools. No account sharing, automation scripts, app backends or non-interactive batch calls.',
    },
  },
})

// Catalog-only: includes Flash 1017 only (no 1214) and no API-key quota endpoint. Never admitted.
export const BAIDU_QIANFAN_PERSONAL = Object.freeze({
  id: 'baidu-qianfan-token-personal',
  aliases: Object.freeze(['qianfan-token-plan', 'baidu-qianfan']),
  variant: 'cn',
  tier: 'B',
  name: 'Baidu Qianfan Token Plan Personal',
  shortName: 'Qianfan',
  api: 'openai-completions',
  credentialKind: 'bearer',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  exactBases: Object.freeze(['https://qianfan.baidubce.com/v2/tokenplan/personal']),
  defaultProvider: 'baidu-qianfan-token-personal',
  providerIds: Object.freeze(['baidu-qianfan-token-personal']),
  supportedModelIds: BAIDU_QIANFAN_MODELS,
  flash1214Ids: EMPTY,
  meterMode: 'none',
  quota: 'none',
  billingBoundary: 'requires-proof',
  overageWarning: 'qianfan-no-flash-1214',
  interactiveOnly: true,
  scope: 'account',
  peakRules: EMPTY,
  defaultLimit: 2,
  sharedAccountCache: false,
  quotaDisplay: 'none',
  keyPage: 'console.bce.baidu.com/qianfan',
  intro: {
    zhName: '百度千帆 Token Plan 个人版（只作参考）', enName: 'Baidu Qianfan Token Plan Personal (reference only)',
    keywords: ['百度千帆', '百度', '千帆', '文心', 'baiduqianfan', 'wenxin', 'ernie', 'baidubce'],
    planNote: {
      zh: '只作参考。套餐里没有 Flash 1214，也查不到余量，所以不会用它跑对话。',
      en: 'Reference only. The plan has no Flash 1214 and its quota cannot be read, so chats never use it.',
    },
    tos: {
      zh: '千帆说明：个人版只能在兼容的 AI 工具里交互式使用，不可用于自动化脚本、应用后端或非交互式批量调用。',
      en: 'Qianfan says the personal plan is for interactive use in supported AI tools, not for automation scripts, app backends or non-interactive batch calls.',
    },
  },
})

export const TENCENT_QIANFAN_PROFILES = Object.freeze([TENCENT_TOKENHUB_PERSONAL, BAIDU_QIANFAN_PERSONAL])
