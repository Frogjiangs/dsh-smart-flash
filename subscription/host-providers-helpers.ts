/**
 * Pure/stateless host provider resolution, effective-profile verification,
 * and timeout helpers extracted from `host-providers.ts` (acyclic DAG).
 */
import { defaultEndpoints, type EndpointConfig, type EndpointPlan } from '../src/endpoints.ts'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, officialProvider, type AccountLine } from './account-line.ts'
import { isCatalogUnreadable, materializeBuiltinProvider, materializeBuiltinProviders } from './accounts.ts'
import {
  UNSUPPORTED_API_REASON, customBaseURL, isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, isSubscriptionChannel,
  keyNamed, providerName, providerNamed, readProfile, chatBaseURL, modelBaseMatches, unsafeHeaders,
  type AccountModel, type ChannelRegistry, type StoredProviderProfile,
} from './channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveRoute, type LiveView } from './contracts.ts'
import type { ReferenceCheck } from './account-references.ts'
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

/** Providers served by a standalone DSH settings namespace rather than `llm-pi-ai` (unavailable in "Saved accounts"). */
export function standaloneProviderIds(ctx: { llm?: { listConfigurableProviders?: () => unknown } }): ReadonlySet<string> {
  try {
    const dir = ctx.llm?.listConfigurableProviders?.()
    if (!Array.isArray(dir)) return new Set()
    const piAi = new Set<string>(), other = new Set<string>()
    for (const e of dir as { provider?: unknown; settingsNs?: unknown }[]) {
      if (typeof e?.provider !== 'string' || !e.provider) continue
      if (e.settingsNs === PROVIDERS_NS) piAi.add(e.provider)
      else if (typeof e.settingsNs === 'string' && e.settingsNs) other.add(e.provider)
    }
    for (const id of piAi) other.delete(id)
    return other
  } catch { return new Set() }
}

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

/** Use the same effective credential and model lookup as sending, without checking the credential value. */
export function referenceCheck(providers: Providers, live: EffectiveProfiles | undefined,
    others: (row: Profile, ref: string) => ReadonlyMap<string, AccountModel>,
    resolve: (ep: EndpointConfig, model: string) => unknown): ReferenceCheck {
  const rows = providers()
  return {
    ref: id => (live?.has(id) ? live.get(id) : rows?.[id])?.apiKeyEnv,
    models(id, route) {
      const row = rows?.[id]
      if (!row || !isLiveRouteId(route) || isOfficialBalanceRoute(route)) return []
      const ep = { id, route, providerRef: id, label: '', group: id, enabled: true, limit: 1 }
      return [LIVE_MODEL, ...others(row, id).keys()].filter(model => {
        try { resolve(ep, model); return true } catch { return false }
      })
    },
  }
}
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

/** Only a recheck of an existing consent may look up the owner without a model. It returns no send target.
 * The effective DSH row can override a key. Both rows must identify the same configured plan and address. */
export function consentIdentity(
  ep: EndpointConfig, checking: boolean, resolve: (ep: EndpointConfig, strict: boolean) => { profile: Profile | undefined; target: Target },
  registry: ChannelRegistry, providers: Providers, effective?: (strict: boolean) => EffectiveProfiles | undefined,
): { ref?: string; target: Pick<Target, 'route' | 'ref' | 'baseURL'> } {
  try {
    const { profile, target } = resolve(ep, true)
    return { ref: profile?.apiKeyEnv, target }
  } catch (err) {
    if (!checking || !(err instanceof Error) || (err.message !== 'MODEL_ABSENT' && err.message !== 'MODEL_NOT_CONFIGURED')) throw err
    const channel = registry.get(ep.route), ref = actualRef(ep, registry)
    if (!ep.enabled || !channel?.catalog?.overageConsent || !ref || !providerNamed(ref) || registry.driftedCustom?.().has(ref)) throw err
    const rows = providers(), row = rows && Object.hasOwn(rows, ref) ? rows[ref] : undefined
    const live = effective ? effective(true)?.get(ref) : row
    if (!row || !live || typeof live.apiKeyEnv !== 'string' || !keyNamed(live.apiKeyEnv)) throw err
    const address = (profile: StoredProviderProfile) => {
      const info = readProfile(ref, profile, channel)
      if (info.unsupported || !info.protocol || info.ownHeaders || unsafeHeaders(profile.headers)
        || registry.matchProvider(ref, profile)?.id !== ep.route) throw err
      return info.baseURL
    }
    const baseURL = address(row)
    if (!baseURL || address(live) !== baseURL) throw err
    return { ref: live.apiKeyEnv, target: { route: ep.route, ref, baseURL } }
  }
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
      : typeof baseURL === 'string' && baseURL === baseURL.trim() ? chatBaseURL(baseURL) : undefined
    if (url === undefined || url !== target.baseURL || !channel.approvedBaseURLs.includes(url)) return false
  } else if (!bare) return false
  if (models != null) {
    if (!Array.isArray(models)) return false
    if (models.length > 0 && !models.some(m => { const id = asObject(m)?.id; return typeof id === 'string' && id.trim() === target.model })) return false
    if (models.length === 0 && !bare) return false
    if (channel.core && channel.billing === 'subscription' && !modelBaseMatches(models, target.model, target.baseURL)) return false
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
  if (isCatalogUnreadable(profile)) throw Error('CATALOG_UNREADABLE')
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
    const strict = effective.strict === true || channel?.catalog?.billingBoundary === 'requires-proof'
    if ((strict || live !== undefined) && !effectiveProfileMatches(target, live, registry, strict)) {
      const problem = live && channel && readProfile(provider, live, channel, target.model).addressProblem
      throw Error('UNAPPROVED_PROVIDER_TARGET', { cause: problem })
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

/** Resolve effective standalone/directory rows and warm cache entries, materializing built-in pi-ai defaults read-only. */
export function resolveDirectoryProfiles(
  directory: readonly { provider: string; settingsNs: string; settingsPath?: readonly string[] }[],
  sections: readonly unknown[],
): { effective: Map<string, StoredProviderProfile>; warm: Map<string, { ref: string; url?: string }> } {
  const values = new Map(sections.map(s => { const o = asObject(s); return [String(o?.ns), o?.value] as const }))
  const effective = new Map<string, StoredProviderProfile>(), warm = new Map<string, { ref: string; url?: string }>()
  for (const { provider, settingsNs, settingsPath } of directory) {
    if (!provider) continue
    let profile: unknown = settingsNs && settingsPath ? values.get(settingsNs) : undefined
    if (settingsPath) for (const part of settingsPath) { const o = asObject(profile); profile = o && Object.hasOwn(o, part) ? o[part] : undefined }
    const raw = asObject(profile)
    if (!raw) { effective.delete(provider); warm.delete(provider); continue }
    const row = materializeBuiltinProvider(provider, raw)
    effective.set(provider, row)
    if (typeof row.apiKeyEnv === 'string' && row.apiKeyEnv && !unsafeHeaders(row.headers)) {
      warm.set(provider, { ref: row.apiKeyEnv, ...typeof row.baseURL === 'string' ? { url: row.baseURL } : {} })
    } else warm.delete(provider)
  }
  return { effective, warm }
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
    const rawRows = asObject(asObject(section)?.value)?.providers as Record<string, Profile> | undefined
    const rows = materializeBuiltinProviders(rawRows)
    const directory = raw.map(item => {
      const e = asObject(item), p = e?.settingsPath
      return {
        provider: typeof e?.provider === 'string' ? e.provider : '',
        settingsNs: typeof e?.settingsNs === 'string' ? e.settingsNs : '',
        settingsPath: Array.isArray(p) && p.every((s): s is string => typeof s === 'string') ? p : undefined,
      }
    })
    const { effective } = resolveDirectoryProfiles(directory, sections)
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
