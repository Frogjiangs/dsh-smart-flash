/**
 * L1 声明式供应商静态档案（唯一允许集中声明厂商标识、端点地址、峰时表、共享缓存与默认上限之处）。
 *
 * 浏览器安全的纯静态不可变数据 + 纯查询函数，供 Host / native.mjs / 浏览器端共用。
 * 任何未知自定义供应商一律不在此列，默认按 `billing: 'payg'` 走六道按量防线（INV-05）。
 */

import { CATALOG_PROFILES_0615, DEFAULT_SESSION_HEADER, getCatalogProfile, type CatalogProfile } from './catalog-0615.mjs'

export type ProfileBillingKind = 'subscription' | 'payg' | 'unknown'
export type ProfileLimitSource = 'official' | 'learned' | 'user' | 'default'
export type ProfileQuotaKind = 'opencode-go' | 'ollama' | 'deepseek' | 'command-code' | 'synthetic' | 'nanogpt' | 'mimo' | 'minimax' | 'kimi' | 'stepfun' | 'stepfun-account' | 'zenmux' | 'chutes' | 'venice' | 'none'
export type BaselineRoute = 'go' | 'ollama' | 'official'
export type PeakWindow = readonly [fromUtcHour: number, toUtcHour: number]

export const DEFAULT_ROUTE_SAFETY = 10_000
export { DEFAULT_SESSION_HEADER }

const publicModelIds = new Set(CATALOG_PROFILES_0615.flatMap(plan => plan.supportedModelIds))
/** The model field may contain user-defined strings. Only publish IDs from the bundled catalog. */
export const knownModelId = (value?: string) => value && publicModelIds.has(value) ? value : undefined

export const GO_PROVIDER = 'opencode-go'
export const GO_FLASH_MODEL = 'deepseek-v4.1-flash'
export const GO_SNAPSHOT = 'deepseek/deepseek-v4.1-flash-1214'
export const GO_ORIGIN = 'https://opencode.ai/inference/go'
export const GO_CHAT_URL = GO_ORIGIN + '/openai/v1'

export const OLLAMA_PROVIDER = 'ollama-cloud'
export const OLLAMA_FLASH_MODEL = 'deepseek-v4.1-flash:1214'
export const OLLAMA_CHAT_URL = 'https://ollama.com/v1'

export const OFFICIAL_BALANCE_ROUTE = 'deepseek-api'
export const DEEPSEEK_PROVIDER = 'deepseek'
export const ACCOUNT_PROVIDER = 'deepseek-account'
export const DEEPSEEK_CHAT_URL = 'https://api.deepseek.com'

export const BASELINE_ROUTES: readonly BaselineRoute[] = Object.freeze(['go', 'ollama', 'official'])
export const CORE_ROUTE_IDS: readonly string[] = Object.freeze(['go', 'ollama'])

export const DEFAULT_BASELINE_LIMITS: Readonly<Record<BaselineRoute, number>> = Object.freeze({
  go: 2,
  ollama: 3,
  official: 1,
})

export const ROUTE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  go: 'OpenCode Go',
  ollama: 'Ollama Cloud',
  'deepseek-api': 'DeepSeek 官方余额',
})

export const ROUTE_SHORT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  go: 'Go',
  ollama: 'Ollama',
  'deepseek-api': '官方',
})

export const ROUTE_DEFAULT_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  go: GO_PROVIDER,
  ollama: OLLAMA_PROVIDER,
  'deepseek-api': DEEPSEEK_PROVIDER,
})

export interface BuiltinProfileDef {
  readonly id: string
  readonly name: string
  readonly shortName: string
  readonly defaultProvider?: string
  readonly match: {
    readonly providerIds?: readonly string[]
    readonly baseURLs?: readonly string[]
    readonly apis?: readonly string[]
    readonly allowBuiltinBare?: boolean
  }
  readonly modelIds: readonly string[]
  readonly approvedBaseURLs: readonly string[]
  readonly quota: ProfileQuotaKind
  readonly enrollment?: CatalogProfile['enrollment']
  readonly overageWarning?: CatalogProfile['overageWarning']
  readonly catalog?: CatalogProfile
  /** False when the endpoint rejects the developer role. */
  readonly supportsDeveloperRole?: boolean
  readonly billing: ProfileBillingKind
  readonly defaultLimit: number
  readonly limitSource: ProfileLimitSource
  readonly safetyLimit: number
  readonly sessionHeader?: string
  readonly snapshotCheck?: 'opencode-go'
  readonly core?: boolean
  /** 同供应商多账号间上游是否 100% 共享 KV 前缀缓存（OpenCode Go 实证 100% 共享，Ollama 0% 隔离）。 */
  readonly sharedAccountCache?: boolean
  /** 工作日 UTC 2× 峰时窗口（左闭右开）；周末全天 1×。 */
  readonly peakHours?: readonly PeakWindow[]
  /** 供应商内置单次最大输出预算。 */
  readonly maxOutputCap?: number
  /** 按美元余额展示时的低额阈值。 */
  readonly minUsdWarn?: number
  /** 面板余量展示模式。 */
  readonly quotaDisplay?: 'windows' | 'money'
  /** 面板「哪里拿密钥」文档短链。 */
  readonly keyPage?: string
  /** 新账号除了密钥还要做的一件事，写在「加账号」里；没做，发出去会被拒绝。 */
  readonly newAccountStep?: string
  /** 加完账号后当场提醒（当额度接口无法校验某个必要控制台开关时，例如 Global 区域）。 */
  readonly postAddNote?: readonly [zh: string, en: string]
  /** 「谁改了线路」提示句中是否沿用短名。 */
  readonly shortInPickedNote?: boolean
}

/** 新开的 OpenCode 工作区只放行放在欧洲和美国的模型，Flash 1214 不在其中（failures.ts `region`）。 */
export const ALLOW_GLOBAL = '到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global'
/** OpenCode Go Teams 默认开着 Use balance，接入前需先关闭。 */
export const GO_TEAMS_BALANCE = '团队版（Go Teams）默认开着 Use balance（超额扣费），先去关掉。'

// Metered plans can be enrolled before they have a reading. A route describes the
// product, while a specific account must pass the live billing check before use.
const optIn = CATALOG_PROFILES_0615.filter(p => p.tier === 'A' || (p.tier === 'B' && (p.flash1214Ids.length || p.overageConsent)))
  .map((p): BuiltinProfileDef => Object.freeze({
    id: p.id, name: p.name, shortName: p.shortName, defaultProvider: p.defaultProvider, catalog: p,
    match: Object.freeze({
      providerIds: Object.freeze([...new Set([...p.providerIds, ...p.aliases])]),
      baseURLs: p.exactBases, apis: Object.freeze([p.api]), allowBuiltinBare: p.allowBuiltinBare,
    }),
    modelIds: p.supportedModelIds, approvedBaseURLs: p.exactBases, enrollment: p.enrollment,
    quota: p.quota === 'go' ? 'opencode-go' : p.quota,
    billing: p.billingBoundary === 'requires-proof' || p.overageConsent ? 'unknown' : 'subscription',
    ...(p.overageWarning ? { overageWarning: p.overageWarning } : {}),
    ...(p.supportsDeveloperRole === undefined ? {} : { supportsDeveloperRole: p.supportsDeveloperRole }),
    defaultLimit: p.defaultLimit, limitSource: 'default', safetyLimit: DEFAULT_ROUTE_SAFETY,
    sharedAccountCache: p.sharedAccountCache, peakHours: p.peakRules, maxOutputCap: p.maxOutputCap,
    ...(p.minUsdWarn === undefined ? {} : { minUsdWarn: p.minUsdWarn }),
    ...(p.quotaDisplay === 'none' ? {} : { quotaDisplay: p.quotaDisplay }), keyPage: p.keyPage,
  }))

export const BUILTIN_PROFILE_DEFS: readonly BuiltinProfileDef[] = Object.freeze([
  Object.freeze({
    id: 'go',
    name: 'OpenCode Go',
    shortName: 'Go',
    defaultProvider: GO_PROVIDER,
    match: Object.freeze({
      providerIds: Object.freeze([GO_PROVIDER]),
      baseURLs: Object.freeze([GO_CHAT_URL]),
      apis: Object.freeze(['openai-completions']),
      allowBuiltinBare: true,
    }),
    modelIds: Object.freeze([GO_FLASH_MODEL]),
    approvedBaseURLs: Object.freeze([GO_CHAT_URL]),
    quota: 'opencode-go',
    billing: 'subscription',
    defaultLimit: 2,
    limitSource: 'default',
    safetyLimit: DEFAULT_ROUTE_SAFETY,
    sessionHeader: DEFAULT_SESSION_HEADER,
    snapshotCheck: 'opencode-go',
    core: true,
    sharedAccountCache: true,
    peakHours: Object.freeze([Object.freeze([1, 4] as const), Object.freeze([6, 10] as const)]),
    maxOutputCap: 384_000,
    quotaDisplay: 'windows',
    keyPage: 'opencode.ai/console',
    newAccountStep: ALLOW_GLOBAL,
    postAddNote: Object.freeze(['用 1214 前先在 Privacy › Regions 选 Global。', 'Before using Flash 1214, select Global under Privacy › Regions.'] as const),
  }),
  Object.freeze({
    id: 'ollama',
    name: 'Ollama Cloud',
    shortName: 'Ollama',
    defaultProvider: OLLAMA_PROVIDER,
    match: Object.freeze({
      providerIds: Object.freeze([OLLAMA_PROVIDER]),
      baseURLs: Object.freeze([OLLAMA_CHAT_URL]),
      apis: Object.freeze(['openai-completions']),
      allowBuiltinBare: false,
    }),
    modelIds: Object.freeze([OLLAMA_FLASH_MODEL]),
    approvedBaseURLs: Object.freeze([OLLAMA_CHAT_URL]),
    quota: 'ollama',
    billing: 'subscription',
    defaultLimit: 3,
    limitSource: 'official',
    safetyLimit: DEFAULT_ROUTE_SAFETY,
    core: true,
    sharedAccountCache: false,
    peakHours: Object.freeze([Object.freeze([12, 18] as const)]),
    minUsdWarn: 1,
    quotaDisplay: 'money',
    keyPage: 'ollama.com/settings/keys',
    shortInPickedNote: true,
  }),
  ...optIn,
  Object.freeze({
    id: OFFICIAL_BALANCE_ROUTE,
    name: 'DeepSeek 官方余额',
    shortName: '官方',
    defaultProvider: DEEPSEEK_PROVIDER,
    match: Object.freeze({
      providerIds: Object.freeze(['deepseek', 'deepseek-official']),
      baseURLs: Object.freeze(['https://api.deepseek.com', 'https://api.deepseek.com/v1']),
      apis: Object.freeze(['openai-completions']),
      allowBuiltinBare: true,
    }),
    modelIds: Object.freeze(['deepseek-flash', 'deepseek-v4.1-flash-1214']),
    approvedBaseURLs: Object.freeze(['https://api.deepseek.com', 'https://api.deepseek.com/v1']),
    quota: 'deepseek',
    billing: 'payg',
    defaultLimit: 4,
    limitSource: 'default',
    safetyLimit: DEFAULT_ROUTE_SAFETY,
    sharedAccountCache: false,
  }),
])

export interface CustomHostRule {
  readonly domain: string
  readonly quota: ProfileQuotaKind
  readonly billing: ProfileBillingKind
  readonly defaultLimit: number
  readonly sessionHeader?: string
  readonly peakHours?: readonly PeakWindow[]
  readonly sharedAccountCache?: boolean
  readonly maxOutputCap?: number
  readonly requiredModelPrefixes?: readonly string[]
  readonly flashAliases?: readonly string[]
  readonly modelPrefixHint?: string
  readonly strictMeter?: boolean
  readonly planErrorHints?: boolean
}

/**
 * 已知支持原生额度查询的订阅主机白名单。
 * 任何不在白名单内的自定义兼容商（DeepInfra / OpenRouter / 火山方舟等）均返回 undefined，
 * 由 channels.ts 默认归类为 `billing: 'payg'`、`quota: 'none'` 并套满 6 道防误扣锁。
 */
export const CUSTOM_HOST_RULES: readonly CustomHostRule[] = Object.freeze([
  Object.freeze({
    domain: 'commandcode.ai',
    quota: 'command-code',
    billing: 'subscription',
    defaultLimit: 2,
    sessionHeader: 'CommandCode-Session-Id',
    peakHours: Object.freeze([Object.freeze([1, 4] as const), Object.freeze([6, 10] as const)]),
    sharedAccountCache: false,
    flashAliases: Object.freeze(['deepseek/deepseek-v4.1-flash']),
    strictMeter: true,
    planErrorHints: true,
  }),
  Object.freeze({
    domain: 'synthetic.new',
    quota: 'synthetic',
    billing: 'subscription',
    defaultLimit: 2,
    sharedAccountCache: false,
    maxOutputCap: 65_536,
    requiredModelPrefixes: Object.freeze(['hf:', 'syn:']),
    flashAliases: Object.freeze(['syn:large:text']),
    modelPrefixHint: 'Synthetic 的模型名必须带 hf: 或 syn: 前缀，请到「设置 → 模型」改为 hf:deepseek-ai/DeepSeek-V4.1-Flash-1214 或 syn:large:text。',
  }),
])

export function matchCustomHost(hostname: string): CustomHostRule | undefined {
  const host = hostname.replace(/\.$/, '').toLowerCase()
  return CUSTOM_HOST_RULES.find(r => host === r.domain || host.endsWith('.' + r.domain))
}

const BY_ID = new Map<string, BuiltinProfileDef>(BUILTIN_PROFILE_DEFS.map(p => [p.id, p]))

/** 额外峰时别名（历史/自定义 quota key，如 `opencode-go`、`command-code`）。 */
const PEAK_BY_KEY: ReadonlyMap<string, readonly PeakWindow[]> = new Map([
  ['go', BY_ID.get('go')!.peakHours!],
  ['opencode-go', BY_ID.get('go')!.peakHours!],
  ['command-code', CUSTOM_HOST_RULES[0]!.peakHours!],
  ['ollama', BY_ID.get('ollama')!.peakHours!],
])

export function peakHoursFor(routeOrQuota: string): readonly PeakWindow[] | undefined {
  return PEAK_BY_KEY.get(routeOrQuota) ?? BY_ID.get(routeOrQuota)?.peakHours
}

export function hasSharedAccountCache(route: string): boolean {
  return BY_ID.get(route)?.sharedAccountCache === true
}

function customHostRule(key: string): CustomHostRule | undefined {
  const trimmed = key.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  const byQuota = CUSTOM_HOST_RULES.find(r => r.quota === lower)
  if (byQuota) return byQuota
  let host = lower
  if (lower.includes('://')) {
    try {
      host = new URL(trimmed).hostname
    } catch {
      return undefined
    }
  }
  return matchCustomHost(host)
}

export function maxOutputCapOf(route: string, quotaOrBaseURL?: string): number | undefined {
  const builtin = BY_ID.get(route)
  if (builtin) return builtin.maxOutputCap
  // A custom account name can also be the name of a different service.
  const upstream = quotaOrBaseURL ? customHostRule(quotaOrBaseURL) : undefined
  return (upstream ?? customHostRule(route))?.maxOutputCap
}

export function minUsdWarnOf(route: string): number | undefined {
  return BY_ID.get(route)?.minUsdWarn
}

export function quotaDisplayModeOf(route: string, hasWindows: boolean): 'windows' | 'money' {
  if (hasWindows) return 'windows'
  return BY_ID.get(route)?.quotaDisplay ?? 'money'
}

export function keyPageOf(route: string): string | undefined {
  return BY_ID.get(route)?.keyPage ?? catalogSubscriptionPlanOf(route)?.keyPage
}

export function newAccountStepOf(route: string): string | undefined {
  return BY_ID.get(route)?.newAccountStep
}

export function postAddNoteOf(route: string): readonly [string, string] | undefined {
  return BY_ID.get(route)?.postAddNote
}

export function usesShortNameInPickedNote(route: string): boolean {
  return BY_ID.get(route)?.shortInPickedNote === true
}

export function isCoreBuiltinRoute(route: string): boolean {
  return BY_ID.get(route)?.core === true
}

export const RUN_LOG_KNOWN_WORDS: readonly string[] = Object.freeze([
  'go',
  'ollama',
  ...optIn.map(p => p.id),
  'command-code',
  'synthetic',
])

export type CoreSubscriptionRoute = 'go' | 'ollama'

export const CORE_SUBSCRIPTION_ROUTES: readonly CoreSubscriptionRoute[] = Object.freeze(['go', 'ollama'])

export const SUBSCRIPTION_PLANS: Readonly<Record<CoreSubscriptionRoute, {
  readonly provider: string
  readonly api: string
  readonly baseURL: string
  readonly model: string
}>> = Object.freeze({
  go: Object.freeze({
    provider: GO_PROVIDER,
    api: 'openai-completions',
    baseURL: GO_CHAT_URL,
    model: GO_FLASH_MODEL,
  }),
  ollama: Object.freeze({
    provider: OLLAMA_PROVIDER,
    api: 'openai-completions',
    baseURL: OLLAMA_CHAT_URL,
    model: OLLAMA_FLASH_MODEL,
  }),
})

export function coreSubscriptionOf(route: string | undefined): CoreSubscriptionRoute | undefined {
  return route === 'go' || route === 'ollama' ? route : undefined
}

export function coreSubscriptionRank(route: string | undefined): number {
  const idx = route ? CORE_SUBSCRIPTION_ROUTES.indexOf(route as CoreSubscriptionRoute) : -1
  return idx >= 0 ? idx : route ? CORE_SUBSCRIPTION_ROUTES.length : CORE_SUBSCRIPTION_ROUTES.length + 1
}

export interface CatalogAddPlan {
  readonly route: string
  readonly provider: string
  readonly name: string
  readonly api: string
  readonly baseURL: string
  readonly model: string
  /** What a first account is written with: Flash once, then the plan's other models. */
  readonly models: readonly {
    readonly id: string
    readonly input?: readonly ('text' | 'image')[]
    readonly contextWindow?: number
    readonly maxTokens?: number
    readonly compat?: Readonly<Record<string, unknown>>
  }[]
  readonly core: boolean
  readonly optIn: boolean
  /** False: found by search and explained, but never used for chats. */
  readonly joinable: boolean
  readonly allowBuiltinBare: boolean
  readonly keyPage?: string
}

function catalogModelEntry(p: CatalogProfile | undefined, id: string, isFlash: boolean) {
  const spec = p?.modelSpecs && Object.hasOwn(p.modelSpecs, id) ? p.modelSpecs[id] : undefined
  const maxTokens = spec?.maxTokens ?? (isFlash ? p?.maxOutputCap : undefined)
  return Object.freeze({
    id,
    ...(spec?.input ? { input: Object.freeze([...spec.input]) } : {}),
    ...(spec?.contextWindow ? { contextWindow: spec.contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(p?.supportsDeveloperRole === false ? { compat: Object.freeze({ supportsDeveloperRole: false }) } : {}),
  })
}

function canJoin(p: CatalogProfile): boolean {
  if (p.enrollment === 'official-only' || p.billingBoundary === 'official-only') return false
  if (!p.defaultProvider || !p.exactBases[0] || !p.supportedModelIds[0]) return false
  if (p.core === true) return true
  if (p.overageConsent) return BY_ID.has(p.id)
  if (p.interactiveOnly === true || p.overageWarning) return false
  if (p.billingBoundary === 'hard-stop') return BY_ID.has(p.id)
  if (p.billingBoundary === 'mixed') {
    try { return matchCustomHost(new URL(p.exactBases[0]).hostname)?.billing === 'subscription' } catch { return false }
  }
  return p.billingBoundary === 'requires-proof' && p.meterMode === 'http' && BY_ID.has(p.id)
}

/** Everything the add dialog offers, read off the plan catalog and nowhere else: Go and Ollama, the plans chats can use,
 * then the ones that are only explained. A new provider needs its catalog entry and nothing here. */
export const CATALOG_SUBSCRIPTION_PLANS: readonly CatalogAddPlan[] = Object.freeze([
  ...CORE_SUBSCRIPTION_ROUTES.map(route => {
    const def = BY_ID.get(route)!, plan = SUBSCRIPTION_PLANS[route], cat = getCatalogProfile(route)
    return Object.freeze({
      route, provider: plan.provider, name: def.name, api: plan.api, baseURL: plan.baseURL, model: plan.model,
      models: Object.freeze([catalogModelEntry(cat, plan.model, true)]),
      core: true, optIn: false, joinable: true, allowBuiltinBare: def.match.allowBuiltinBare === true,
      ...(def.keyPage ? { keyPage: def.keyPage } : {}),
    })
  }),
  ...CATALOG_PROFILES_0615.filter(p => !p.core && p.billingBoundary !== 'official-only' && (canJoin(p) || p.intro)).map(p => {
    const flash = p.flash1214Ids[0], others = p.supportedModelIds.filter(id => !p.flash1214Ids.includes(id))
    return Object.freeze({
      route: p.id, provider: p.defaultProvider, name: p.name, api: p.api, baseURL: p.exactBases[0]!, model: flash ?? others[0]!,
      models: Object.freeze([
        ...(flash ? [catalogModelEntry(p, flash, true)] : []),
        ...others.map(id => catalogModelEntry(p, id, false)),
      ]),
      core: false, optIn: canJoin(p), joinable: canJoin(p), allowBuiltinBare: p.allowBuiltinBare === true,
      ...(p.keyPage ? { keyPage: p.keyPage } : {}),
    })
  }).sort((a, b) => Number(b.joinable) - Number(a.joinable)),
])

/** How many providers chats can use. One that sells two regions counts once: names start with the provider. */
export const SUBSCRIPTION_PROVIDER_COUNT = new Set(CATALOG_SUBSCRIPTION_PLANS.filter(p => p.joinable).map(p => p.name.split(' ')[0])).size

const CATALOG_PLAN_BY_ROUTE = new Map<string, CatalogAddPlan>(CATALOG_SUBSCRIPTION_PLANS.map(p => [p.route, p]))

/** Old bindings may still exist even when no meter or consent can establish subscription-only billing. */
export function isUnverifiablePlan(route?: string): boolean {
  const plan = route && getCatalogProfile(route)
  return !!plan && plan.billingBoundary === 'requires-proof' && plan.quota === 'none' && !plan.overageConsent
}
export const UNVERIFIABLE_PLAN = '这个套餐无法确认只扣订阅额度，Smart Flash 暂不支持接入'

export function catalogSubscriptionPlanOf(route: string | undefined): CatalogAddPlan | undefined {
  return route ? CATALOG_PLAN_BY_ROUTE.get(route) : undefined
}

export function catalogSubscriptionRank(route: string | undefined): number {
  if (!route) return CATALOG_SUBSCRIPTION_PLANS.length + 1
  const idx = CATALOG_SUBSCRIPTION_PLANS.findIndex(p => p.route === route)
  return idx >= 0 ? idx : CATALOG_SUBSCRIPTION_PLANS.length
}
