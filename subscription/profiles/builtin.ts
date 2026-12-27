/**
 * L1 声明式供应商静态档案（唯一允许集中声明厂商标识、端点地址、峰时表、共享缓存与默认上限之处）。
 *
 * 零外部项目依赖（0 imports），纯静态不可变数据 + 纯查询函数，供 Host / native.mjs / 浏览器端共用。
 * 任何未知自定义供应商一律不在此列，默认按 `billing: 'payg'` 走六道按量防线（INV-05）。
 */

export type ProfileBillingKind = 'subscription' | 'payg' | 'unknown'
export type ProfileLimitSource = 'official' | 'learned' | 'user' | 'default'
export type ProfileQuotaKind = 'opencode-go' | 'ollama' | 'deepseek' | 'command-code' | 'synthetic' | 'none'
export type BaselineRoute = 'go' | 'ollama' | 'official'
export type PeakWindow = readonly [fromUtcHour: number, toUtcHour: number]

export const DEFAULT_ROUTE_SAFETY = 10_000
export const DEFAULT_SESSION_HEADER = 'x-opencode-session'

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
  /** 「谁改了线路」提示句中是否沿用短名。 */
  readonly shortInPickedNote?: boolean
}

/** 新开的 OpenCode 工作区只放行放在欧洲和美国的模型，Flash 1214 不在其中（failures.ts `region`）。 */
export const ALLOW_GLOBAL = '到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global'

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
  Object.freeze({
    id: 'qwen-token-plan',
    name: 'Qwen Token Plan',
    shortName: 'Qwen',
    defaultProvider: 'qwen-token-plan',
    match: Object.freeze({
      providerIds: Object.freeze(['qwen-token-plan', 'qwen-token-plan-individual']),
      baseURLs: Object.freeze(['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1']),
      apis: Object.freeze(['openai-completions']),
      allowBuiltinBare: false,
    }),
    modelIds: Object.freeze(['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash:1214']),
    approvedBaseURLs: Object.freeze(['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1']),
    quota: 'none',
    billing: 'subscription',
    defaultLimit: 2,
    limitSource: 'default',
    safetyLimit: DEFAULT_ROUTE_SAFETY,
    sharedAccountCache: false,
    peakHours: Object.freeze([Object.freeze([1, 4] as const), Object.freeze([6, 10] as const)]),
    maxOutputCap: 384_000,
  }),
  Object.freeze({
    id: 'qwen-token-plan-cn',
    name: 'Qwen Token Plan CN',
    shortName: 'Qwen CN',
    defaultProvider: 'qwen-token-plan-cn',
    match: Object.freeze({
      providerIds: Object.freeze(['qwen-token-plan-cn', 'qwen-token-plan-individual-cn']),
      baseURLs: Object.freeze(['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1']),
      apis: Object.freeze(['openai-completions']),
      allowBuiltinBare: false,
    }),
    modelIds: Object.freeze(['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash:1214']),
    approvedBaseURLs: Object.freeze(['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1']),
    quota: 'none',
    billing: 'subscription',
    defaultLimit: 2,
    limitSource: 'default',
    safetyLimit: DEFAULT_ROUTE_SAFETY,
    sharedAccountCache: false,
    peakHours: Object.freeze([Object.freeze([1, 4] as const), Object.freeze([6, 10] as const)]),
    maxOutputCap: 384_000,
  }),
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
  }),
  Object.freeze({
    domain: 'synthetic.new',
    quota: 'synthetic',
    billing: 'subscription',
    defaultLimit: 2,
    sharedAccountCache: false,
    maxOutputCap: 65_536,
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

function customHostCap(key: string): number | undefined {
  const trimmed = key.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  const byQuota = CUSTOM_HOST_RULES.find(r => r.quota === lower)
  if (byQuota) return byQuota.maxOutputCap
  let host = lower
  if (lower.includes('://')) {
    try {
      host = new URL(trimmed).hostname
    } catch {
      return undefined
    }
  }
  return matchCustomHost(host)?.maxOutputCap
}

export function maxOutputCapOf(route: string, quotaOrBaseURL?: string): number | undefined {
  const builtin = BY_ID.get(route)?.maxOutputCap
  if (builtin !== undefined) return builtin
  const fromRoute = customHostCap(route)
  if (fromRoute !== undefined) return fromRoute
  return quotaOrBaseURL ? customHostCap(quotaOrBaseURL) : undefined
}

export function minUsdWarnOf(route: string): number | undefined {
  return BY_ID.get(route)?.minUsdWarn
}

export function quotaDisplayModeOf(route: string, hasWindows: boolean): 'windows' | 'money' {
  if (hasWindows) return 'windows'
  return BY_ID.get(route)?.quotaDisplay ?? 'money'
}

export function keyPageOf(route: string): string | undefined {
  return BY_ID.get(route)?.keyPage
}

export function newAccountStepOf(route: string): string | undefined {
  return BY_ID.get(route)?.newAccountStep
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
  'qwen-token-plan',
  'qwen-token-plan-cn',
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
