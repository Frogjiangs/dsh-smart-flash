export const MINIMAX_M_PLAN_MODELS = Object.freeze(['DeepSeek-Flash', 'MiniMax-M4', 'MiniMax-M3.1-Flash'])
export const MINIMAX_FLASH_1214_IDS = Object.freeze(['DeepSeek-Flash'])
export const MINIMAX_REJECTED_PAYG_BASES = Object.freeze(['https://api-us.minimax.io/v1', 'https://api-us.minimax.io/anthropic'])
export const MINIMAX_REJECTED_PAYG_MODELS = Object.freeze(['MiniMax-M4-Highspeed'])

const EXCLUDED_PAYG_IDS = new Set(['minimax', 'minimax-cn'])
const PEAK_STD = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])])
const VISION = Object.freeze(['text', 'image'])
const MINIMAX_MODEL_SPECS = Object.freeze({
  'DeepSeek-Flash': Object.freeze({
    input: VISION, contextWindow: 1_000_000, maxTokens: 384_000,
    responseFormats: Object.freeze(['text']), toolChoices: Object.freeze(['auto']), parallelToolCalls: false,
  }),
  'MiniMax-M4': Object.freeze({
    input: VISION, contextWindow: 1_000_000, maxTokens: 262_144,
    responseFormats: Object.freeze(['text', 'json_object']),
  }),
  'MiniMax-M3.1-Flash': Object.freeze({
    input: VISION, contextWindow: 1_000_000, maxTokens: 524_288,
    responseFormats: Object.freeze(['text']), toolChoices: Object.freeze(['auto']), parallelToolCalls: false,
  }),
})

/** Accepts ONLY `sk-cp-` subscription keys with printable ASCII non-space bytes; rejects `sk-api-`. */
export function isValidMiniMaxSubscriptionKey(secret) {
  return typeof secret === 'string' && /^sk-cp-[!-~]+$/.test(secret)
}

const SHARED = {
  api: 'openai-completions', credentialKind: 'bearer-sk-cp', enrollment: 'opt-in', allowBuiltinBare: false,
  supportedModelIds: MINIMAX_M_PLAN_MODELS, flash1214Ids: MINIMAX_FLASH_1214_IDS, modelSpecs: MINIMAX_MODEL_SPECS,
  meterMode: 'http', quota: 'minimax', billingBoundary: 'mixed', overageConsent: 'minimax-credit-pack',
  overageWarning: 'paid-credit-packs-auto-deducted',
  scope: 'account', peakRules: PEAK_STD, defaultLimit: 2, sharedAccountCache: false, quotaDisplay: 'windows', tier: 'A',
}

const COPY = {
  planNote: {
    zh: '要用 sk-cp- 开头的订阅密钥。先在 MiniMax 后台关掉积分包自动扣除，加完后到「管理线路和账号」确认，才会用它。',
    en: 'Needs an sk-cp- subscription key. Turn off automatic credit-pack deduction in MiniMax settings, then confirm in Manage routes & accounts. It is not used before that.',
  },
  tos: {
    zh: 'MiniMax 说明：M Plan 供个人开发者交互式使用，生产环境建议用按量付费。',
    en: 'MiniMax says M Plan is for individual, interactive use and recommends pay-as-you-go for production.',
  },
}

export const MINIMAX_M_PLAN_CN = Object.freeze({
  ...SHARED, id: 'minimax-m-plan-cn', aliases: Object.freeze(['minimax-token-plan-cn']), variant: 'cn',
  name: 'MiniMax M Plan CN', shortName: 'MiniMax CN', exactBases: Object.freeze(['https://api.minimax.cn/v1']),
  defaultProvider: 'minimax-m-plan-cn', providerIds: Object.freeze(['minimax-m-plan-cn']),
  keyPage: 'platform.minimaxi.com/docs/m-plan/other-tools',
  intro: {
    zhName: 'MiniMax M Plan（中国区）', enName: 'MiniMax M Plan CN',
    keywords: ['稀宇', 'xiyu', '迷你麦', 'm plan', 'token plan', '中国区', 'minimaxi'],
    ...COPY,
  },
})

export const MINIMAX_M_PLAN_GLOBAL = Object.freeze({
  ...SHARED, id: 'minimax-m-plan-global', aliases: Object.freeze(['minimax-token-plan-global']), variant: 'global',
  name: 'MiniMax M Plan Global', shortName: 'MiniMax', exactBases: Object.freeze(['https://api.minimax.io/v1']),
  defaultProvider: 'minimax-m-plan-global', providerIds: Object.freeze(['minimax-m-plan-global']),
  keyPage: 'platform.minimax.io/docs/m-plan/intro',
  intro: {
    zhName: 'MiniMax M Plan（国际区）', enName: 'MiniMax M Plan Global',
    keywords: ['稀宇', 'xiyu', '迷你麦', 'm plan', 'minimax io', '国际区'],
    ...COPY,
  },
})

export const MINIMAX_PROFILES_0618 = Object.freeze([MINIMAX_M_PLAN_CN, MINIMAX_M_PLAN_GLOBAL])

const BY_BASE = Object.freeze(Object.assign(Object.create(null), {
  'https://api.minimax.cn/v1': MINIMAX_M_PLAN_CN,
  'https://api.minimax.io/v1': MINIMAX_M_PLAN_GLOBAL,
}))
const OWNER = Object.freeze(Object.assign(Object.create(null), {
  'minimax-m-plan-cn': 'minimax-m-plan-cn', 'minimax-token-plan-cn': 'minimax-m-plan-cn',
  'minimax-m-plan-global': 'minimax-m-plan-global', 'minimax-token-plan-global': 'minimax-m-plan-global',
}))

function normalizeBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f%]|(?:^|\/)\.(?:\/|$)/.test(raw)) return undefined
  if (!/^https:\/\/[^/\s\\?#]+(?:\/[^?\s\\#]*)?$/i.test(raw)) return undefined
  if (/^https:\/\/[^/]*[@:]/i.test(raw) || /(?:\.\.|%2e|%2f|\/\/)/i.test(raw.slice(8))) return undefined
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hostname.endsWith('.')) return undefined
    return u.origin + (u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname)
  } catch { return undefined }
}

/** Exact-URL, credential-prefix, and model matcher mirroring `catalog-0615.mjs` for MiniMax M Plan. */
export function resolveMiniMaxProfileBinding(input = {}) {
  const reject = (classification, reason, profile) =>
    Object.freeze({ ok: false, classification, reason, ...(profile ? { profile } : {}) })
  const pid = typeof input.providerId === 'string' ? input.providerId.trim().toLowerCase() : ''
  if (pid && EXCLUDED_PAYG_IDS.has(pid)) return reject('payg-or-unknown', 'PROVIDER_MISMATCH')
  if (input.baseURL === undefined) {
    return Object.hasOwn(OWNER, pid)
      ? reject('rejected', 'BARE_NOT_ALLOWED', OWNER[pid] === 'minimax-m-plan-cn' ? MINIMAX_M_PLAN_CN : MINIMAX_M_PLAN_GLOBAL)
      : reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
  }
  const baseURL = normalizeBase(input.baseURL)
  if (!baseURL) return reject('rejected', 'INVALID_BASE_URL')
  const profile = Object.hasOwn(BY_BASE, baseURL) ? BY_BASE[baseURL] : undefined
  if (!profile) return reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
  if (pid && Object.hasOwn(OWNER, pid) && OWNER[pid] !== profile.id) return reject('rejected', 'PROVIDER_MISMATCH', profile)
  if (input.api !== profile.api) return reject('rejected', 'UNSUPPORTED_API', profile)
  if (Object.hasOwn(input, 'token') && !isValidMiniMaxSubscriptionKey(input.token)) return reject('rejected', 'AUTH_INVALID', profile)
  const list = typeof input.model === 'string' && input.model ? [input.model]
    : Array.isArray(input.models) ? input.models.map(m => typeof m === 'string' ? m : typeof m?.id === 'string' ? m.id : '').filter(Boolean) : []
  if (!list.length) return reject('rejected', 'MODEL_MISSING', profile)
  const flash = list.find(m => profile.flash1214Ids.includes(m))
  const model = input.requireFlash1214 ? flash : (flash ?? list.find(m => profile.supportedModelIds.includes(m)))
  if (!model) return reject('rejected', 'MODEL_NOT_ALLOWED', profile)
  return Object.freeze({ ok: true, profile, baseURL, model, bare: false, isFlash1214: profile.flash1214Ids.includes(model), classification: 'mixed' })
}
