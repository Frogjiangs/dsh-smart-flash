export const GLM_CODING_PLAN_MODELS = Object.freeze(['glm-5.4', 'glm-5.3', 'glm-5.3-flash'])
// An unlisted ID silently falls back to another model upstream, so only exact IDs match. `k3` and `k3-256k` retire soon.
export const KIMI_CODE_PLAN_MODELS = Object.freeze([
  'k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed', 'k3', 'k3-256k',
])
/** Pay-as-you-go addresses of the same vendors. They never match a plan. */
export const GLM_KIMI_REJECTED_PAYG_BASES = Object.freeze([
  'https://open.bigmodel.cn/api/paas/v4', 'https://api.z.ai/api/paas/v4',
  'https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1',
])
/** Notice text for each `overageWarning` code below. */
export const GLM_KIMI_OVERAGE_NOTICES = Object.freeze({
  'glm-credits-pack-or-overage': Object.freeze({
    en: 'After GLM Coding Plan quota runs out, paid Credits Packs are used automatically and team plans may bill on-demand overage. A standard API key bills the account balance from the first request. None of this can be confirmed online, so neither automatic nor manual routing will use it. The provider limits the plan to its listed tools, and DSH is not listed.',
    zh: 'GLM Coding Plan 额度用尽后会自动扣减加油包，团队版可能转为超额按量付费；误填标准 API Key 会直接扣账户余额。此处无法在线确认，因此自动和手动选路都不会使用它。官方仅允许在其列出的工具中使用此套餐，DSH 不在列。',
  }),
  'kimi-extra-usage-auto-deducted': Object.freeze({
    en: 'If Extra Usage is on, Kimi Code charges that balance automatically after plan quota runs out, with the same key and address. This cannot be confirmed online, so neither automatic nor manual routing will use it. The plan is for personal interactive use only.',
    zh: '若已开启 Extra Usage，Kimi Code 套餐额度用尽后会用同一密钥和地址自动扣减该余额。此处无法在线确认，因此自动和手动选路都不会使用它。此套餐仅限个人交互式使用。',
  }),
})

// Native DSH provider IDs. Their keys and addresses are not checked here, so they never become a plan.
const EXCLUDED_IDS = new Set(['zai', 'zai-coding-cn', 'kimi-coding', 'moonshotai', 'moonshotai-cn'])
const EMPTY = Object.freeze([])
// Weekdays 14:00-18:00 UTC+8 cost twice the off-peak rate, in both regions.
const GLM_PEAK = Object.freeze([Object.freeze([6, 10])])

/** Accepts only `sk-kimi-` keys in printable ASCII. Moonshot platform keys (`sk-`) are rejected. */
export function isValidKimiCodeKey(secret) {
  return typeof secret === 'string' && /^sk-kimi-[!-~]+$/.test(secret)
}
// GLM publishes no key prefix, so a plan key cannot be told apart from a standard (pay-as-you-go) key.
const isPrintable = secret => typeof secret === 'string' && /^[!-~]+$/.test(secret)

const SHARED = {
  api: 'openai-completions', enrollment: 'opt-in', allowBuiltinBare: false, flash1214Ids: EMPTY,
  billingBoundary: 'requires-proof', supportsDeveloperRole: false, interactiveOnly: true,
  scope: 'account', peakRules: EMPTY, defaultLimit: 2, sharedAccountCache: false,
}
const GLM = {
  ...SHARED, tier: 'B', credentialKind: 'bearer', supportedModelIds: GLM_CODING_PLAN_MODELS,
  meterMode: 'none', quota: 'none', quotaDisplay: 'none', overageWarning: 'glm-credits-pack-or-overage', paidAddonPacks: true, peakRules: GLM_PEAK,
}
const KIMI = {
  ...SHARED, tier: 'A', credentialKind: 'bearer-sk-kimi', supportedModelIds: KIMI_CODE_PLAN_MODELS,
  meterMode: 'http', quota: 'kimi', quotaDisplay: 'windows', overageWarning: 'kimi-extra-usage-auto-deducted',
}
const KIMI_COPY = {
  planNote: {
    zh: '只能看额度。查不到 Extra Usage 有没有关，套餐里也没有 Flash 1214，所以不会用它跑对话。',
    en: 'Quota view only. Smart Flash cannot tell whether Extra Usage is off, and the plan has no Flash 1214, so chats never use it.',
  },
  tos: {
    zh: 'Kimi 规则：仅限个人交互式使用，不得用于脚本批量任务，也不得用反向代理与他人共享账号。',
    en: 'Kimi’s rules: personal interactive use only. No scripted batch jobs, and no sharing the account through a reverse proxy.',
  },
}
const def = (family, { id, alias, base, ...rest }) => Object.freeze({
  ...family, ...rest, intro: Object.freeze(rest.intro), id, aliases: Object.freeze([alias]), exactBases: Object.freeze([base]),
  defaultProvider: id, providerIds: Object.freeze([id]),
})

export const GLM_CODING_PLAN_CN = def(GLM, {
  id: 'glm-coding-plan-cn', alias: 'glm-coding-cn', variant: 'cn', name: 'GLM Coding Plan CN', shortName: 'GLM CN',
  base: 'https://open.bigmodel.cn/api/coding/paas/v4', keyPage: 'bigmodel.cn/coding-plan/personal/overview',
})
export const GLM_CODING_PLAN_GLOBAL = def(GLM, {
  id: 'glm-coding-plan-global', alias: 'glm-coding-global', variant: 'global', name: 'GLM Coding Plan Global', shortName: 'GLM',
  base: 'https://api.z.ai/api/coding/paas/v4', keyPage: 'docs.z.ai/devpack/notice/api-key-management',
})
export const KIMI_CODE_PLAN_CN = def(KIMI, {
  id: 'kimi-code-plan-cn', alias: 'kimi-code-cn', variant: 'cn', name: 'Kimi Code Plan CN', shortName: 'Kimi CN',
  base: 'https://api.kimi.com/coding/v1', keyPage: 'www.kimi.com/code/console',
  intro: {
    zhName: 'Kimi Code Plan（中国区，只看额度）', enName: 'Kimi Code Plan CN (quota view only)',
    keywords: ['moonshot', '月之暗面', 'yuezhi', 'kimi code'],
    ...KIMI_COPY,
  },
})
export const KIMI_CODE_PLAN_GLOBAL = def(KIMI, {
  id: 'kimi-code-plan-global', alias: 'kimi-code-global', variant: 'global', name: 'Kimi Code Plan Global', shortName: 'Kimi',
  base: 'https://api.kimi.ai/coding/v1', keyPage: 'www.kimi.ai/code/console',
  intro: {
    zhName: 'Kimi Code Plan（国际区，只看额度）', enName: 'Kimi Code Plan Global (quota view only)',
    keywords: ['moonshot', '月之暗面', 'yuezhi', 'kimi code', '国际区'],
    ...KIMI_COPY,
  },
})
export const GLM_KIMI_PROFILES_0619 = Object.freeze([
  GLM_CODING_PLAN_CN, GLM_CODING_PLAN_GLOBAL, KIMI_CODE_PLAN_CN, KIMI_CODE_PLAN_GLOBAL,
])
/** The profiles to put in the catalog. GLM is held back, because its terms allow only listed tools and DSH is not listed. */
export const KIMI_PROFILES_0619 = Object.freeze([KIMI_CODE_PLAN_CN, KIMI_CODE_PLAN_GLOBAL])

const BY_BASE = new Map(GLM_KIMI_PROFILES_0619.map(p => [p.exactBases[0], p]))
const OWNER = new Map(GLM_KIMI_PROFILES_0619.flatMap(p => [p.id, ...p.aliases].map(id => [id, p])))

function normalizeBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f%]|(?:^|\/)\.(?:\/|$)/.test(raw)) return undefined
  if (!/^https:\/\/[^/\s\\?#]+(?:\/[^?\s\\#]*)?$/i.test(raw)) return undefined
  if (/^https:\/\/[^/]*[@:]/i.test(raw) || /(?:\.\.|\/\/)/.test(raw.slice(8))) return undefined
  try {
    const u = new URL(raw)
    if (u.port || u.hostname.endsWith('.')) return undefined
    return u.origin + (u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname)
  } catch { return undefined }
}

/** Exact address, key and model matcher. Gives the same answers as `resolveProfileBinding` in `catalog-0615.mjs`. */
export function resolveGlmKimiProfileBinding(input = {}) {
  const reject = (classification, reason, profile) =>
    Object.freeze({ ok: false, classification, reason, ...(profile ? { profile } : {}) })
  const pid = typeof input.providerId === 'string' ? input.providerId.trim().toLowerCase() : ''
  if (EXCLUDED_IDS.has(pid)) return reject('payg-or-unknown', 'PROVIDER_MISMATCH')
  const owner = OWNER.get(pid)
  if (input.baseURL === undefined) {
    return owner ? reject('rejected', 'BARE_NOT_ALLOWED', owner) : reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
  }
  const baseURL = normalizeBase(input.baseURL)
  if (!baseURL) return reject('rejected', 'INVALID_BASE_URL')
  const profile = BY_BASE.get(baseURL)
  if (!profile) return reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
  if (owner && owner !== profile) return reject('rejected', 'PROVIDER_MISMATCH', profile)
  if (input.api !== profile.api) return reject('rejected', 'UNSUPPORTED_API', profile)
  const validKey = profile.credentialKind === 'bearer-sk-kimi' ? isValidKimiCodeKey : isPrintable
  if (Object.hasOwn(input, 'token') && !validKey(input.token)) return reject('rejected', 'AUTH_INVALID', profile)
  const models = typeof input.model === 'string' && input.model ? [input.model]
    : Array.isArray(input.models) ? input.models.map(m => typeof m === 'string' ? m : m?.id).filter(m => typeof m === 'string' && m) : []
  if (!models.length) return reject('rejected', 'MODEL_MISSING', profile)
  if (input.requireFlash1214) return reject('rejected', 'FLASH_1214_NOT_SUPPORTED', profile)
  const model = models.find(m => profile.supportedModelIds.includes(m))
  if (!model) return reject('rejected', 'MODEL_NOT_ALLOWED', profile)
  return Object.freeze({ ok: true, profile, baseURL, model, bare: false, isFlash1214: false, classification: 'unverified' })
}
