export const FLASH_1214 = 'deepseek-v4.1-flash-1214'
export const BAILIAN_CODING_MODELS = Object.freeze(['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5'])
export const BAILIAN_TOKEN_INDIVIDUAL_MODELS = Object.freeze([
  FLASH_1214, 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813',
  'deepseek-v4-flash-0731', 'qwen4-max', 'qwen4-35b-a3b', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max',
  'qwen3.7-plus', 'qwen3.6-flash', 'glm-5.4', 'glm-5.3', 'glm-5.2', 'auto',
])
export const BAILIAN_EXCLUDED_REINSTATED_IDS = Object.freeze(['qwen-token-plan-individual', 'qwen-token-plan-individual-cn'])
export const BAILIAN_TEAM_PROVIDER_IDS = Object.freeze(['qwen-token-plan', 'qwen-token-plan-cn', 'qwen-bailian-token-global', 'qwen-bailian-token-cn'])
const TEAM_IDS = new Set(BAILIAN_TEAM_PROVIDER_IDS)

const PEAK_STD = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])])
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]))
const VISION = Object.freeze(['text', 'image'])
const BAILIAN_TOKEN_INDIV_SPECS = Object.freeze({
  [FLASH_1214]: Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 384_000 }),
  'qwen4-max': Object.freeze({ input: VISION }),
  'qwen4-35b-a3b': Object.freeze({ input: VISION }),
  'glm-5.4': Object.freeze({ input: VISION }),
})

// Coding Plan hard-stops with no add-on packs, yet forbids non-interactive API/gateway automation;
// keeping `requires-proof` + `interactiveOnly: true` prevents silent gateway admission.
const CODING_COMMON = {
  credentialKind: 'bearer-sk-sp', enrollment: 'opt-in', allowBuiltinBare: false,
  quota: 'none', billingBoundary: 'requires-proof', overageWarning: 'interactive-coding-tools-only',
  supportsDeveloperRole: false, interactiveOnly: true, paidAddonPacks: false,
  scope: 'account', supportedModelIds: BAILIAN_CODING_MODELS, flash1214Ids: EMPTY,
}
const TOKEN_INDIV_COMMON = {
  credentialKind: 'bearer-sk-sp', enrollment: 'opt-in', allowBuiltinBare: true,
  quota: 'none', billingBoundary: 'mixed',
  overageConsent: 'bailian-personal-plan', overageWarning: 'bailian-personal-unmetered',
  quotaErrorCodes: Object.freeze(['insufficient_quota']),
  supportsDeveloperRole: false, paidAddonPacks: true,
  scope: 'account', peakRules: PEAK_STD, maxOutputCap: 384_000,
  supportedModelIds: BAILIAN_TOKEN_INDIVIDUAL_MODELS, flash1214Ids: [FLASH_1214],
  modelSpecs: BAILIAN_TOKEN_INDIV_SPECS,
}
const TOKEN_INDIV_TOS = {
  zh: '阿里云百炼说明：支持在 DeepSeek Harness 等编程工具中使用；个人版不转按量付费，但请勿用于违规分发或非授权后端。',
  en: 'Alibaba Bailian: supported in DeepSeek Harness and coding tools; personal plan does not bill pay-as-you-go, and must not be redistributed or used as an unauthorized backend.',
}

function def(spec) {
  return Object.freeze({
    api: 'openai-completions', meterMode: 'none', quotaDisplay: 'none', defaultLimit: 2, sharedAccountCache: false,
    ...spec, defaultProvider: spec.defaultProvider ?? spec.id,
    aliases: Object.freeze([...(spec.aliases ?? EMPTY)]), exactBases: Object.freeze([...spec.exactBases]),
    providerIds: Object.freeze([...(spec.providerIds ?? [spec.id])]),
    supportedModelIds: Object.freeze([...spec.supportedModelIds]),
    flash1214Ids: Object.freeze([...(spec.flash1214Ids ?? EMPTY)]),
    peakRules: spec.peakRules ? Object.freeze(spec.peakRules.map(w => Object.freeze([...w]))) : EMPTY,
  })
}

export const BAILIAN_PROFILES_0618 = Object.freeze([
  def({ id: 'bailian-coding-plan', aliases: ['bailian-coding-global'], variant: 'intl', tier: 'B',
    name: 'Bailian Coding Plan Global', shortName: 'Bailian', exactBases: ['https://coding-intl.dashscope.aliyuncs.com/v1'],
    keyPage: 'modelstudio.console.alibabacloud.com/ap-southeast-1/subscription/coding-plan', ...CODING_COMMON }),
  def({ id: 'bailian-coding-cn', variant: 'cn', tier: 'B', name: 'Bailian Coding Plan CN', shortName: 'Bailian CN',
    exactBases: ['https://coding.dashscope.aliyuncs.com/v1'],
    keyPage: 'bailian.console.aliyun.com/cn-beijing/subscription/coding-plan', ...CODING_COMMON }),
  def({ id: 'qwen-token-plan-individual', variant: 'intl-individual', tier: 'B',
    name: 'Qwen Token Plan Individual', shortName: 'Qwen Indiv',
    exactBases: ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'],
    keyPage: 'modelstudio.console.alibabacloud.com/subscription/token-plan/personal',
    intro: {
      zhName: '阿里云百炼 Token Plan（国际区个人版）', enName: 'Alibaba Model Studio Token Plan (Global Personal)',
      keywords: ['阿里云', '百炼', '通义', '千问', 'qwen', 'bailian', 'model studio', 'token plan', '个人版', 'aliyun'],
      planNote: {
        zh: '只收 sk-sp- 密钥和国际区 Token Plan 地址。查不到余量，不静默转按量，但买过用量包会自动抵扣。加完后到「管理线路和账号」逐号确认是个人版才启用。尚未用真实账号实测。',
        en: 'Requires a sk-sp- key and a Global Token Plan URL. Quota cannot be read here; it never silently falls back to pay-as-you-go, though purchased add-on packs auto-deduct. Confirm each account as Personal in Manage routes & accounts before use. Not yet verified with a live account.',
      },
      tos: TOKEN_INDIV_TOS,
    },
    ...TOKEN_INDIV_COMMON }),
  def({ id: 'qwen-token-plan-individual-cn', variant: 'cn-individual', tier: 'B',
    name: 'Qwen Token Plan Individual CN', shortName: 'Qwen Indiv CN',
    exactBases: ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'],
    keyPage: 'bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal',
    intro: {
      zhName: '阿里云百炼 Token Plan（中国区个人版）', enName: 'Alibaba Bailian Token Plan (CN Personal)',
      keywords: ['阿里云', '百炼', '通义', '千问', 'qwen', 'bailian', 'token plan', '个人版', 'aliyun'],
      planNote: {
        zh: '只收 sk-sp- 密钥和中国区 Token Plan 地址。查不到余量，不静默转按量，但买过用量包会自动抵扣。加完后到「管理线路和账号」逐号确认是个人版才启用。尚未用真实账号实测。',
        en: 'Requires a sk-sp- key and a CN Token Plan URL. Quota cannot be read here; it never silently falls back to pay-as-you-go, though purchased add-on packs auto-deduct. Confirm each account as Personal in Manage routes & accounts before use. Not yet verified with a live account.',
      },
      tos: TOKEN_INDIV_TOS,
    },
    ...TOKEN_INDIV_COMMON }),
])

const BY_ID = Object.create(null), BY_BASE = Object.create(null)
const BY_DEFAULT_PROVIDER = Object.create(null), RESERVED_OWNER = Object.create(null)
for (const p of BAILIAN_PROFILES_0618) {
  BY_ID[p.id] = p
  for (const alias of p.aliases) BY_ID[alias] = p
  for (const base of p.exactBases) (BY_BASE[base] ??= []).push(p)
  BY_DEFAULT_PROVIDER[p.defaultProvider.toLowerCase()] = p
  for (const key of [p.id, ...p.aliases, ...p.providerIds]) RESERVED_OWNER[key.toLowerCase()] = p.id
}
for (const base of Object.keys(BY_BASE)) Object.freeze(BY_BASE[base])
Object.freeze(BY_ID); Object.freeze(BY_BASE); Object.freeze(BY_DEFAULT_PROVIDER); Object.freeze(RESERVED_OWNER)

export const isBailianCredential = s => typeof s === 'string' && /^[!-~]+$/.test(s) && s.startsWith('sk-sp-') && s.length > 6
export const getBailianProfile = id => (typeof id === 'string' && Object.hasOwn(BY_ID, id) ? BY_ID[id] : undefined)
export const getBailianProfilesByBase = base => {
  const norm = normalizeExactBase(base)
  return norm && Object.hasOwn(BY_BASE, norm) ? BY_BASE[norm] : EMPTY
}

export function normalizeExactBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f%]|(?:^|\/)\.(?:\/|$)/.test(raw)) return undefined
  if (!/^https:\/\/[^/\s\\?#]+(?:\/[^?\s\\#]*)?$/i.test(raw) || /^https:\/\/[^/]*[@:]/i.test(raw) || /(?:\.\.|%2e|%2f|\/\/)/i.test(raw.slice(8))) return undefined
  let url
  try { url = new URL(raw) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.endsWith('.')) return undefined
  return url.origin + (url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname)
}

const extractModels = input => typeof input.model === 'string' && input.model.length > 0 ? [input.model]
  : Array.isArray(input.models) ? input.models.map(m => (typeof m === 'string' ? m : typeof m?.id === 'string' ? m.id : '')).filter(Boolean) : []
const reject = (classification, reason, profile) => Object.freeze({ ok: false, classification, reason, ...(profile ? { profile } : {}) })

export function resolveBailianBinding(input = {}) {
  const rawPid = typeof input.providerId === 'string' ? input.providerId.trim().toLowerCase() : ''
  if (rawPid && TEAM_IDS.has(rawPid)) return reject('rejected', 'PROVIDER_MISMATCH')
  let profile, baseURL, bare = false
  if (input.baseURL !== undefined) {
    baseURL = normalizeExactBase(input.baseURL)
    if (!baseURL) return reject('rejected', 'INVALID_BASE_URL')
    const list = Object.hasOwn(BY_BASE, baseURL) ? BY_BASE[baseURL] : undefined
    if (!list?.length) return reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
    profile = rawPid && Object.hasOwn(RESERVED_OWNER, rawPid) ? list.find(p => p.id === RESERVED_OWNER[rawPid]) : list[0]
    if (!profile) return reject('rejected', 'PROVIDER_MISMATCH', list[0])
  } else {
    profile = rawPid && Object.hasOwn(BY_DEFAULT_PROVIDER, rawPid) ? BY_DEFAULT_PROVIDER[rawPid] : undefined
    if (!profile) {
      const known = rawPid && Object.hasOwn(RESERVED_OWNER, rawPid) ? BY_ID[RESERVED_OWNER[rawPid]] : undefined
      return known ? reject('rejected', 'BARE_NOT_ALLOWED', known) : reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
    }
    if (!profile.allowBuiltinBare) return reject('rejected', 'BARE_NOT_ALLOWED', profile)
    baseURL = profile.exactBases[0]; bare = true
  }
  if (input.api !== profile.api && !(bare && input.api === undefined)) return reject('rejected', 'UNSUPPORTED_API', profile)
  if (Object.hasOwn(input, 'token') && !isBailianCredential(input.token)) return reject('rejected', 'AUTH_INVALID', profile)
  const candidates = extractModels(input)
  const effective = candidates.length ? candidates : (bare && !input.models?.length && input.model === undefined ? [profile.supportedModelIds[0]] : [])
  if (!effective.length) return reject('rejected', 'MODEL_MISSING', profile)
  if (input.requireFlash1214 && !profile.flash1214Ids.length) return reject('rejected', 'FLASH_1214_NOT_SUPPORTED', profile)
  const flashHit = effective.find(m => profile.flash1214Ids.includes(m))
  const model = input.requireFlash1214 ? flashHit : (flashHit ?? effective.find(m => profile.supportedModelIds.includes(m)))
  if (!model) return reject('rejected', 'MODEL_NOT_ALLOWED', profile)
  return Object.freeze({
    ok: true, profile, baseURL, model, bare,
    isFlash1214: profile.flash1214Ids.includes(model),
    classification: profile.billingBoundary === 'mixed' ? 'mixed' : 'unverified',
  })
}

export function canAdmitBailianToGateway(profile, proof, now = Date.now()) {
  if (!profile || profile.interactiveOnly || profile.meterMode === 'none') return false
  if (profile.billingBoundary === 'hard-stop') return true
  return proof?.state === 'active' && proof.spendPolicy === 'subscription-only' && Number.isFinite(proof.validUntil) && proof.validUntil > now
}

export function normalizeUpstreamRoles(messages, options = {}) {
  if (!Array.isArray(messages)) return []
  if (options?.supportsDeveloperRole !== false) return messages.slice()
  return messages.map(m => (m && typeof m === 'object' && m.role === 'developer' ? { ...m, role: 'system' } : m))
}
