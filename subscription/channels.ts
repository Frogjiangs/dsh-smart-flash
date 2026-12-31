/**
 * Flash 1214 · 可扩展线路登记表与自动识别（0.5.0 L1 档案驱动）。
 *
 * Pure data + pure functions: zero `node:*` imports, erasable TS syntax only, so the Host,
 * `native.mjs`, `scripts/check-subscription.mjs` and the browser client bundle share one definition.
 */

import { addressHelp, type AddressIssue } from './address-issues.ts'
import {
  ACCOUNT_PROVIDER, BUILTIN_PROFILE_DEFS, DEEPSEEK_CHAT_URL, DEEPSEEK_PROVIDER, DEFAULT_ROUTE_SAFETY,
  GO_CHAT_URL, GO_FLASH_MODEL, GO_ORIGIN, GO_PROVIDER, GO_SNAPSHOT,
  OFFICIAL_BALANCE_ROUTE, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER,
  catalogSubscriptionPlanOf, isUnverifiablePlan, matchCustomHost, UNVERIFIABLE_PLAN,
  type ProfileBillingKind, type ProfileLimitSource, type ProfileQuotaKind,
} from './profiles/builtin.ts'
import { getCatalogProfile, getCatalogProfileByBase } from './profiles/catalog-0615.mjs'
import { matchPlan, optInProduct } from './profiles/resolve.ts'
import { unsupportedTencentUrlReason } from './profiles/tencent-profiles.mjs'
import type { ChannelDescriptor, StoredProviderProfile, DiscoveredChannel } from './quota-dto.ts'
export type { ChannelMatchRule, ChannelDescriptor, StoredProviderProfile, DiscoveryStatus, DiscoveredChannel } from './quota-dto.ts'
import {
  LIVE_CONTEXT_WINDOW, LIVE_MODEL_ID, SUPPORTED_NEW_APIS, UNSUPPORTED_API_REASON,
  addressLike, chatBaseURL, customBaseURL, modelBaseMatches, isSafePublicHttpsUrl, keyNamed, matchFlashModel, modelKey,
  nonEmptyStr, otherModels, providerName, providerNamed, stripTrailingSlashes, unsafeHeaders,
} from './channels-helpers.ts'
import { typedKey } from './secret-shape.ts'
import { addsModels, REFERENCE_IN_USE, repeatedReferences, type ReferenceCheck } from './account-references.ts'

export {
  ACCOUNT_PROVIDER, DEEPSEEK_CHAT_URL, DEEPSEEK_PROVIDER, DEFAULT_ROUTE_SAFETY,
  GO_CHAT_URL, GO_FLASH_MODEL, GO_ORIGIN, GO_PROVIDER, GO_SNAPSHOT,
  OFFICIAL_BALANCE_ROUTE, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER,
  LIVE_MODEL_ID, SUPPORTED_NEW_APIS, UNSUPPORTED_API_REASON,
  chatBaseURL, customBaseURL, isSafePublicHttpsUrl, keyNamed, matchFlashModel, modelBaseMatches, modelKey,
  otherModels, providerName, providerNamed, stripTrailingSlashes, unsafeHeaders,
}
export type { AccountModel, ModelMatch } from './channels-helpers.ts'

export type BillingKind = ProfileBillingKind
export type LimitSource = ProfileLimitSource
export type QuotaKind = ProfileQuotaKind
export const LIVE_PROVIDER_ID = 'smart-flash-live'
export const QUOTA_UNKNOWN = '查不到额度'
export const QUOTA_UNKNOWN_TEXT = `${QUOTA_UNKNOWN}，发出去才知道够不够`
export const CUSTOM_PAYG_UNAVAILABLE = '暂不支持第三方按量计费，无法加入选路。'
export const PLAN_WITHOUT_FLASH = '此套餐不提供 Flash 1214，无法加入选路。'
/** Why a locked custom line cannot join. A known plan without Flash has no route of its own and lands here too. Its locks are the
 * same as for pay-as-you-go, but calling it that would be wrong. */
export const customUnavailable = (channel: Pick<ChannelDescriptor, 'approvedBaseURLs'>): string =>
  getCatalogProfileByBase(channel.approvedBaseURLs[0])?.flash1214Ids.length === 0 ? PLAN_WITHOUT_FLASH : CUSTOM_PAYG_UNAVAILABLE
export const isOfficialBalanceRoute = (route: unknown): route is typeof OFFICIAL_BALANCE_ROUTE => route === OFFICIAL_BALANCE_ROUTE
export const isSubscriptionChannel = (channel: Pick<ChannelDescriptor, 'billing' | 'catalog'> | undefined): boolean =>
  channel?.billing === 'subscription' || channel?.catalog?.billingBoundary === 'requires-proof'
  || channel?.catalog?.overageConsent !== undefined
export function needsPlanKey(channel: ChannelDescriptor | undefined): boolean {
  const cat = channel?.catalog
  return Boolean(channel?.strictMeter || cat?.strictMeter || cat?.overageConsent || cat?.billingBoundary === 'requires-proof'
    || cat?.requireFreshWindows || (cat?.credentialKind && cat.credentialKind !== 'bearer' && cat.credentialKind !== 'bearer-ark'))
}
/** Registered routes include disabled custom accounts so their bindings remain visible. */
export const isAllowedChannel = (channel: Pick<ChannelDescriptor, 'id' | 'billing' | 'custom' | 'catalog'> | undefined): boolean =>
  channel !== undefined && (isSubscriptionChannel(channel) || channel.id === OFFICIAL_BALANCE_ROUTE || channel.custom === true)
/** A quota preview is not a routing option. The host repeats this check on current discovery. */
export function canLinkDiscovered(d: DiscoveredChannel): boolean {
  return !!d.route && d.status !== 'excluded' && !d.bound && d.billing !== 'payg'
    && !isOfficialBalanceRoute(d.route) && !isUnverifiablePlan(d.route) && catalogSubscriptionPlanOf(d.route)?.joinable !== false
}

/** Preserve what the user actually chose, including when another window edits the same DSH provider id. */
export function linkSelection(d: DiscoveredChannel) {
  const expected = { route: d.route, billing: d.billing, ...d.model ? { model: d.model } : {},
    ...d.sharedCredential ? { sharedCredential: true } : {}, ...d.elsewhere ? { elsewhere: true } : {}, ...d.customTarget ? { customTarget: d.customTarget } : {} }
  return { addProvider: d.providerId, expected }
}

/** True when a discovered DSH provider can be linked directly from "Saved accounts" without entering a new key. */
export function isReusableDiscovered(d: DiscoveredChannel): boolean {
  if (!d.route || d.elsewhere || !canLinkDiscovered(d)) return false
  if (!providerNamed(d.providerId) || typedKey(d.providerId) || addressLike(d.providerId)) return false
  const plan = getCatalogProfile(d.route)
  // Link only a supported, metered plan. The host must still prove subscription-only billing before each use.
  if (plan?.billingBoundary === 'requires-proof') {
    return d.status === 'opt-in-required' && catalogSubscriptionPlanOf(plan.id)?.joinable === true
      && plan.meterMode === 'http' && d.quota === plan.quota && !!d.model && plan.flash1214Ids.includes(d.model)
  }
  if (plan && !plan.flash1214Ids.length && (!d.model || !plan.supportedModelIds.includes(d.model))) return false
  return d.billing === 'subscription' || !!plan?.overageConsent
}

const RESERVED_ROUTES: ReadonlySet<string> = new Set(['auto', 'official'])
const ROUTE_ID_RE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const SECRET_PREFIX_RE = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]/i
export const isLiveRouteId = (value: unknown): value is string =>
  typeof value === 'string' && ROUTE_ID_RE.test(value) && !RESERVED_ROUTES.has(value) && !SECRET_PREFIX_RE.test(value)
export const isLivePickValue = (value: unknown): value is string => value === 'auto' || isLiveRouteId(value)

const freezeChannel = (ch: ChannelDescriptor): ChannelDescriptor => Object.freeze({
  ...ch,
  match: Object.freeze({
    ...ch.match,
    ...(ch.match.providerIds ? { providerIds: Object.freeze([...ch.match.providerIds]) } : {}),
    ...(ch.match.baseURLs ? { baseURLs: Object.freeze([...ch.match.baseURLs]) } : {}),
    ...(ch.match.apis ? { apis: Object.freeze([...ch.match.apis]) } : {}),
  }),
  modelIds: Object.freeze([...ch.modelIds]),
  approvedBaseURLs: Object.freeze([...ch.approvedBaseURLs]),
})
/** Built-in channel registry projected from declarative `profiles/builtin.ts`. */
export const BUILTIN_CHANNELS: readonly ChannelDescriptor[] = Object.freeze(BUILTIN_PROFILE_DEFS.map(freezeChannel))

/** A custom route is named after the account. Only an exact catalog address can identify its price sheet. */
export function planGuideRef(channel?: ChannelDescriptor): { guideId?: string } {
  if (!channel?.custom) return {}
  const plan = getCatalogProfileByBase(channel.approvedBaseURLs[0])
  // An empty ID blocks fallback to a coincidentally matching user label.
  return { guideId: plan && channel.billing === 'subscription' && plan.quota === channel.quota ? plan.id : '' }
}

export type CustomPinStore = {
  pins: Map<string, string>
  blocked?: 'read' | 'write'
  fingerprint: (url: string) => string
  save: (pins: ReadonlyMap<string, string>) => boolean
}
export type ChannelRegistry = {
  /** A host may project live billing for a route. Admission still verifies each individual line. */
  readonly attachProof?: (verified: (route: string) => boolean) => void
  /** The browser uses in-memory pins. Only the host supplies persistent storage. */
  readonly attachPins?: (store: CustomPinStore) => void
  readonly resetUnboundPins?: (bindings: Bindings) => void
  /** DSH ids explicitly added by the owner. Only their custom keys are read to redact an error. */
  readonly boundCustom?: () => ReadonlySet<string>
  /** Bound custom DSH provider ids with a changed URL or an unavailable binding record. */
  readonly driftedCustom?: () => ReadonlySet<string>
  readonly pinFailure?: (id: string) => CustomPinStore['blocked']
  /** True only when DSH providers are loaded and confirm none of `refs` is an undrifted known custom subscription. */
  readonly dropUnknown?: (refs?: readonly (string | undefined)[]) => boolean
  readonly list: () => readonly ChannelDescriptor[]
  readonly get: (id: string) => ChannelDescriptor | undefined
  readonly matchProvider: (providerId: string, profile: StoredProviderProfile) => ChannelDescriptor | undefined
  readonly coreIds: () => readonly string[]
}

type Providers = Record<string, StoredProviderProfile>
type Bindings = readonly { route: string; providerRef?: string; baseURL?: string }[]
const builtinIds = new Set(BUILTIN_CHANNELS.flatMap(c => c.match.providerIds ?? []))
const BUILTIN_ROUTE_IDS: ReadonlySet<string> = new Set(BUILTIN_CHANNELS.map(c => c.id))
const reserved = (id: string) => builtinIds.has(id.toLowerCase()) || [LIVE_PROVIDER_ID, ACCOUNT_PROVIDER].includes(id.toLowerCase())
export const isReservedProviderId = (id: string): boolean => reserved(id)

function customProblem(id: string, profile: StoredProviderProfile, url: string | undefined): string | undefined {
  if (!providerNamed(id) || typedKey(id)) return '提供商名称格式不对'
  if (typeof profile.api !== 'string' || !SUPPORTED_NEW_APIS.has(profile.api)) return UNSUPPORTED_API_REASON
  if (!keyNamed(profile.apiKeyEnv)) return '密钥没填或格式不对'
  if (!url) return '请到「设置 → 模型」检查供应商地址'
  if (unsafeHeaders(profile.headers)) return '请检查自定义请求头，不能覆盖身份验证、主机或 Cookie'
  return undefined
}

function freeRoute(id: string, used: ReadonlySet<string>): string {
  let base = id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32)
  if (!isLiveRouteId(base) || reserved(base) || used.has(base)) base = ('p-' + base).slice(0, 32)
  let route = base
  for (let n = 2; used.has(route); n++) {
    const suffix = '-' + n
    route = base.slice(0, 32 - suffix.length) + suffix
  }
  return route
}

export const customRouteId = (id: string): string => freeRoute(id, BUILTIN_ROUTE_IDS)

function registryFingerprint(rows: Providers | undefined, bindings: Bindings): string {
  const bKey = bindings.map(e => `${e.route}\0${e.providerRef ?? ''}\0${e.baseURL ?? ''}`).join('\x1e')
  if (!rows) return bKey
  return `${bKey}\x1d${Object.keys(rows).sort().map(id => {
    const p = rows[id]
    if (!p || typeof p !== 'object') return id
    const h = p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers)
      ? Object.entries(p.headers).map(([k, v]) => `${k}=${typeof v === 'string' ? v : '?'}`).sort().join('&') : String(p.headers ?? '')
    const m = Array.isArray(p.models)
      ? p.models.map(x => x && typeof x === 'object' ? `${String((x as { id?: unknown }).id ?? '')}:${String((x as { name?: unknown }).name ?? '')}` : '').join(',') : ''
    return `${id}|${String(p.api ?? '')}|${String(p.baseURL ?? '')}|${String(p.apiKeyEnv ?? '')}|${String(p.displayName ?? '')}|${String(p.name ?? '')}|${h}|${m}`
  }).join('\x1e')}`
}

const customHostOf = (raw: unknown) => { const u = customBaseURL(raw); return u ? matchCustomHost(new URL(u).hostname.replace(/\.+$/, '').toLowerCase()) : undefined }
/** A route belongs to an address, an endpoint to an explicit DSH id. Pin bound baseURLs so source switches invalidate immediately. */
function customChannels(rows: Providers, bindings: Bindings, store: CustomPinStore) {
  const { pins: before, fingerprint } = store
  const pinned = new Map(before), newlyPinned = new Set<string>()
  const activeKeys = new Set<string>(), boundByProvider = new Map<string, { route: string; key: string; ref: string }>()
  for (const e of bindings) {
    if (!e.providerRef || !isLiveRouteId(e.route) || DEFAULT_REGISTRY.get(e.route)) continue
    const lower = e.providerRef.toLowerCase(), key = `${e.route}\0${lower}`, bu = customBaseURL(e.baseURL)
    activeKeys.add(key); boundByProvider.set(lower, { route: e.route, key, ref: e.providerRef })
    if (!store.blocked && bu && !pinned.has(key)) {
      pinned.set(key, fingerprint(bu))
      newlyPinned.add(e.providerRef)
    }
  }
  for (const k of [...pinned.keys()]) if (!activeKeys.has(k)) pinned.delete(k)
  const routeUrls = (pins: Map<string, string>) => new Map([...pins].map(([k, u]) => [k.slice(0, k.indexOf('\0')), u]))
  let pinnedRouteUrl = routeUrls(pinned)
  const groups = new Map<string, string[]>(), drifted = new Set<string>()
  for (const id of Object.keys(rows).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))) {
    const p = rows[id]
    if (!p || reserved(id) || DEFAULT_REGISTRY.matchProvider(id, p)) continue
    const url = customBaseURL(p.baseURL), b = boundByProvider.get(id.toLowerCase())
    const pin = b ? (pinned.get(b.key) ?? pinnedRouteUrl.get(b.route)) : undefined
    if (b && (store.blocked || (pin !== undefined && (!url || fingerprint(url) !== pin)))) {
      drifted.add(id); drifted.add(b.ref); continue
    }
    if (!url || customProblem(id, p, url) || BUILTIN_CHANNELS.some(c => c.approvedBaseURLs.includes(url))) continue
    const match = matchFlashModel(p.models, undefined, id)
    const rule = customHostOf(url)
    const aliasHit = rule?.flashAliases?.length && Array.isArray(p.models)
      && p.models.some(m => typeof (m as { id?: unknown })?.id === 'string' && rule.flashAliases!.includes(String((m as { id: string }).id).trim()))
    if (match.kind !== 'confirmed' && match.kind !== 'unconfirmed' && !aliasHit) continue
    if (b && !before.has(b.key)) { newlyPinned.add(id); newlyPinned.add(b.ref) }
    if (b && !pinned.has(b.key)) {
      const digest = fingerprint(url)
      pinned.set(b.key, digest)
      pinnedRouteUrl.set(b.route, digest)
    }
    const list = groups.get(url) ?? []; list.push(id); groups.set(url, list)
  }
  let unsaved: Set<string> | undefined
  if (!store.blocked && (pinned.size !== before.size || [...pinned].some(([key, value]) => before.get(key) !== value))) {
    if (store.save(pinned)) store.pins = pinned
    else {
      unsaved = newlyPinned
      for (const id of newlyPinned) drifted.add(id)
      for (const [url, group] of groups) {
        const kept = group.filter(id => !drifted.has(id))
        if (kept.length) groups.set(url, kept)
        else groups.delete(url)
      }
      pinnedRouteUrl = routeUrls(before)
    }
  }
  const used = new Set([...BUILTIN_CHANNELS.map(c => c.id), ...bindings.map(e => e.route)])
  const byId = new Map<string, ChannelDescriptor>(), byProvider = new Map<string, ChannelDescriptor>()
  for (const [url, group] of groups) {
    const saved = bindings.find(e => e.providerRef && group.includes(e.providerRef) && isLiveRouteId(e.route)
      && !DEFAULT_REGISTRY.get(e.route) && !byId.has(e.route) && (!pinnedRouteUrl.has(e.route) || pinnedRouteUrl.get(e.route) === fingerprint(url)))
    const ref = saved?.providerRef ?? group[0]!, id = saved?.route ?? freeRoute(ref, used)
    used.add(id)
    const name = providerName(rows[ref]!, ref), rule = customHostOf(url)
    const channel = freezeChannel({
      custom: true, id, name, shortName: [...name].slice(0, 10).join('').trim(), defaultProvider: ref,
      match: { baseURLs: [url], apis: [...SUPPORTED_NEW_APIS], allowBuiltinBare: false },
      approvedBaseURLs: [url], modelIds: [],
      quota: rule?.quota ?? 'none', billing: rule?.billing ?? 'payg', defaultLimit: rule?.defaultLimit ?? 2,
      limitSource: 'default', safetyLimit: DEFAULT_ROUTE_SAFETY, ...(rule?.sessionHeader ? { sessionHeader: rule.sessionHeader } : {}),
      ...(rule?.requiredModelPrefixes ? { requiredModelPrefixes: rule.requiredModelPrefixes } : {}),
      ...(rule?.flashAliases ? { flashAliases: rule.flashAliases } : {}),
      ...(rule?.modelPrefixHint ? { modelPrefixHint: rule.modelPrefixHint } : {}),
      ...(rule?.strictMeter ? { strictMeter: true } : {}),
      ...(rule?.planErrorHints ? { planErrorHints: true } : {}),
    })
    byId.set(id, channel)
    for (const provider of group) byProvider.set(provider, channel)
  }
  const bound = new Set(bindings.flatMap(e => e.providerRef && byProvider.get(e.providerRef)?.id === e.route ? [e.providerRef] : []))
  return { byId, byProvider, bound, drifted, unsaved }
}

export function createChannelRegistry(readProviders?: () => Providers | undefined, readBindings?: () => Bindings): ChannelRegistry {
  if (readProviders) {
    let proven: ((route: string) => boolean) | undefined
    let pins: CustomPinStore = { pins: new Map(), fingerprint: url => url, save: () => true }
    let last: { fp: string; channels: ReturnType<typeof customChannels> } | undefined
    const current = () => {
      const rows = readProviders(), bindings = readBindings?.() ?? [], fp = registryFingerprint(rows, bindings)
      if (!last || last.fp !== fp) last = { fp, channels: customChannels(rows ?? {}, bindings, pins) }
      return last.channels
    }
    return Object.freeze({
      attachProof(verified: (route: string) => boolean) { proven = verified },
      attachPins(store: CustomPinStore) { pins = store; last = undefined },
      // Only an owner edit removing all affected bindings can reset an unreadable pin file.
      resetUnboundPins(bindings: Bindings) {
        if (!pins.blocked || bindings.some(e => e.providerRef && isLiveRouteId(e.route) && !DEFAULT_REGISTRY.get(e.route))) return
        if (pins.save(new Map())) { pins.pins.clear(); pins.blocked = undefined; last = undefined }
      },
      boundCustom: () => current().bound,
      driftedCustom: () => current().drifted,
      pinFailure: (id: string) => pins.blocked ?? (current().unsaved?.has(id) ? 'write' : undefined),
      dropUnknown(refs: readonly (string | undefined)[] = []) {
        const rows = readProviders(), drifted = rows && Object.keys(rows).some(id => id !== LIVE_PROVIDER_ID) ? current().drifted : undefined
        return !!drifted && !refs.some(id => !!id && !reserved(id) && !drifted.has(id) && Object.hasOwn(rows!, id) && customHostOf(rows![id]?.baseURL)?.billing === 'subscription')
      },
      list: () => [...BUILTIN_CHANNELS, ...current().byId.values()],
      get(id: string) {
        const ch = DEFAULT_REGISTRY.get(id) ?? current().byId.get(id)
        return (ch?.catalog?.billingBoundary === 'requires-proof' || ch?.catalog?.overageConsent !== undefined) && proven?.(id)
          ? Object.freeze({ ...ch, billing: 'subscription' as const }) : ch
      },
      matchProvider(id: string, p: StoredProviderProfile) {
        const builtin = DEFAULT_REGISTRY.matchProvider(id, p)
        if (reserved(id)) return builtin?.match.providerIds?.includes(id.toLowerCase()) ? builtin : undefined
        if (builtin) return builtin
        const cur = current()
        if (cur.drifted.has(id)) return undefined
        const ch = cur.byProvider.get(id)
        return ch && ch.approvedBaseURLs[0] === customBaseURL(p.baseURL) ? ch : undefined
      },
      coreIds: DEFAULT_REGISTRY.coreIds,
    })
  }
  const byId = new Map(BUILTIN_CHANNELS.map(ch => [ch.id, ch]))
  const all = Object.freeze([...byId.values()])
  const core = Object.freeze(all.filter(c => c.core === true).map(c => c.id))
  return Object.freeze({
    list: () => all,
    get: (id: string) => byId.get(id),
    matchProvider(providerId: string, profile: StoredProviderProfile): ChannelDescriptor | undefined {
      const url = typeof profile.baseURL === 'string' && profile.baseURL === profile.baseURL.trim()
        ? stripTrailingSlashes(profile.baseURL) : undefined
      const product = optInProduct(providerId, profile)
      if (product) return byId.get(product.id)
      if (url) for (const ch of all) if (!ch.catalog && ch.match.baseURLs?.includes(url)) return ch
      const lower = providerId.toLowerCase()
      for (const ch of all) {
        if (!ch.catalog && ch.match.providerIds?.some(p => p.toLowerCase() === lower)) {
          if (url && ch.match.baseURLs?.length && !ch.match.baseURLs.includes(url)) continue
          return ch
        }
      }
      return undefined
    },
    coreIds: () => core,
  })
}

export const DEFAULT_REGISTRY: ChannelRegistry = createChannelRegistry()
export const CORE_LIVE_ROUTES: readonly string[] = DEFAULT_REGISTRY.coreIds()

export const channelDisplayName = (route: string, registry: ChannelRegistry = DEFAULT_REGISTRY): string => registry.get(route)?.name ?? route
export const channelShortName = (route: string, registry: ChannelRegistry = DEFAULT_REGISTRY): string =>
  registry.get(route)?.shortName ?? [...route].slice(0, 10).join('')

const ADDRESS_FORM = '请在「设置 → 模型」核对供应商地址。https 和域名用小写，省略默认端口，末尾最多保留一个斜杠。'
const knownSubscriptionBase = (url: string | undefined) => !!url && BUILTIN_CHANNELS.some(c =>
  c.billing === 'subscription' && c.approvedBaseURLs.includes(url))

/** A configured provider held against its channel: single judgment shared by sending and discovery. */
export function readProfile(id: string, profile: StoredProviderProfile, channel: ChannelDescriptor, selected?: string) {
  const { api, baseURL, headers } = profile
  const url = channel.custom ? customBaseURL(baseURL)
    : typeof baseURL === 'string' && baseURL === baseURL.trim() ? chatBaseURL(baseURL) : undefined
  const bare = channel.match.allowBuiltinBare === true && id === channel.defaultProvider && !api && !baseURL
  const approved = bare ? channel.approvedBaseURLs[0] : url && channel.approvedBaseURLs.includes(url) ? url : undefined
  const model = matchFlashModel(profile.models, channel, id)
  const normalized = !approved && channel.billing === 'subscription' ? customBaseURL(baseURL) : undefined
  let addressProblem: AddressIssue | undefined
  if (normalized && channel.approvedBaseURLs.includes(normalized)) {
    addressProblem = typeof baseURL === 'string' && /\/{2,}$/.test(baseURL) && baseURL.replace(/\/+$/, '') === normalized
      ? 'SUBSCRIPTION_TRAILING_SLASH' : 'SUBSCRIPTION_URL_FORMAT'
  } else if (approved && channel.core && channel.billing === 'subscription'
    && !modelBaseMatches(profile.models, selected ?? (model.kind === 'confirmed' ? model.model : undefined), approved)) {
    addressProblem = 'SUBSCRIPTION_MODEL_URL'
  }
  const addressIssue = addressProblem ? addressHelp(addressProblem) : knownSubscriptionBase(normalized) ? ADDRESS_FORM : undefined
  return {
    ownHeaders: channel.custom ? unsafeHeaders(headers) : !!headers && Object.keys(headers).length > 0,
    model, addressIssue, addressProblem,
    unsupported: channel.core !== true && typeof api === 'string' && !SUPPORTED_NEW_APIS.has(api),
    protocol: bare || (typeof api === 'string' && (channel.match.apis ?? ['openai-completions']).includes(api)),
    baseURL: addressIssue ? undefined : approved,
  }
}

/** Scan DSH `llm-pi-ai.providers` for built-in subscription channels and opt-in custom channels. */
export function discoverChannels(
  providers: Record<string, StoredProviderProfile> | undefined,
  registry: ChannelRegistry = DEFAULT_REGISTRY,
  options: { references?: ReferenceCheck; boundProviders?: ReadonlyMap<string, { route: string; enabled: boolean }>; customFingerprint?: CustomPinStore['fingerprint'] } = {},
): DiscoveredChannel[] {
  if (!providers || typeof providers !== 'object') return []
  const out: DiscoveredChannel[] = []
  for (const id of Object.keys(providers).sort()) {
    if (id === LIVE_PROVIDER_ID) continue
    const raw = providers[id]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const profile = raw as StoredProviderProfile
    const channel = registry.matchProvider(id, profile)
    const bound = options.boundProviders?.get(id.toLowerCase())
    if (registry.boundCustom) {
      if (!channel && reserved(id)) continue
      if (!channel || channel.custom) {
        const drifted = registry.driftedCustom?.().has(id) === true
        const unsupportedUrl = unsupportedTencentUrlReason(profile.baseURL), url = customBaseURL(profile.baseURL)
        const match = matchFlashModel(profile.models, channel, id)
        const empty = !profile.models || (Array.isArray(profile.models) && !profile.models.length)
        if (!bound && !drifted && !unsupportedUrl && match.kind === 'none' && !(empty && profile.baseURL)) continue
        const failure = drifted && registry.pinFailure?.(id)
        const reason = failure === 'read' ? '读不到自定义订阅的绑定记录。请先检查文件权限，重启 DSH。若仍有提示，在主页对已删除的账号点「清理」。再对全部显示此提示的账号逐一点击「移除绑定」，到「设置 → 模型」核对地址后，回来点「加入选路」。DSH 会保留账号和密钥。'
          : failure === 'write' ? '无法保存自定义订阅的绑定记录。请检查磁盘空间和写入权限，再重启 DSH。'
          : drifted ? '供应商地址已变更，旧绑定已失效。请到「设置 → 模型」核对并恢复原地址。'
          : unsupportedUrl
            ?? customProblem(id, profile, url)
            ?? (!channel && knownSubscriptionBase(url) ? ADDRESS_FORM : undefined)
            ?? (empty ? '还没添加模型，请到「设置 → 模型」添加 Flash' : match.kind !== 'confirmed' ? match.reason
              : !channel ? '请检查供应商地址' : undefined)
        const prefixHint = !reason && channel?.requiredModelPrefixes?.length && match.kind === 'confirmed'
          && !channel.requiredModelPrefixes.some(p => match.model.startsWith(p))
          ? channel.modelPrefixHint : undefined
        out.push({
          providerId: id, name: providerName(profile, id), billing: channel?.billing ?? 'payg', quota: channel?.quota ?? 'none',
          ...planGuideRef(channel),
          limit: channel?.defaultLimit ?? 2, limitSource: 'default', bound: !!bound, enabled: bound?.enabled ?? false,
          ...match.kind !== 'none' ? { model: match.model } : {},
          ...!reason && !bound && channel?.billing === 'subscription' && url && options.customFingerprint
            ? { customTarget: options.customFingerprint(url) } : {},
          ...reason ? { status: 'excluded', reason }
            : channel!.billing !== 'subscription' ? { status: 'excluded', route: channel!.id, enabled: false, reason: customUnavailable(channel!) }
            : { status: 'opt-in-required', route: channel!.id, reason: prefixHint ?? '自定义供应商，默认关闭；点击加入后参与选路' },
        })
        continue
      }
    }
    if (!channel || (channel.billing !== 'subscription' && channel.catalog?.billingBoundary !== 'requires-proof'
      && channel.catalog?.overageConsent === undefined)) continue
    const displayOwn = nonEmptyStr(profile.displayName) ?? nonEmptyStr(profile.name)
    const name = (displayOwn ? [...displayOwn].slice(0, 60).join('') : undefined) ?? channel.name
    const has = readProfile(id, profile, channel)
    const product = channel.catalog
    const plan = product && matchPlan(id, profile, product)
    // An individual Token Plan can offer an earlier, explicitly selectable Flash. Never alias that model to 1214.
    const manual = product?.overageConsent === 'bailian-personal-plan' && plan && !plan.isFlash1214
      && [...otherModels(profile, channel, id, LIVE_CONTEXT_WINDOW).values()].some(m => matchPlan(id, profile, product, m.id))
    const shape = !providerNamed(id) ? '这个名称用不了，不参与自动选路'
      : !keyNamed(profile.apiKeyEnv) ? '密钥没填或格式不对，不参与自动选路'
      : has.ownHeaders ? '供应商配置包含自定义请求头，不参与自动选路' : undefined
    const reason = shape ?? has.addressIssue ?? (product?.unsupportedModelHint && !plan && has.protocol && has.baseURL ? product.unsupportedModelHint
      : product && !plan && (has.model.kind === 'none' || has.model.kind === 'confirmed') ? '请核对此套餐的接口、地址和模型。'
      : !manual && has.model.kind !== 'confirmed' && !(product && plan && has.model.kind === 'none') && product?.flash1214Ids.length !== 0
        ? isUnverifiablePlan(channel.id) ? UNVERIFIABLE_PLAN : has.model.reason
      : has.unsupported ? UNSUPPORTED_API_REASON
      : !has.protocol ? '协议不受支持，不参与自动选路'
      : has.baseURL === undefined ? '供应商地址不是获准入口，不参与自动选路' : undefined)
    out.push({
      providerId: id, name, billing: channel.billing,
      quota: channel.quota, limit: channel.defaultLimit, limitSource: channel.limitSource,
      ...(product ? { enrollment: product.enrollment, route: channel.id, enabled: bound?.enabled ?? false,
        ...(product.overageWarning ? { overageWarning: product.overageWarning } : {}),
        ...(plan ? { model: plan.model } : {}) } : {}),
      ...(product || shape || has.model.kind === 'none' ? {} : { model: has.model.model }),
      ...(reason !== undefined ? { status: 'excluded', reason, ...registry.boundCustom && bound ? { bound: true } : {} }
        : product ? { status: 'opt-in-required', bound: !!bound,
          ...manual || !product.flash1214Ids.length ? { reason: product.meterMode === 'http'
            ? '可查套餐积分，此模型不提供 Flash 1214。' : '请手动选择套餐支持的模型，余量请到供应商控制台查看。' } : {} }
        : { status: 'auto-enrolled', route: channel.id, ...(bound ? { bound: true, enabled: bound.enabled } : { bound: false, enabled: true }) }),
    })
  }
  if (options.boundProviders?.size) {
    const check = options.references
    for (const group of repeatedReferences(out, d => check ? check.ref(d.providerId) : providers[d.providerId]?.apiKeyEnv)) {
      const active = group.filter(d => d.bound && d.enabled).map(d => d.providerId)
      if (!active.length) continue
      for (const d of group) if (!d.bound && d.status !== 'excluded') {
        if (d.route && addsModels(check, d.route, d.providerId, active)) { d.sharedCredential = true; continue }
        d.enabled = false
        d.status = 'excluded'
        d.reason = REFERENCE_IN_USE
      }
    }
  }
  return out
}
