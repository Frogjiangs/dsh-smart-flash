/**
 * L5 Host provider resolution, discovery, read-only model catalog, window/modality probing,
 * and official-source locking (INV-04.4).
 *
 * Strictly read-only on user-owned `llm-pi-ai` model lists (INV-09a): never mutates `llm-pi-ai`
 * on boot, refresh, or model tick. All vendor metadata comes dynamically from `./profiles/builtin.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../src/endpoints.ts'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MESSAGES_PROVIDERS, officialProvider, type AccountLine } from './account-line.ts'
import { catalogOf, completeAccounts, type CatalogModel, type ProfileHost } from './accounts.ts'
import {
  UNSUPPORTED_API_REASON, customBaseURL, discoverChannels, isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute,
  keyNamed, modelKey, otherModels, providerName, readProfile, stripTrailingSlashes, unsafeHeaders,
  type AccountModel, type ChannelRegistry, type DiscoveredChannel, type StoredProviderProfile,
} from './channels.ts'
import { LIVE_CONTEXT_WINDOW, LIVE_DEFAULT_MAX_TOKENS } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding, type LiveModelRow, type LiveRoute, type LiveView } from './contracts.ts'
import { describeShape, type NoteDifference } from './differences.ts'
import { asObject, readJsonFile, writeJsonFile } from './files.ts'
import { lineLevels } from './flash-model.ts'
import type { Lines } from './lines.ts'
import { createSubscriptionReader, subscriptionProfile, type Profile, type Target } from './native.mjs'
import { BUILTIN_PROFILE_DEFS, DEEPSEEK_PROVIDER, GO_PROVIDER, OFFICIAL_BALANCE_ROUTE, OLLAMA_PROVIDER } from './profiles/builtin.ts'
import { waitFor } from './wait-for.ts'

export type Providers = () => Record<string, Profile> | undefined
export type DefaultModel = () => LiveView['defaultModel']
export type ImageLine = { provider: string; model: string }
export type Windows = { key: string; map: Map<string, number>; images: Map<string, ImageLine>; levels: string[][]; output: number }

export const PROVIDERS_NS = 'llm-pi-ai'
export const DEFAULT_MODEL_NS = 'agent-default-model'
const SETTINGS_KEPT_MS = 600_000

const CATALOG_ROUTE = BUILTIN_PROFILE_DEFS.find(d => d.defaultProvider === GO_PROVIDER)?.id ?? ''
const DISCOVER_ROUTE = BUILTIN_PROFILE_DEFS.find(d => d.defaultProvider === OLLAMA_PROVIDER)?.id ?? ''
const OFFICIAL_PROVIDER_IDS: readonly string[] =
  BUILTIN_PROFILE_DEFS.find(d => d.id === OFFICIAL_BALANCE_ROUTE)?.match.providerIds ?? [DEEPSEEK_PROVIDER]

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

type WarmProfiles = ReadonlyMap<string, { ref: string; url?: string }>
export type EffectiveProfiles = ReadonlyMap<string, StoredProviderProfile>
export type EffectiveCheck = { profiles: EffectiveProfiles | undefined; strict?: boolean }

export function configuredSettings(ctx: Context, onDiff?: NoteDifference): {
  providers: Providers; defaultModel: DefaultModel; stored: () => ReturnType<ProfileHost['read']>
  warmProfiles: (fresh?: boolean) => WarmProfiles | undefined
  /** `strict`: never from a reading older than DSH's last word that something changed. Every request with an answer of
   * another account in its history asks, so it must not cost a settings read each time. */
  effectiveProfiles: (strict?: boolean) => EffectiveProfiles | undefined
  isProviderNs: (ns: unknown) => boolean
} {
  type Reading = {
    rows?: Record<string, Profile>; stored?: ReturnType<ProfileHost['read']>
    defaultModel: LiveView['defaultModel']; warm: WarmProfiles; effective: EffectiveProfiles
  }
  type Source = { provider: string; settingsNs: string; settingsPath?: readonly string[] }
  let kept: (Reading & { at: number }) | undefined, freshTurn: Reading | undefined, freshToken = 0
  const dropFresh = () => { freshTurn = undefined; freshToken++ }
  // Flash also announces its own adapter. Only a new settings source invalidates the reading.
  const sources = (): Source[] => {
    const raw = ctx.llm.listConfigurableProviders()
    if (!Array.isArray(raw)) throw TypeError('listConfigurableProviders must return array')
    return raw.map(item => {
      const e = asObject(item), p = e?.settingsPath
      return {
        provider: typeof e?.provider === 'string' ? e.provider : '',
        settingsNs: typeof e?.settingsNs === 'string' ? e.settingsNs : '',
        settingsPath: Array.isArray(p) && p.every((s): s is string => typeof s === 'string') ? [...p] : undefined,
      }
    })
  }
  let directory: Source[] = []
  /** 供应商写在哪几段设置里，见过的都算：哪怕那一行后来撤了。 */
  const seenNs = new Set<string>([PROVIDERS_NS])
  const isProviderNs = (ns: unknown): boolean => {
    try { return seenNs.has(String(ns)) || sources().some(d => d.settingsNs === String(ns)) } catch { return true }
  }
  /** DSH 说过配置有变动，之后还没重读过。那一行可能是原地改的（名单看不出来），所以严格核对时要重读一次。 */
  let doubted = false, warmDoubted = false
  // 原地改的只通知那个插件自己，不加 global 听不到。
  ctx.on('loader/volatile-update' as never, (() => { dropFresh(); doubted = true; warmDoubted = true }) as never, { global: true })
  ctx.on('settings/document-updated', ns => {
    dropFresh()
    if (isProviderNs(ns) || String(ns) === DEFAULT_MODEL_NS) kept = undefined
  })
  ctx.on('llm/adapters-updated', () => {
    dropFresh()
    doubted = true
    if (!kept) { warmDoubted = true; return }
    try { if (!isDeepStrictEqual(directory, sources())) { kept = undefined; warmDoubted = true } }
    catch { kept = undefined; warmDoubted = true }
  })
  const read = (fresh = false): Reading | undefined => {
    if (freshTurn) return freshTurn
    if (!fresh && kept && performance.now() - kept.at < SETTINGS_KEPT_MS) return kept
    try {
      const sections = ctx.settings.describe({ redactSecrets: true })
      if (!Array.isArray(sections)) {
        onDiff?.('host_api_changed', 'dsh', 'ctx.settings.describe -> array', describeShape(sections))
        return undefined
      }
      const section = sections.find(row => String(row.ns) === PROVIDERS_NS)
      const rows = (section?.value as { providers?: Record<string, Profile> } | undefined)?.providers
      const user = (section?.user as { providers?: unknown } | undefined)?.providers
      const raw = sections.find(row => String(row.ns) === DEFAULT_MODEL_NS)?.value as { provider?: unknown; model?: unknown } | undefined
      const provider = typeof raw?.provider === 'string' ? raw.provider : ''
      const model = typeof raw?.model === 'string' ? raw.model : ''
      // DSH can serve a provider from an independent row overriding the same name in the dict.
      // Share the expensive settings read, but keep only references for background requests.
      const warm = new Map<string, { ref: string; url?: string }>(), effective = new Map<string, StoredProviderProfile>()
      let directoryOk = false
      try {
        directory = sources()
        for (const { settingsNs } of directory) if (settingsNs) seenNs.add(settingsNs)
        const values = new Map(sections.map(s => [String(s.ns), s.value]))
        for (const { provider, settingsNs, settingsPath } of directory) {
          if (!provider) continue
          let profile: unknown = settingsNs && settingsPath ? values.get(settingsNs) : undefined
          if (settingsPath) for (const part of settingsPath) { const o = asObject(profile); profile = o && Object.hasOwn(o, part) ? o[part] : undefined }
          const row = asObject(profile)
          if (!row) { effective.delete(provider); warm.delete(provider); continue }
          effective.set(provider, row)
          if (typeof row.apiKeyEnv === 'string' && row.apiKeyEnv && !unsafeHeaders(row.headers)) {
            warm.set(provider, { ref: row.apiKeyEnv, ...typeof row.baseURL === 'string' ? { url: row.baseURL } : {} })
          } else warm.delete(provider)
        }
        directoryOk = true
      } catch { directory = []; warm.clear(); effective.clear() }
      const reading: Reading = {
        warm, effective,
        ...rows && typeof rows === 'object' ? { rows } : {},
        ...section && user && typeof user === 'object' ? { stored: { providers: user as Record<string, unknown>, revision: section.revision } } : {},
        defaultModel: provider && model ? { provider, model } : undefined,
      }
      if (directoryOk) {
        doubted = false
        warmDoubted = false
        kept = reading.rows ? { ...reading, at: performance.now() } : undefined
        if (fresh) { freshTurn = reading; const token = ++freshToken; queueMicrotask(() => { if (freshToken === token) freshTurn = undefined }) }
      } else { kept = undefined; dropFresh() }
      return reading
    } catch (e) {
      if (e instanceof TypeError) onDiff?.('host_api_changed', 'dsh', 'ctx.settings.describe', 'TypeError')
      return undefined
    }
  }
  return {
    providers: () => read()?.rows, defaultModel: () => read()?.defaultModel, stored: () => read()?.stored,
    warmProfiles: fresh => read(fresh || warmDoubted)?.warm, effectiveProfiles: strict => read(strict && doubted)?.effective, isProviderNs,
  }
}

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
  if (other && channel?.billing !== 'subscription') throw Error('MODEL_ABSENT')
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
      && Boolean(officialProvider(provider, undefined, true, lockedOfficial))
    throw Error(canLoginPay ? 'LOGIN_CANNOT_PAY' : defaultProvider && provider !== defaultProvider ? 'PROVIDER_REMOVED' : 'PROVIDER_NOT_CONFIGURED')
  }
  const profile = rows[provider]!
  if (readProfile(provider, profile, channel!).unsupported) throw Error(UNSUPPORTED_API_REASON)
  const found = other?.(profile, provider)
  if (other && !found) throw Error('MODEL_ABSENT')
  const target = subscriptionProfile(ep.route, provider, profile, registry, found?.id)
  let used: Profile = profile
  if (effective !== undefined) {
    const live = effective.profiles?.get(provider)
    if (effective.strict
      ? !effectiveProfileMatches(target, live, registry, true)
      : live !== undefined && !effectiveProfileMatches(target, live, registry, false)) {
      throw Error(live !== undefined && unsafeHeaders(live.headers) ? 'INVALID_PROVIDER_BINDING' : 'UNAPPROVED_PROVIDER_TARGET')
    }
    // 单独一行配置盖过了同名供应商：查余量也用真正发请求的那把密钥。没写密钥就当读不到，不拿旧的顶上。
    if (live !== undefined && (live.apiKeyEnv !== profile.apiKeyEnv || unsafeHeaders(live.headers))) {
      used = { ...profile, apiKeyEnv: typeof live.apiKeyEnv === 'string' ? live.apiKeyEnv : '', ...live.headers === undefined ? {} : { headers: live.headers as Record<string, string> } }
    }
  }
  return { profile: used, target: found?.maxTokens !== undefined ? { ...target, maxTokens: found.maxTokens } : target }
}

export async function withTimeoutSignal<T>(ms: number, outer: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController()
  const onOuter = outer ? () => { ac.abort(outer.reason) } : undefined
  if (outer) {
    if (outer.aborted) ac.abort(outer.reason)
    else outer.addEventListener('abort', onOuter!, { once: true })
  }
  const timer = setTimeout(() => { ac.abort(Object.assign(Error('Timeout'), { name: 'TimeoutError' })) }, ms)
  timer.unref?.()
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

export interface OfficialLocks {
  get(endpointId: string): string | undefined
  lock(endpointId: string, provider: string): void
  clear(): void
  seedFromPlan(endpoints: readonly EndpointConfig[], registry: ChannelRegistry, rows: Record<string, Profile> | undefined): void
}

/** In-memory per-endpoint official-source lock (INV-04.4): remembers whether API Key or login wallet
 * was consented to during this run without writing extra files into the legacy state directory. */
export function createOfficialLocks(): OfficialLocks {
  const locks = new Map<string, string>()
  return {
    get: id => locks.get(id),
    lock(id, provider) { locks.set(id, provider) },
    clear() { locks.clear() },
    seedFromPlan(endpoints, registry, rows) {
      for (const ep of endpoints) {
        if (!isOfficialBalanceRoute(ep.route) || !ep.enabled || ep.paidApproved !== true || locks.has(ep.id)) continue
        const ref = actualRef(ep, registry)
        if (ref && rows && Object.hasOwn(rows, ref)) locks.set(ep.id, ref)
        else if (ref === ACCOUNT_PROVIDER || (rows && ref && OFFICIAL_PROVIDER_IDS.includes(ref))) locks.set(ep.id, ACCOUNT_PROVIDER)
      }
    },
  }
}

export interface HostProvidersDeps {
  ctx: Context; root: string; store: EndpointStore; registry: ChannelRegistry; providers: Providers
  stored: () => ReturnType<ProfileHost['read']>; account: AccountLine; officialLocks: OfficialLocks
  endSignal: AbortSignal; noteDiff: NoteDifference; setBindings: (next: EndpointConfig[]) => void
  effectiveProfiles?: (strict?: boolean) => EffectiveProfiles | undefined
}

export function createHostProviders(deps: HostProvidersDeps) {
  const { ctx, root, store, registry, providers, stored, account, officialLocks, endSignal, noteDiff, setBindings, effectiveProfiles } = deps
  const reader = createSubscriptionReader(ctx, registry, noteDiff)
  let linesRef: Lines | undefined

  const modelsFile = join(root, 'models.json')
  let ticked = new Map(Object.entries(asObject(readJsonFile(modelsFile)) ?? {}).filter((row): row is [string, string] => typeof row[1] === 'string'))
  let goModels: Map<string, CatalogModel> | undefined
  let goOffer: ReadonlyMap<string, CatalogModel> = new Map()
  let ollamaOffer: ReadonlyMap<string, CatalogModel> | undefined
  let modelsIn = new WeakMap<Profile, Map<string, AccountModel>>()
  let asking: Promise<void> | undefined
  let askAgainAt = 0

  const readGoModels = async (): Promise<void> => {
    if (goModels) return
    const all = goModels = new Map((await catalogOf(GO_PROVIDER) ?? []).map(m => [m.id, m]))
    goOffer = new Map([...otherModels({}, registry.get(CATALOG_ROUTE), GO_PROVIDER, LIVE_CONTEXT_WINDOW, all)].map(([key, { id }]) => [key, all.get(id)!]))
    modelsIn = new WeakMap()
  }
  const othersIn = (profile: Profile, ref: string): Map<string, AccountModel> => {
    let all = modelsIn.get(profile)
    if (!all) {
      const ch = registry.matchProvider(ref, profile)
      modelsIn.set(profile, all = otherModels(profile, ch, ref, LIVE_CONTEXT_WINDOW, ch?.id === CATALOG_ROUTE ? goModels : undefined))
    }
    return all
  }
  const profileOf = (ep: EndpointConfig, model = LIVE_MODEL, strict = false) => routeProfile(
    providers, ep, registry, account,
    model === LIVE_MODEL ? undefined : (profile, ref) => othersIn(profile, ref).get(model),
    isOfficialBalanceRoute(ep.route) ? officialLocks.get(ep.id) : undefined,
    effectiveProfiles ? { profiles: effectiveProfiles(strict), ...(strict ? { strict: true } : {}) } : undefined,
  )
  const accountsOn = () => (linesRef?.enabledEndpoints() ?? []).flatMap(ep => {
    const ref = actualRef(ep, registry), profile = ref === undefined ? undefined : providers()?.[ref]
    if (ref === undefined || !profile || linesRef?.billingOf(ep.route) !== 'subscription') return []
    const ch = registry.matchProvider(ref, profile)
    if (registry.get(ep.route)?.custom && ch?.id !== ep.route) return []
    const service = !ch?.custom && (profile.api ?? 'openai-completions') === 'openai-completions' ? ch?.id : undefined
    const offer = service === CATALOG_ROUTE ? goOffer : service === DISCOVER_ROUTE && ollamaOffer || new Map<string, CatalogModel>()
    return [{ ref, profile, group: ep.group, service, offer }]
  })
  const askOllama = (): Promise<void> => {
    const one = ollamaOffer || asking || performance.now() < askAgainAt ? undefined : accountsOn().find(a => a.service === DISCOVER_ROUTE)
    if (!one) return asking ?? Promise.resolve()
    return asking = (async () => {
      try {
        await readGoModels()
        const { baseURL, api } = one.profile as { baseURL: string; api: string }
        const found = await withTimeoutSignal(8000, endSignal, s => ctx.llm.discoverModels(PROVIDERS_NS, { provider: one.ref, baseURL, api }, s))
        ollamaOffer = new Map(found.map(({ id, name }) => { const key = modelKey(id, name); return [key, { id, name: goOffer.get(key)?.name ?? name }] }))
      } catch { askAgainAt = performance.now() + 60_000 } finally { asking = undefined }
    })()
  }
  if (ticked.size) void readGoModels()

  const modelRows = (): LiveModelRow[] => {
    const row = (id: string, name = id): LiveModelRow => ({ id, name, on: ticked.has(id), groups: [] })
    const rows = new Map([...goOffer].map(([id, { name }]) => [id, row(id, name)])), accounts = accountsOn()
    const has = (id: string, name: string | undefined, group: string) => {
      const was = rows.get(id) ?? row(id)
      rows.set(id, { ...was, name: was.name === id ? name ?? id : was.name, groups: [...new Set([...was.groups, group])] })
    }
    for (const a of accounts) for (const [id, { name }] of othersIn(a.profile, a.ref)) has(id, name, a.group)
    for (const a of accounts) for (const [id, { name }] of a.offer) if (rows.has(id)) has(id, name, a.group)
    for (const [id, name] of ticked) if (!rows.has(id)) rows.set(id, row(id, name))
    return [...rows.values()].filter(r => r.on || r.groups.length)
  }

  let windowSeq = 0
  ctx.on('llm/adapters-updated', () => { windowSeq++ })
  const cachedWindows = new Map<string, Windows>()
  let discoveryDirty = true
  let providerSeq = 0
  let cachedDiscovery: { rows: Record<string, StoredProviderProfile> | undefined; discovered: DiscoveredChannel[] } | undefined
  const currentWindowKey = () => `${providerSeq}:${windowSeq}:${linesRef?.pickVersion() ?? 0}`
  const invalidateDiscovery = () => { discoveryDirty = true; providerSeq++; linesRef?.checkLinesChanged() }

  const ensureWindows = async (signal?: AbortSignal, model = LIVE_MODEL): Promise<Windows> => {
    if (model !== LIVE_MODEL) await readGoModels()
    const key = currentWindowKey(), kept = cachedWindows.get(model)
    if (kept?.key === key) return kept
    const read: Windows = { key, map: new Map(), images: new Map(), levels: [], output: Infinity }
    const subLevels: string[][] = [], paidLevels: string[][] = []
    const windowOf = (ep: EndpointConfig, info: { context?: { contextWindow?: number } }) => {
      const w = info.context?.contextWindow
      if (typeof w === 'number' && Number.isFinite(w) && w > 0) read.map.set(ep.id, w)
    }
    const outputOf = (target: Target, info?: { defaultMaxTokens?: number }) => {
      if (model === LIVE_MODEL) return
      const d = info?.defaultMaxTokens
      const cap = target.maxTokens ?? (typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : info ? LIVE_DEFAULT_MAX_TOKENS : undefined)
      if (cap !== undefined) read.output = Math.min(read.output, cap)
    }
    let there = false
    const look = async (ep: EndpointConfig, sub: boolean, s: AbortSignal | undefined) => {
      try {
        const { target } = profileOf(ep, model), provider = target.ref
        there = true
        outputOf(target)
        const info = await ctx.llm.resolveModelInfo(provider, target.model, s)
        windowOf(ep, info)
        outputOf(target, info)
        if (!MESSAGES_PROVIDERS.has(provider) && info.inputModalities?.includes('image')) read.images.set(ep.id, { provider, model: target.model })
        if (sub) subLevels.push(lineLevels(info.reasoning))
        else if (MESSAGES_PROVIDERS.has(provider)) paidLevels.push(lineLevels(info.reasoning))
      } catch { /* unreadable endpoint */ }
      read.levels = subLevels.some(l => l.length > 0) ? subLevels : paidLevels
    }
    const eps = linesRef?.enabledEndpoints() ?? []
    const sub = eps.filter(ep => linesRef?.billingOf(ep.route) === 'subscription')
    const paid = eps.filter(ep => linesRef?.billingOf(ep.route) !== 'subscription')
    const paidDone = Promise.all(paid.map(ep => look(ep, false, sub.length || !signal ? endSignal : AbortSignal.any([endSignal, signal]))))
    await Promise.all(sub.map(ep => look(ep, true, signal)))
    if (!sub.length) await paidDone
    if (!there && linesRef) {
      await Promise.all(linesRef.endpointPlan().endpoints.filter(ep => linesRef!.billingOf(ep.route) === 'subscription').map(async ep => {
        try {
          const { target } = profileOf({ ...ep, enabled: true }, model)
          outputOf(target)
          const info = await ctx.llm.resolveModelInfo(target.ref, target.model, signal)
          windowOf(ep, info)
          outputOf(target, info)
        } catch { /* not in DSH */ }
      }))
    }
    if (!signal?.aborted && currentWindowKey() === key) cachedWindows.set(model, read)
    return read
  }

  const syncDiscovery = (force = false): DiscoveredChannel[] => {
    const rows = providers() as Record<string, StoredProviderProfile> | undefined
    if (!force && !discoveryDirty && cachedDiscovery && !store.unreadable && cachedDiscovery.rows === rows) return cachedDiscovery.discovered
    if (store.unreadable) { setBindings(store.read().endpoints); if (!store.unreadable) linesRef?.reload() }
    const currentEndpoints = linesRef ? linesRef.endpointPlan().endpoints : store.read().endpoints
    setBindings(currentEndpoints)
    if (linesRef && !linesRef.isOfficialEnabled()) officialLocks.clear()
    else officialLocks.seedFromPlan(currentEndpoints, registry, providers())
    const boundProviders = new Map<string, { route: string; enabled: boolean }>()
    for (const ep of currentEndpoints) {
      const ref = actualRef(ep, registry)
      if (ref) boundProviders.set(ref.toLowerCase(), { route: ep.route, enabled: ep.enabled })
    }
    const discovered = discoverChannels(rows, registry, { boundProviders })
    const officialRef = (rows && OFFICIAL_PROVIDER_IDS.find(id => Object.hasOwn(rows, id))) ?? DEEPSEEK_PROVIDER
    linesRef?.syncOfficialDefault(officialRef)
    discoveryDirty = false
    cachedDiscovery = { rows, discovered }
    return discovered
  }

  const check = async (ep: EndpointConfig, signal: AbortSignal): Promise<LiveBinding> => {
    const { profile, target } = profileOf(ep), at = Date.now()
    if (target.ref === ACCOUNT_PROVIDER) {
      const m = await withTimeoutSignal(8000, signal, s => account.balance(s))
      return {
        route: target.route, provider: target.ref, model: target.model, baseURL: target.baseURL, account: ACCOUNT_PROVIDER, checkedAt: at, eligible: m.eligible,
        ...(m.reason ? { reason: '官方余额不足' } : {}), ...(m.quotaUnknown ? { quotaUnknown: true } : {}),
        ...(m.balanceCny === undefined ? {} : { balanceCny: m.balanceCny }), ...(m.balanceUsd === undefined ? {} : { balanceUsd: m.balanceUsd }),
      }
    }
    const st = await withTimeoutSignal(8000, signal, s => reader.read(target, profile!, s))
    return {
      route: target.route, provider: target.ref, model: target.model, baseURL: target.baseURL, account: st.account, checkedAt: at, eligible: st.eligible,
      ...(st.reason ? { reason: st.reason === 'OFFICIAL_BALANCE_INSUFFICIENT' ? '官方余额不足' : st.reason } : {}),
      ...(st.quotaUnknown ? { quotaUnknown: true } : {}), ...(st.transientError ? { transientError: true } : {}), ...(st.windows ? { windows: st.windows } : {}),
      ...(st.includedUsd === undefined ? {} : { includedUsd: st.includedUsd }), ...(st.allowanceUsd === undefined ? {} : { allowanceUsd: st.allowanceUsd }),
      ...(st.resetsAt ? { resetsAt: st.resetsAt } : {}),
      ...(st.balanceCny === undefined ? {} : { balanceCny: st.balanceCny }), ...(st.balanceUsd === undefined ? {} : { balanceUsd: st.balanceUsd }),
    }
  }

  let askFill = new Set<string>(), profilesRead = false, completing = Promise.resolve()
  const profileHost: ProfileHost = {
    read: () => { const state = stored(); if (state) profilesRead = true; return state },
    write: (ops, revision) => ctx.settings.mutate(PROVIDERS_NS, ops, revision),
    bound: () => store.read().endpoints.flatMap(e => e.providerRef ? [e.providerRef] : []),
  }
  const completeProfiles = (only?: string): Promise<void> => {
    const run = completing.then(async () => {
      if (endSignal.aborted) return
      const ask = await completeAccounts(profileHost, only)
      askFill = only === undefined ? new Set(ask) : new Set([...askFill].filter(id => id !== only))
    })
    completing = run.catch(() => {})
    return run
  }
  const completeQuietly = () => { void completeProfiles().catch(() => { ctx.logger.warn('smart-flash: could not complete older second accounts; they keep working as before') }) }

  return {
    attachLines(lines: Lines) { linesRef = lines },
    check, profileOf, readGoModels, askOllama, modelRows, ensureWindows, syncDiscovery, invalidateDiscovery, completeProfiles, completeQuietly,
    resetModelsCache() { modelsIn = new WeakMap() },
    getProviderSeq: () => providerSeq,
    isDiscoveryDirty: () => discoveryDirty,
    hasProfilesRead: () => profilesRead,
    getAskFill: () => askFill as ReadonlySet<string>,
    needsWindows: (model: string | undefined) => cachedWindows.get(model ?? LIVE_MODEL)?.key !== currentWindowKey(),
    contextWindow: (ep: EndpointConfig, model = LIVE_MODEL) => cachedWindows.get(model)?.map.get(ep.id),
    supportsImage: (ep: EndpointConfig, model = LIVE_MODEL) => cachedWindows.get(model)?.images.has(ep.id) === true,
    windowValues: (model = LIVE_MODEL) => cachedWindows.get(model)?.map.values(),
    outputCap: (model = LIVE_MODEL) => cachedWindows.get(model)?.output ?? Infinity,
    imageLine: (model = LIVE_MODEL): ImageLine | undefined => {
      const images = cachedWindows.get(model)?.images
      const usable = (linesRef?.enabledEndpoints() ?? []).filter(ep => images?.has(ep.id))
      const pick = usable.find(ep => linesRef?.billingOf(ep.route) === 'subscription') ?? usable[0]
      return pick && images?.get(pick.id)
    },
    otherModels: () => [...ticked].map(([id, name]) => ({ id, name, output: cachedWindows.get(id)?.output ?? Infinity })),
    modelFields: (model: string | undefined) => ({ ...(model ? { model: { id: model, name: ticked.get(model) ?? model } } : {}), ...(goModels ? { models: modelRows() } : {}) }),
    setModelTicked(id: string, name: string, on: boolean) {
      const next = new Map(ticked)
      if (on) next.set(id, name)
      else next.delete(id)
      if (!writeJsonFile(modelsFile, Object.fromEntries(next))) throw Error('设置没存上：磁盘写不进去。请稍后再点一次')
      ticked = next
      ctx.emit('llm/models-updated', LIVE_PROVIDER)
    },
    loginPays: () => Boolean(linesRef?.isOfficialEnabled() && linesRef.endpointPlan().endpoints.some(e =>
      e.enabled && isOfficialBalanceRoute(e.route) && officialProvider(actualRef(e, registry), providers(), true, officialLocks.get(e.id)) === ACCOUNT_PROVIDER)),
    dispose() { cachedWindows.clear(); cachedDiscovery = undefined },
  }
}
