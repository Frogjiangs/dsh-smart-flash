/**
 * Pure/stateless host provider resolution, effective-profile verification,
 * and timeout helpers extracted from `host-providers.ts` (acyclic DAG).
 */
import { defaultEndpoints, type EndpointConfig, type EndpointPlan } from '../src/endpoints.ts'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, officialProvider, type AccountLine } from './account-line.ts'
import {
  UNSUPPORTED_API_REASON, customBaseURL, isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, isSubscriptionChannel,
  keyNamed, providerName, readProfile, stripTrailingSlashes, unsafeHeaders,
  type AccountModel, type ChannelRegistry, type StoredProviderProfile,
} from './channels.ts'
import { LIVE_PROVIDER, type LiveRoute, type LiveView } from './contracts.ts'
import { asObject } from './files.ts'
import { subscriptionProfile, type Profile, type Target } from './native.mjs'
import { DEEPSEEK_PROVIDER, OFFICIAL_BALANCE_ROUTE } from './profiles/builtin.ts'
import { matchPlan } from './profiles/resolve.ts'
import { waitFor } from './wait-for.ts'

export type Providers = () => Record<string, Profile> | undefined
export type DefaultModel = () => LiveView['defaultModel']
export type ImageLine = { provider: string; model: string }
export type Windows = { key: string; map: Map<string, number>; images: Map<string, ImageLine>; levels: string[][]; output: number }

export const PROVIDERS_NS = 'llm-pi-ai'
export const DEFAULT_MODEL_NS = 'agent-default-model'

export function planForDesktop(registry: ChannelRegistry): EndpointPlan {
  const plan = defaultEndpoints()
  for (const ep of plan.endpoints) {
    if (ep.route === 'official') { ep.enabled = false; continue }
    const ch = registry.get(ep.route)
    if (ch?.defaultProvider) ep.providerRef = ch.defaultProvider
    if (ch) ep.label = ch.name
  }
  const officialCh = registry.get(OFFICIAL_BALANCE_ROUTE)
  if (officialCh && !plan.endpoints.some(e => e.route === OFFICIAL_BALANCE_ROUTE)) {
    plan.groups.push({ id: `${OFFICIAL_BALANCE_ROUTE}-main`, route: OFFICIAL_BALANCE_ROUTE, label: '默认账号', limit: officialCh.defaultLimit })
    plan.endpoints.push({
      id: `${OFFICIAL_BALANCE_ROUTE}-1`, label: officialCh.name, route: OFFICIAL_BALANCE_ROUTE,
      group: `${OFFICIAL_BALANCE_ROUTE}-main`, limit: officialCh.defaultLimit, enabled: false,
      providerRef: officialCh.defaultProvider ?? DEEPSEEK_PROVIDER,
    })
  }
  return plan
}

export const actualRef = (ep: EndpointConfig, registry: ChannelRegistry): string | undefined =>
  ep.providerRef ?? (ep.route === 'official' ? undefined : registry.get(ep.route)?.defaultProvider)

export type EffectiveProfiles = ReadonlyMap<string, StoredProviderProfile>
export type EffectiveCheck = { profiles: EffectiveProfiles | undefined; strict?: boolean }

export function configuredProviders(
  providers: Providers,
  registry: ChannelRegistry,
  fill: ReadonlySet<string> = new Set(),
): { id: string; name: string; route?: LiveRoute; fill?: true }[] {
  const rows = providers() as Record<string, StoredProviderProfile> | undefined
  if (!rows) return []
  return Object.keys(rows).filter(id => id !== LIVE_PROVIDER).sort().map(id => {
    const row = rows[id]
    const profile = row && typeof row === 'object' ? row : {}
    const ch = registry.matchProvider(id, profile)
    const route = ch?.id
    return { id, name: providerName(profile, ch?.name ?? id), ...(route ? { route } : {}), ...(fill.has(id) ? { fill: true as const } : {}) }
  })
}

/** Verify a resolved target against the host's actual effective provider config (including standalone ProviderRow overrides). */
export function effectiveProfileMatches(
  target: Target,
  profile: StoredProviderProfile | undefined,
  registry: ChannelRegistry,
  strictHeaders = true,
): boolean {
  if (!profile || typeof profile !== 'object') return false
  const channel = registry.get(target.route)
  if (!channel) return false
  if (channel.catalog && !matchPlan(target.ref, profile, channel.catalog, target.model)) return false
  const bare = channel.match.allowBuiltinBare === true && target.ref === channel.defaultProvider
  if (strictHeaders && (!keyNamed(profile.apiKeyEnv) || unsafeHeaders(profile.headers))) return false
  const { api, baseURL, models } = profile
  const apis = channel.match.apis ?? ['openai-completions']
  if (api !== undefined ? typeof api !== 'string' || !apis.includes(api) : !bare) return false
  if (baseURL !== undefined) {
    const url = channel.custom ? customBaseURL(baseURL)
      : typeof baseURL === 'string' && baseURL === baseURL.trim() ? stripTrailingSlashes(baseURL) : undefined
    if (url === undefined || url !== target.baseURL || !channel.approvedBaseURLs.includes(url)) return false
  } else if (!bare) return false
  if (models != null) {
    if (!Array.isArray(models)) return false
    if (models.length > 0 && !models.some(m => { const id = asObject(m)?.id; return typeof id === 'string' && id.trim() === target.model })) return false
    if (models.length === 0 && !bare) return false
  } else if (!bare) return false
  return true
}

/** Resolve one endpoint against DSH's `llm-pi-ai` (or login wallet). `lockedOfficial` enforces INV-04.4. */
export function routeProfile(
  providers: Providers,
  ep: EndpointConfig,
  registry: ChannelRegistry,
  account?: AccountLine,
  other?: (profile: Profile, ref: string) => AccountModel | undefined,
  lockedOfficial?: string,
  effective?: EffectiveCheck,
): { profile: Profile | undefined; target: Target } {
  const channel = registry.get(ep.route)
  const provider = actualRef(ep, registry)
  const rows = providers()
  if (provider && registry.driftedCustom?.().has(provider)) throw Error('UNAPPROVED_PROVIDER_TARGET')
  if (provider && (!channel || channel.custom) && ep.route !== 'official') {
    if (rows && !Object.hasOwn(rows, provider)) throw Error('PROVIDER_REMOVED')
  }
  if (ep.route === 'official' || !isLiveRouteId(ep.route) || !isAllowedChannel(channel) || !provider || provider === LIVE_PROVIDER || !ep.enabled) {
    throw Error('SUBSCRIPTION_ONLY')
  }
  if (other && !isSubscriptionChannel(channel)) throw Error('MODEL_ABSENT')
  if (isOfficialBalanceRoute(ep.route) && lockedOfficial && lockedOfficial !== ACCOUNT_PROVIDER && lockedOfficial !== provider) {
    throw Error('PROVIDER_NOT_CONFIGURED')
  }
  if (isOfficialBalanceRoute(ep.route) && lockedOfficial === ACCOUNT_PROVIDER) {
    if (account && officialProvider(provider, rows, account.ready(), lockedOfficial) === ACCOUNT_PROVIDER) {
      return { profile: undefined, target: { route: ep.route, ref: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL } }
    }
    throw Error(account?.signedIn() ? 'LOGIN_CANNOT_PAY' : 'PROVIDER_NOT_CONFIGURED')
  }
  if (isOfficialBalanceRoute(ep.route) && account) {
    const pick = officialProvider(provider, rows, account.ready(), lockedOfficial)
    if (pick === ACCOUNT_PROVIDER) {
      return { profile: undefined, target: { route: ep.route, ref: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL } }
    }
  }
  const defaultProvider = channel?.defaultProvider
  if (!rows || !Object.hasOwn(rows, provider)) {
    const canLoginPay = isOfficialBalanceRoute(ep.route) && account?.signedIn()
      && Boolean(officialProvider(provider, rows, true, lockedOfficial))
    throw Error(canLoginPay ? 'LOGIN_CANNOT_PAY' : defaultProvider && provider !== defaultProvider ? 'PROVIDER_REMOVED' : 'PROVIDER_NOT_CONFIGURED')
  }
  const profile = rows[provider]!
  if (readProfile(provider, profile, channel!).unsupported) throw Error(UNSUPPORTED_API_REASON)
  const found = other?.(profile, provider)
  if (other && !found) throw Error('MODEL_ABSENT')
  if (!other && channel?.catalog?.flash1214Ids.length === 0) throw Error('MODEL_NOT_CONFIGURED')
  const target = subscriptionProfile(ep.route, provider, profile, registry, found?.id)
  if (!other && channel?.catalog && !channel.catalog.flash1214Ids.includes(target.model)) throw Error('MODEL_NOT_CONFIGURED')
  let used: Profile = profile
  if (effective !== undefined) {
    const live = effective.profiles?.get(provider)
    // DSH owns authentication for bare built-ins on explicit foreground turns. Never use those headers for
    // replay or background reads, and never allow them to override an endpoint with a configured address.
    const bare = channel?.match.allowBuiltinBare && channel.defaultProvider === provider && !live?.baseURL && !live?.api
    if (live && unsafeHeaders(live.headers) && (effective.strict || !bare)) throw Error('INVALID_PROVIDER_BINDING')
    if (effective.strict || channel?.catalog?.billingBoundary === 'requires-proof') {
      if (!effectiveProfileMatches(target, live, registry, true)) throw Error('UNAPPROVED_PROVIDER_TARGET')
    } else if (live !== undefined && !effectiveProfileMatches(target, live, registry, false)) {
      throw Error('UNAPPROVED_PROVIDER_TARGET')
    }
    // 单独一行配置盖过了同名供应商：查余量也用真正发请求的那把密钥。没写密钥就当读不到，不拿旧的顶上。
    if (live !== undefined && (live.apiKeyEnv !== profile.apiKeyEnv || unsafeHeaders(live.headers))) {
      used = { ...profile, apiKeyEnv: typeof live.apiKeyEnv === 'string' ? live.apiKeyEnv : '', ...live.headers === undefined ? {} : { headers: live.headers as Record<string, string> } }
    }
  }
  const specCap = channel?.catalog?.modelSpecs && Object.hasOwn(channel.catalog.modelSpecs, target.model)
    ? channel.catalog.modelSpecs[target.model]?.maxTokens : undefined
  const pos = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
  const caps = [pos(found?.maxTokens), pos(specCap)].filter((n): n is number => n !== undefined)
  return { profile: used, target: caps.length ? { ...target, maxTokens: Math.min(...caps) } : target }
}

/** Read live provider dictionary and effective standalone rows directly from a surviving root host context. */
export function readLiveSnapshot(host: {
  settings?: { describe(opts: { redactSecrets: boolean }): unknown }
  llm?: { listConfigurableProviders(): unknown }
} | undefined): { rows?: Record<string, Profile>; effective?: EffectiveProfiles } | undefined {
  if (!host?.settings?.describe || !host?.llm?.listConfigurableProviders) return undefined
  try {
    const sections = host.settings.describe({ redactSecrets: true })
    const raw = host.llm.listConfigurableProviders()
    if (!Array.isArray(sections) || !Array.isArray(raw)) return undefined
    const section = sections.find(row => String(asObject(row)?.ns) === PROVIDERS_NS)
    const rows = asObject(asObject(section)?.value)?.providers as Record<string, Profile> | undefined
    const values = new Map(sections.map(s => { const o = asObject(s); return [String(o?.ns), o?.value] as const }))
    const effective = new Map<string, StoredProviderProfile>()
    for (const item of raw) {
      const e = asObject(item), provider = typeof e?.provider === 'string' ? e.provider : ''
      const settingsNs = typeof e?.settingsNs === 'string' ? e.settingsNs : ''
      const p = e?.settingsPath
      const settingsPath = Array.isArray(p) && p.every((s): s is string => typeof s === 'string') ? p : undefined
      if (!provider) continue
      let profile: unknown = settingsNs && settingsPath ? values.get(settingsNs) : undefined
      if (settingsPath) for (const part of settingsPath) { const o = asObject(profile); profile = o && Object.hasOwn(o, part) ? o[part] : undefined }
      const row = asObject(profile)
      if (!row) effective.delete(provider)
      else effective.set(provider, row)
    }
    return { rows: rows && typeof rows === 'object' ? rows : undefined, effective }
  } catch { return undefined }
}

export async function withTimeoutSignal<T>(ms: number, outer: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController()
  const timer = setTimeout(() => { ac.abort(Object.assign(Error('Timeout'), { name: 'TimeoutError' })) }, ms)
  timer.unref?.()
  const onOuter = outer ? () => { clearTimeout(timer); ac.abort(outer.reason) } : undefined
  if (outer) {
    if (outer.aborted) onOuter!()
    else outer.addEventListener('abort', onOuter!, { once: true })
  }
  try { return await fn(ac.signal) } finally {
    clearTimeout(timer)
    if (outer && onOuter) outer.removeEventListener('abort', onOuter)
  }
}

export async function waitAtMost(ms: number, stop: AbortSignal, work: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const ac = new AbortController()
  await waitFor(Promise.resolve().then(() => work(ac.signal)).catch(() => {}), { ms, signal: stop })
  ac.abort()
}
