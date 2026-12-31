/** Suggestions for the setup dialog only. These never authorize a request, select a model or replace a URL. */
import type { AccountSource } from './account-plan.ts'
import { CUSTOM_ACCOUNT_APIS } from './custom-account.ts'
import { catalogSubscriptionPlanOf, CATALOG_SUBSCRIPTION_PLANS } from './profiles/builtin.ts'
import { matchPlan, optInProduct } from './profiles/resolve.ts'
import { isBailianConsole, matchesProviderQuery, plansForHost, plansForPage } from './profiles/catalog-search.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile, normalizeExactBase, type CatalogProfile } from './profiles/catalog-0615.mjs'
import { BAILIAN_TEAM_PROVIDER_IDS } from './profiles/bailian-profiles.mjs'
import { GLM_KIMI_REJECTED_PAYG_BASES } from './profiles/glm-kimi-profiles.mjs'
import { MINIMAX_REJECTED_PAYG_BASES } from './profiles/minimax-profiles.mjs'
import { STEPFUN_REJECTED_PAYG_BASES } from './profiles/stepfun-profiles.mjs'

const metered = new Set([
  ...GLM_KIMI_REJECTED_PAYG_BASES, ...MINIMAX_REJECTED_PAYG_BASES,
  ...STEPFUN_REJECTED_PAYG_BASES.filter(base => base.endsWith('/v1')),
  'https://tokenhub.tencentmaas.com/v1', 'https://ark.cn-beijing.volces.com/api/v3',
  'https://qianfan.baidubce.com/v2',
])

// A provider may sell a second edition that Smart Flash doesn't list. Counting the catalog rows alone misses Tencent.
export type SharedEdition = 'enterprise' | 'team'
export function sharedEdition(profile?: CatalogProfile): SharedEdition | undefined {
  return profile?.overageConsent === 'tencent-personal-plan' ? 'enterprise'
    : profile?.overageConsent === 'bailian-personal-plan' ? 'team' : undefined
}

// Link catalog aliases (e.g. go / opencode-go) by identity. Only the exact same origin can suggest a different path.
const presets = CATALOG_SUBSCRIPTION_PLANS.flatMap(p => {
  const profile = getCatalogProfile(p.route)
  return profile ? [{ profile, origins: new Set(profile.exactBases.map(base => new URL(base).origin)) }] : []
})

export type PlanLimit = 'coding-cn' | 'coding-intl' | 'coding' | 'coding-path' | 'provider' | 'bailian' | 'team'

const teamIds = new Set<string>(BAILIAN_TEAM_PROVIDER_IDS)

// DSH appends a number when copying an account. This is a hint for the form, never proof of a plan.
export const hasTeamId = (id: string): boolean => teamIds.has(id.toLowerCase().replace(/-\d+$/, ''))
export const teamCopy = (id: string, base: string): boolean => hasTeamId(id) && inspectAddress(base).edition === 'team'
const codingOrigins = new Set(CATALOG_PROFILES_0615.filter(p => p.overageWarning === 'interactive-coding-tools-only')
  .flatMap(p => p.exactBases.map(base => new URL(base).origin)))

/** A host identifies a service. Only an exact endpoint or console page identifies its plan. */
function addressLimit(base: string | undefined, owners?: readonly CatalogProfile[]): PlanLimit | undefined {
  const plan = owners?.length === 1 ? owners[0] : undefined
  if (plan?.overageWarning === 'interactive-coding-tools-only') return plan.variant === 'cn' ? 'coding-cn' : 'coding-intl'
  if (!base) return
  const { origin, pathname } = new URL(base)
  if (codingOrigins.has(origin)) return 'coding-path'
  if (isBailianConsole(origin) && !plan?.overageConsent) return 'bailian'
  if (owners?.some(p => p.overageConsent === 'bailian-personal-plan') &&
      (pathname === '/' || pathname.endsWith('/deepseek-harness'))) return 'bailian'
}

function nameLimit(query: string): PlanLimit | undefined {
  if (/[./\\?#@:]/.test(query)) return
  const id = query.toLowerCase()
  if (teamIds.has(id)) return 'team'
  const profile = getCatalogProfile(id)
  if (profile?.overageWarning === 'interactive-coding-tools-only') return profile.variant === 'cn' ? 'coding-cn' : 'coding-intl'
  const q = id.replace(/[-_\s]+/g, ' ')
  if (/^coding ?plan$/.test(q)) return 'provider'
  if (!/百炼|阿里云|千问|\b(?:bailian|aliyun|alibaba|qwen|dashscope|model studio)\b/.test(q)) return
  if (/团队版|\bteam\b/.test(q)) return 'team'
  if (/编程|\bcoding(?:plan)?\b/.test(q)) return 'coding'
  if (!/个人版|\b(?:token|personal|individual)\b/.test(q)) return 'bailian'
}

export function inspectAddress(raw: string) {
  const base = normalizeExactBase(raw.trim())
  const matches = base ? CATALOG_PROFILES_0615.filter(p => p.exactBases.some(b => b === base)) : []
  const origin = base && new URL(base).origin
  const pages = plansForPage(raw)
  const owners = matches.length ? matches : pages
  const choices = presets.filter(p => owners ? owners.includes(p.profile) : !!origin && p.origins.has(origin))
    .map(p => p.profile)
  const edition = matches.map(sharedEdition).find(Boolean)
  const official = matches.some(p => p.billingBoundary === 'official-only')
  const payg = official || !!base && metered.has(base) || origin === 'https://dashscope.aliyuncs.com'
  const page = !!pages || !!origin && isBailianConsole(origin)
  return { base, matches, choices, payg, official, edition, page, shared: !!edition || matches.length > 1,
    limit: addressLimit(base, owners) }
}

const recognizedPlan = (s: AccountSource): boolean => {
  if (s.subscription) return true
  const native = !s.profile.baseURL && !s.profile.api ? getCatalogProfile(s.route) : undefined
  const product = native?.defaultProvider === s.route ? native : optInProduct(s.route, s.profile)
  return !!product && catalogSubscriptionPlanOf(product.id)?.joinable === true
}

/** Only roots of known public sites can be shown as older DSH destinations.
 * These are never new endpoints or aliases of the matching plan. */
export function catalogSiteRoot(value: unknown): string | undefined {
  const base = normalizeExactBase(value)
  if (base && new URL(base).origin === base && plansForPage(base)) return base
}

/** A switch from a saved web root must be explicit, unambiguous and available in this dialog. */
export function websitePreset(base: string, sources: readonly AccountSource[]) {
  const root = catalogSiteRoot(base)
  const owners = root && plansForPage(root)
  const plan = owners && owners.length === 1 ? owners[0] : undefined
  if (plan && sources.some(s => s.first && s.subscription && s.route === plan.defaultProvider)) return plan
}

function sameDestination(models: unknown, base: string, api: string): boolean {
  return !Array.isArray(models) || models.every(m =>
    (m?.baseURL === undefined || normalizeExactBase(m.baseURL) === base) &&
    (m?.api === undefined || m.api === api))
}

function storedAtRoot(source: AccountSource, origin: string): boolean {
  const { baseURL, api, models } = source.profile
  return !source.first && !source.subscription && normalizeExactBase(baseURL) === origin &&
    typeof api === 'string' && CUSTOM_ACCOUNT_APIS.includes(api) && Array.isArray(models) &&
    models.some(m => typeof m?.id === 'string' && m.id.trim()) && sameDestination(models, origin, api)
}

function matchesDestination(source: AccountSource, product: CatalogProfile, base?: string): boolean {
  if (source.first) return product.defaultProvider === source.route
  const match = matchPlan(source.route, source.profile, product)
  if (!match || !base) return !!match
  return match.baseURL === base && sameDestination(source.profile.models, base, product.api)
}

export function filterAccountSources(sources: readonly AccountSource[], subscriptions: boolean | undefined, route: string, search: string) {
  const q = search.trim()
  if (!q) return { byHost: false, matches: sources.filter(s => !subscriptions || s.route === route || recognizedPlan(s)) }
  // A pasted API base narrows the choices. A hostname alone must not select a region.
  const address = inspectAddress(/^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(q) ? 'https://' + q : q)
  const root = address.page && catalogSiteRoot(address.base)
  const base = address.matches.length && !address.payg ? address.base : undefined
  const plans = address.payg ? [] : base ? address.choices : plansForHost(q)
  const limit = address.limit ?? nameLimit(q)
  const matches = sources.filter(s => plans
    ? (root && storedAtRoot(s, root)) || plans.some(plan => matchesDestination(s, plan, base))
    : (limit !== 'team' || !s.first) && matchesProviderQuery(s.route, s.displayName, q))
  if (subscriptions) matches.sort((a, b) => Number(recognizedPlan(b)) - Number(recognizedPlan(a)))
  const savedMismatch = !!plans && !matches.length && sources.some(s =>
    !s.first && plans.some(p => p.defaultProvider.toLowerCase() === s.route.toLowerCase()))
  const hasSavedRoot = !!root && matches.some(s => storedAtRoot(s, root))
  return { byHost: !!plans, matches, savedMismatch, base, payg: address.payg, official: address.official, hasSavedRoot, limit }
}
