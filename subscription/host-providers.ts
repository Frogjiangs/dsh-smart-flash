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
import type { EndpointConfig, EndpointStore } from '../src/endpoints.ts'
import { ACCOUNT_PROVIDER, MESSAGES_PROVIDERS, type AccountLine } from './account-line.ts'
import { catalogOf, completeAccounts, materializeBuiltinProviders, type CatalogModel, type ProfileHost } from './accounts.ts'
import {
  discoverChannels, isOfficialBalanceRoute, isReusableDiscovered, isSubscriptionChannel, keyNamed, modelKey, otherModels, unsafeHeaders,
  type AccountModel, type ChannelRegistry, type DiscoveredChannel, type StoredProviderProfile,
} from './channels.ts'
import { LIVE_CONTEXT_WINDOW, LIVE_DEFAULT_MAX_TOKENS } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding, type LiveModelRow, type LiveView, type ModelChoice, type SendAuthorization } from './contracts.ts'
import { isRestorableSubscription, type DefaultModelHost } from './default-model.ts'
import { describeShape, type NoteDifference } from './differences.ts'
import { asObject, readUnversioned, writeUnversioned } from './files.ts'
import { lineLevels } from './flash-model.ts'
import { localeFromSections, type HostLocale } from './host-locale.ts'
import {
  DEFAULT_MODEL_NS, PROVIDERS_NS, actualRef, consentIdentity, effectiveProfileMatches, readLiveSnapshot, referenceCheck, resolveDirectoryProfiles, routeProfile, standaloneProviderIds, withTimeoutSignal,
  type DefaultModel, type EffectiveProfiles, type ImageLine, type Providers, type Windows,
} from './host-providers-helpers.ts'
import { watchQuotaCredentials } from './host-quota-credential.ts'
import type { Lines } from './lines.ts'
import { bindAuthorization, createSubscriptionReader, type Profile, type Target } from './native.mjs'
import { BUILTIN_PROFILE_DEFS, DEEPSEEK_PROVIDER, GO_PROVIDER, OFFICIAL_BALANCE_ROUTE, OLLAMA_PROVIDER } from './profiles/builtin.ts'
import { isValidCredentialForKind } from './profiles/catalog-0615.mjs'
import { planKey } from './plan-consent.ts'
import { projectQuotaBinding } from './quota-projection.ts'
import { customPinStore, type OfficialLocks } from './provider-state.ts'
import { attachWarmLines } from './session-warmer.ts'
import { waitFor } from './wait-for.ts'

export { createOfficialLocks, type OfficialLocks } from './provider-state.ts'
export {
  DEFAULT_MODEL_NS, PROVIDERS_NS, actualRef, configuredProviders,
  effectiveProfileMatches, planForDesktop, routeProfile, waitAtMost, withTimeoutSignal,
  type DefaultModel, type EffectiveCheck, type EffectiveProfiles, type ImageLine, type Providers,
  type Windows,
} from './host-providers-helpers.ts'

export type QuotaReadHost = Pick<Context, 'llm' | 'settings' | 'credentials' | 'on'>
type WarmProfiles = ReadonlyMap<string, { ref: string; url?: string }>
const SETTINGS_KEPT_MS = 600_000

export function configuredSettings(ctx: Context, onDiff?: NoteDifference,
  captureCompaction?: (sections: readonly { ns: unknown; value?: unknown }[]) => void): {
  providers: Providers; defaultModel: DefaultModel; savedLocale: () => HostLocale | undefined; stored: () => ReturnType<ProfileHost['read']>
  warmProfiles: (fresh?: boolean) => WarmProfiles | undefined
  /** A strict read includes independent overrides even before DSH notifies us. */
  effectiveProfiles: (strict?: boolean) => EffectiveProfiles | undefined
  isProviderNs: (ns: unknown) => boolean
  hasSnapshot: () => boolean
  withSnapshot: <T>(fn: () => T) => T
} {
  type Reading = {
    rows?: Record<string, Profile>; stored?: ReturnType<ProfileHost['read']>
    defaultModel: LiveView['defaultModel']; warm: WarmProfiles; effective: EffectiveProfiles; locale?: HostLocale
  }
  type Source = { provider: string; settingsNs: string; settingsPath?: readonly string[] }
  // The root context stays alive after this plugin is disposed (used by default-model's post-dispose check).
  const root = (ctx as unknown as Record<symbol, Context | undefined>)[Symbol.for('cordis.root')] ?? ctx
  let projecting = false
  let kept: (Reading & { until: number }) | undefined
  const hasSnapshot = () => !!kept && performance.now() < kept.until
  // Flash also announces its own adapter. Only a new settings source invalidates the reading.
  const sources = (): Source[] => {
    const raw = root.llm.listConfigurableProviders()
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
  let warmDoubted = false
  // 原地改的只通知那个插件自己，不加 global 听不到。
  ctx.on('loader/volatile-update' as never, (() => { kept = undefined; warmDoubted = true }) as never, { global: true })
  ctx.on('settings/document-updated', ns => {
    if (isProviderNs(ns) || String(ns) === DEFAULT_MODEL_NS || String(ns) === 'locale') kept = undefined
  })
  ctx.on('llm/adapters-updated', () => {
    if (!kept) { warmDoubted = true; return }
    try { if (!isDeepStrictEqual(directory, sources())) { kept = undefined; warmDoubted = true } }
    catch { kept = undefined; warmDoubted = true }
  })
  const read = (fresh = false): Reading | undefined => {
    if (!fresh && hasSnapshot()) return kept
    if (projecting) return undefined
    try {
      const sections = root.settings.describe({ redactSecrets: true })
      if (!Array.isArray(sections)) {
        onDiff?.('host_api_changed', 'dsh', 'ctx.settings.describe -> array', describeShape(sections))
        return undefined
      }
      captureCompaction?.(sections)
      const section = sections.find(row => String(row.ns) === PROVIDERS_NS)
      const rows = materializeBuiltinProviders((section?.value as { providers?: Record<string, Profile> } | undefined)?.providers)
      const user = (section?.user as { providers?: unknown } | undefined)?.providers
      const raw = sections.find(row => String(row.ns) === DEFAULT_MODEL_NS)?.value as { provider?: unknown; model?: unknown } | undefined
      const provider = typeof raw?.provider === 'string' ? raw.provider : ''
      const model = typeof raw?.model === 'string' ? raw.model : ''
      // DSH can serve a provider from an independent row overriding the same name in the dict.
      // Share the expensive settings read, but keep only references for background requests.
      let warm = new Map<string, { ref: string; url?: string }>(), effective = new Map<string, StoredProviderProfile>()
      let directoryOk = false
      try {
        directory = sources()
        for (const { settingsNs } of directory) if (settingsNs) seenNs.add(settingsNs)
        ;({ effective, warm } = resolveDirectoryProfiles(directory, sections))
        directoryOk = true
      } catch { directory = []; warm.clear(); effective.clear() }
      const reading: Reading = {
        warm, effective,
        ...rows && typeof rows === 'object' ? { rows } : {},
        ...section && user && typeof user === 'object' ? { stored: { providers: user as Record<string, unknown>, revision: section.revision } } : {},
        defaultModel: provider && model ? { provider, model } : undefined,
        locale: localeFromSections(sections),
      }
      // Retry a transient directory failure on the next lookup. If that fresh read also fails,
      // share its short-lived empty result across the remaining accounts.
      kept = { ...reading, until: performance.now() + (directoryOk && reading.rows ? SETTINGS_KEPT_MS : 1000) }
      warmDoubted = !directoryOk && !fresh
      return reading
    } catch (e) {
      if (e instanceof TypeError) onDiff?.('host_api_changed', 'dsh', 'ctx.settings.describe', 'TypeError')
      return undefined
    }
  }
  return {
    hasSnapshot,
    withSnapshot(fn) {
      const previous = projecting
      projecting = true
      try { return fn() } finally { projecting = previous }
    },
    providers: () => read()?.rows, defaultModel: () => read()?.defaultModel, savedLocale: () => read()?.locale, stored: () => read()?.stored,
    warmProfiles: fresh => read(fresh || warmDoubted)?.warm, effectiveProfiles: strict => read(strict || warmDoubted)?.effective, isProviderNs,
  }
}

const CATALOG_ROUTE = BUILTIN_PROFILE_DEFS.find(d => d.defaultProvider === GO_PROVIDER)?.id ?? ''
const DISCOVER_ROUTE = BUILTIN_PROFILE_DEFS.find(d => d.defaultProvider === OLLAMA_PROVIDER)?.id ?? ''
const OFFICIAL_PROVIDER_IDS: readonly string[] =
  BUILTIN_PROFILE_DEFS.find(d => d.id === OFFICIAL_BALANCE_ROUTE)?.match.providerIds ?? [DEEPSEEK_PROVIDER]

export interface HostProvidersDeps {
  ctx: Context; root: string; store: EndpointStore; registry: ChannelRegistry; providers: Providers
  stored: () => ReturnType<ProfileHost['read']>; account: AccountLine; officialLocks: OfficialLocks
  endSignal: AbortSignal; noteDiff: NoteDifference; setBindings: (next: EndpointConfig[]) => void
  effectiveProfiles?: (strict?: boolean) => EffectiveProfiles | undefined
}

export function createHostProviders(deps: HostProvidersDeps) {
  const { ctx, root, store, registry, providers, stored, account, officialLocks, endSignal, noteDiff, setBindings, effectiveProfiles } = deps
  const rootCtx = (ctx as unknown as Record<symbol, Context | undefined>)[Symbol.for('cordis.root')] ?? ctx
  officialLocks.attach?.(join(root, 'official-locks.json'))
  const pins = registry.attachPins && customPinStore(join(root, 'subscription-bindings.json'))
  if (pins) registry.attachPins?.(pins)
  const reader = createSubscriptionReader(ctx, registry, noteDiff)
  let linesRef: Lines | undefined

  const modelsFile = join(root, 'models.json')
  let ticked = new Map(Object.entries(readUnversioned(modelsFile) ?? {}).filter((row): row is [string, string] => typeof row[1] === 'string'))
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
  const profileOf = (ep: EndpointConfig, model = LIVE_MODEL, strict = false) => {
    const locked = isOfficialBalanceRoute(ep.route) ? officialLocks.get(ep.id) : undefined
    if (isOfficialBalanceRoute(ep.route) && ep.paidApproved && !locked && officialLocks.attach) {
      throw Error(officialLocks.needsApproval?.(ep.id) ? 'PAYMENT_SOURCE_UNAVAILABLE' : 'PROVIDER_NOT_CONFIGURED')
    }
    return routeProfile(
      providers, ep, registry, account,
      model === LIVE_MODEL ? undefined : (profile, ref) => othersIn(profile, ref).get(model), locked,
      effectiveProfiles ? { profiles: effectiveProfiles(strict), ...(strict ? { strict: true } : {}) } : undefined,
    )
  }
  const accountsOn = () => (linesRef?.enabledEndpoints() ?? []).flatMap(ep => {
    const ref = actualRef(ep, registry), profile = ref === undefined ? undefined : providers()?.[ref]
    if (ref === undefined || !profile || linesRef?.billingOf(ep.route) !== 'subscription') return []
    const ch = registry.matchProvider(ref, profile)
    if (registry.get(ep.route)?.custom && ch?.id !== ep.route) return []
    const service = !ch?.custom && (profile.api ?? 'openai-completions') === 'openai-completions' ? ch?.id : undefined
    return [{ ref, profile, ep, service }]
  })
  const askOllama = (): Promise<void> => {
    const one = ollamaOffer || asking || performance.now() < askAgainAt ? undefined : accountsOn().find(a => a.service === DISCOVER_ROUTE)
    if (!one) return asking ?? Promise.resolve()
    const seq = providerSeq
    return asking = (async () => {
      try {
        await readGoModels()
        const { baseURL, api } = one.profile as { baseURL: string; api: string }
        const found = await withTimeoutSignal(8000, endSignal, s => ctx.llm.discoverModels(PROVIDERS_NS, { provider: one.ref, baseURL, api }, s))
        if (seq !== providerSeq) return
        ollamaOffer = new Map(found.map(({ id, name }) => { const key = modelKey(id, name); return [key, { id, name: goOffer.get(key)?.name ?? name }] }))
      } catch { if (seq === providerSeq) askAgainAt = performance.now() + 60_000 } finally { if (seq === providerSeq) asking = undefined }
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
    for (const a of accounts) for (const [id, { name }] of othersIn(a.profile, a.ref)) {
      try { profileOf(a.ep, id) } catch { continue }
      has(id, name ?? (a.service === DISCOVER_ROUTE ? ollamaOffer?.get(id)?.name : undefined), a.ep.group)
    }
    for (const [id, name] of ticked) if (!rows.has(id)) rows.set(id, row(id, name))
    return [...rows.values()].filter(r => r.on || r.groups.length)
  }

  let windowSeq = 0, planSeq = 0, offPlan: (() => void) | undefined
  ctx.on('llm/adapters-updated', () => { windowSeq++; discoveryDirty = true; linesRef?.invalidateQuotaProofs('adapters') })
  ctx.on('loader/volatile-update' as never, (() => linesRef?.invalidateQuotaProofs()) as never, { global: true })
  const cachedWindows = new Map<string, Windows>()
  let discoveryDirty = true
  let providerSeq = 0
  let cachedDiscovery: { rows: Record<string, StoredProviderProfile> | undefined; discovered: DiscoveredChannel[] } | undefined
  const windowsOf = () => `${providerSeq}:${windowSeq}:${planSeq}:`, currentWindowKey = () => `${windowsOf()}${linesRef?.pickVersion() ?? 0}`
  const invalidateDiscovery = () => {
    discoveryDirty = true
    providerSeq++
    ollamaOffer = asking = undefined
    askAgainAt = 0
    modelsIn = new WeakMap()
    linesRef?.checkLinesChanged()
  }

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

  const references = (fresh = false) => referenceCheck(providers, effectiveProfiles?.(fresh), othersIn, profileOf)
  const syncDiscovery = (force = false): DiscoveredChannel[] => {
    linesRef?.syncPlan()
    const rows = providers() as Record<string, StoredProviderProfile> | undefined
    if (!force && !discoveryDirty && cachedDiscovery && !store.unreadable && cachedDiscovery.rows === rows) return cachedDiscovery.discovered
    if (store.unreadable) { setBindings(store.read().endpoints); if (!store.unreadable) linesRef?.reload() }
    const currentEndpoints = linesRef ? linesRef.endpointPlan().endpoints : store.read().endpoints
    setBindings(currentEndpoints)
    if (!store.unreadable) {
      if (linesRef && !linesRef.isOfficialEnabled()) officialLocks.clear()
      else officialLocks.seedFromPlan(currentEndpoints, registry, rows as Record<string, Profile> | undefined)
    }
    const boundProviders = new Map<string, { route: string; enabled: boolean }>()
    for (const ep of currentEndpoints) {
      const ref = actualRef(ep, registry)
      if (ref) boundProviders.set(ref.toLowerCase(), { route: ep.route, enabled: ep.enabled })
    }
    const elsewhere = standaloneProviderIds(ctx as { llm?: { listConfigurableProviders?: () => unknown } })
    const discovered = discoverChannels(rows, registry, { boundProviders, references: references(), customFingerprint: pins?.fingerprint })
      .map(d => elsewhere.has(d.providerId) ? { ...d, elsewhere: true } : d)
    const officialRef = (rows && OFFICIAL_PROVIDER_IDS.find(id => Object.hasOwn(rows, id))) ?? DEEPSEEK_PROVIDER
    linesRef?.syncOfficialDefault(officialRef)
    discoveryDirty = false
    cachedDiscovery = { rows, discovered }
    return discovered
  }

  const meterProfile = (ep: EndpointConfig, strict = false) => {
    try { return profileOf(ep, LIVE_MODEL, strict) } catch (err) {
      if (!(err instanceof Error) || err.message !== 'MODEL_NOT_CONFIGURED' || !isSubscriptionChannel(registry.get(ep.route))) throw err
      const rows = providers(), ref = actualRef(ep, registry), profile = ref && rows?.[ref]
      if (!ref || !profile) throw err
      const effective = effectiveProfiles ? { profiles: effectiveProfiles(strict), ...(strict ? { strict: true } : {}) } : undefined
      let last: unknown = err
      for (const candidate of othersIn(profile, ref).values()) {
        try { return routeProfile(() => rows, ep, registry, account, () => candidate, undefined, effective) }
        catch (error) { last = error }
      }
      throw last
    }
  }
  const check = async (ep: EndpointConfig, signal: AbortSignal): Promise<LiveBinding> => {
    const { profile, target } = meterProfile(ep), at = Date.now()
    if (target.ref === ACCOUNT_PROVIDER) {
      const m = await withTimeoutSignal(8000, signal, s => account.balance(s))
      return {
        route: target.route, provider: target.ref, model: target.model, baseURL: target.baseURL, account: ACCOUNT_PROVIDER, checkedAt: at, eligible: m.eligible,
        ...(m.reason ? { reason: '官方余额不足' } : {}), ...(m.quotaUnknown ? { quotaUnknown: true } : {}),
        ...(m.balanceCny === undefined ? {} : { balanceCny: m.balanceCny }), ...(m.balanceUsd === undefined ? {} : { balanceUsd: m.balanceUsd }),
      }
    }
    const st = await withTimeoutSignal(8000, signal, s => reader.read(target, profile!, s))
    return projectQuotaBinding(target, st, at)
  }

  const keyStamp = async (ep: EndpointConfig, checking = false): Promise<string | undefined> => {
    const { target, ref } = consentIdentity(ep, checking, meterProfile, registry, providers, effectiveProfiles), kind = registry.get(ep.route)?.catalog?.credentialKind
    if (!ref || !keyNamed(ref) || !kind) return undefined
    const key = await waitFor(ctx.credentials.resolve(ref as Parameters<typeof ctx.credentials.resolve>[0]), { ms: 8000, signal: endSignal })
    const value: unknown = typeof key === 'symbol' ? undefined : key?.value
    if (isValidCredentialForKind(kind, value)) return planKey(target, ref, value)
    if (!checking && typeof value === 'string' && value.trim()) {
      const code = !/^[!-~]+$/.test(value) ? 'INVALID_CREDENTIAL_CHARS' : 'INVALID_CREDENTIAL_KIND'
      throw Object.assign(Error(code), { code })
    }
    return undefined
  }
  const credentialCheck = async (ep: EndpointConfig) => {
    const { profile, target } = meterProfile(ep, true)
    const ch = registry.get(ep.route), ref = profile?.apiKeyEnv, kind = ch?.catalog?.credentialKind ?? 'bearer'
    if (!ref || !keyNamed(ref)) return { valid: false }
    const key = await waitFor(ctx.credentials.resolve(ref as Parameters<typeof ctx.credentials.resolve>[0]), { ms: 8000, signal: endSignal })
    const raw = typeof key === 'symbol' ? undefined : key?.value
    const token = typeof raw === 'string' ? (ch?.catalog ? raw : raw.trim()) : ''
    if (!isValidCredentialForKind(kind, token)) return { valid: false }
    const authorize: SendAuthorization = (headers, lease) => {
      const live = effectiveProfiles?.(true)?.get(lease.provider)
      if (!live || live.apiKeyEnv !== ref || target.ref !== lease.provider || target.baseURL !== lease.baseURL
        || !effectiveProfileMatches({ ...target, model: lease.model }, live, registry)) return false
      return bindAuthorization(headers, token)
    }
    return { valid: true, account: reader.identify(token), authorize, stamp: () => planKey(target, ref, token) }
  }
  const canRestoreDefault = (choice: ModelChoice, bareModels?: (provider: string) => ReadonlySet<string> | undefined,
    profiles = effectiveProfiles?.(true), token?: string): boolean => isRestorableSubscription(choice, {
    registry, host: rootCtx as unknown as DefaultModelHost, bareModels, effectiveProfiles: () => profiles,
    hasVerifiedMeter: (route, provider, baseURL) => linesRef?.hasVerifiedMeter(route, provider, baseURL, token) === true,
  })
  const verifyRestoreDefault = async (choice: ModelChoice): Promise<boolean> => {
    // An update can run while this plugin is live. Removal can finish after it is gone.
    const current = () => readLiveSnapshot(rootCtx as never)?.effective
    const before = current(), row = before?.get(choice.provider)
    if (!row || !canRestoreDefault(choice, undefined, before)) return false
    const saved = structuredClone(row)
    const kind = registry.matchProvider(choice.provider, saved)?.catalog?.credentialKind ?? 'bearer'
    const ref = saved.apiKeyEnv as Parameters<typeof ctx.credentials.resolve>[0]
    const key = await waitFor(rootCtx.credentials.resolve(ref), { ms: 2000 })
    const value = typeof key === 'symbol' ? undefined : key?.value
    if (!isValidCredentialForKind(kind, value)) return false
    const after = current()
    return !!after && isDeepStrictEqual(after.get(choice.provider), saved) && canRestoreDefault(choice, undefined, after, value)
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
    attachLines(lines: Lines) {
      linesRef = lines; offPlan?.(); offPlan = lines.onPlanChanged?.(() => { planSeq++ })
      attachWarmLines(ctx, lines)
      if (!ctx.credentials?.readRecord) return
      const quota = watchQuotaCredentials(ctx.credentials, lines, () => {
        const endpoints = lines.endpointPlan().endpoints.filter(ep => registry.get(ep.route)?.catalog?.quotaCredential)
        if (store.unreadable || store.incomplete) return
        const rows = providers(), effective = effectiveProfiles?.()
        if (!rows) return
        return endpoints.flatMap(ep => {
          const provider = actualRef(ep, registry), ref = provider && (effectiveProfiles ? effective?.get(provider) : rows[provider])?.apiKeyEnv
          return provider ? [{ id: ep.id, provider, ref: typeof ref === 'string' ? ref : undefined }] : []
        })
      }, () => {
        const rows = providers(), effective = effectiveProfiles?.()
        // An empty directory during adapter startup cannot prove an unplanned account was removed.
        if (!rows || !Object.keys(rows).length || (effectiveProfiles && !effective?.size)) return
        return [...Object.keys(rows), ...(effective?.keys() ?? [])]
      })
      ctx.on('settings/document-updated', quota.sync)
      ctx.on('credentials/record-updated', key => quota.changed(key))
      ctx.on('credentials/reference-updated', ref => { void quota.referenceChanged(ref) })
    },
    check, keyStamp, credentialCheck, identifyCredential: (v: string) => reader.identify(v), canRestoreDefault, verifyRestoreDefault,
    hasLinkable: (workRoutes?: ReadonlySet<string>) => syncDiscovery().some(d => isReusableDiscovered(d) && (!workRoutes || workRoutes.has(d.route!))),
    profileOf, readGoModels, askOllama, modelRows, ensureWindows, syncDiscovery, references, invalidateDiscovery, completeProfiles, completeQuietly,
    resetModelsCache() { modelsIn = new WeakMap() },
    getProviderSeq: () => providerSeq, isDiscoveryDirty: () => discoveryDirty, hasProfilesRead: () => profilesRead, getAskFill: () => askFill as ReadonlySet<string>,
    needsWindows: (model: string | undefined) => cachedWindows.get(model ?? LIVE_MODEL)?.key !== currentWindowKey(),
    contextWindow: (ep: EndpointConfig, model = LIVE_MODEL) => cachedWindows.get(model)?.key === currentWindowKey() ? cachedWindows.get(model)?.map.get(ep.id) : undefined,
    lastWindow: (ep: EndpointConfig, model = LIVE_MODEL) => cachedWindows.get(model)?.key.startsWith(windowsOf()) ? cachedWindows.get(model)?.map.get(ep.id) : undefined,
    subWindows: (model = LIVE_MODEL): ReadonlyMap<string, number> | undefined => {
      const hit = cachedWindows.get(model); if (!hit?.key.startsWith(windowsOf())) return undefined
      return new Map([...hit.map].filter(([id]) => linesRef?.enabledEndpoints().some(ep => ep.id === id && linesRef?.billingOf(ep.route) === 'subscription')))
    },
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
      if (!writeUnversioned(modelsFile, Object.fromEntries(next))) throw Error('设置没存上：磁盘写不进去。请稍后再点一次')
      ticked = next
      ctx.emit('llm/models-updated', LIVE_PROVIDER)
    },
    loginPays: () => Boolean(linesRef?.isOfficialEnabled() && linesRef.endpointPlan().endpoints.some(e =>
      e.enabled && isOfficialBalanceRoute(e.route) && officialLocks.get(e.id) === ACCOUNT_PROVIDER)),
    dispose() { offPlan?.(); offPlan = undefined; cachedWindows.clear(); cachedDiscovery = undefined },
  }
}
