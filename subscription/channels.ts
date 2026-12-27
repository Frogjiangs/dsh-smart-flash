/**
 * Flash 1214 · 可扩展线路登记表与自动识别（0.5.0 L1 档案驱动）。
 *
 * Pure data + pure functions: zero `node:*` imports, erasable TS syntax only, so the Host,
 * `native.mjs`, `scripts/check-subscription.mjs` and the browser client bundle share one definition.
 */

import {
  ACCOUNT_PROVIDER, BUILTIN_PROFILE_DEFS, DEEPSEEK_CHAT_URL, DEEPSEEK_PROVIDER, DEFAULT_ROUTE_SAFETY,
  GO_CHAT_URL, GO_FLASH_MODEL, GO_ORIGIN, GO_PROVIDER, GO_SNAPSHOT,
  OFFICIAL_BALANCE_ROUTE, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER,
  matchCustomHost,
  type BuiltinProfileDef, type ProfileBillingKind, type ProfileLimitSource, type ProfileQuotaKind,
} from './profiles/builtin.ts'
import { hideSecrets, typedKey } from './secret-shape.ts'

export {
  ACCOUNT_PROVIDER, DEEPSEEK_CHAT_URL, DEEPSEEK_PROVIDER, DEFAULT_ROUTE_SAFETY,
  GO_CHAT_URL, GO_FLASH_MODEL, GO_ORIGIN, GO_PROVIDER, GO_SNAPSHOT,
  OFFICIAL_BALANCE_ROUTE, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER,
}

export type BillingKind = ProfileBillingKind
export type LimitSource = ProfileLimitSource
export type QuotaKind = ProfileQuotaKind
export const LIVE_PROVIDER_ID = 'smart-flash-live'
export const LIVE_MODEL_ID = 'flash-1214'
export const QUOTA_UNKNOWN = '查不到额度'
export const QUOTA_UNKNOWN_TEXT = `${QUOTA_UNKNOWN}，发出去才知道够不够`
export const CUSTOM_PAYG_UNAVAILABLE = '暂不支持第三方按量计费，无法加入选路。'
export const isOfficialBalanceRoute = (route: unknown): route is typeof OFFICIAL_BALANCE_ROUTE => route === OFFICIAL_BALANCE_ROUTE
/** Registered routes include disabled custom accounts so their bindings remain visible. */
export const isAllowedChannel = (channel: Pick<ChannelDescriptor, 'id' | 'billing' | 'custom'> | undefined): boolean =>
  channel !== undefined && (channel.billing === 'subscription' || channel.id === OFFICIAL_BALANCE_ROUTE || channel.custom === true)

export type ChannelMatchRule = {
  readonly providerIds?: readonly string[]; readonly baseURLs?: readonly string[]
  readonly apis?: readonly string[]; readonly allowBuiltinBare?: boolean
}
export type ChannelDescriptor = {
  readonly id: string; readonly name: string; readonly shortName: string; readonly defaultProvider?: string
  readonly match: ChannelMatchRule; readonly modelIds: readonly string[]; readonly approvedBaseURLs: readonly string[]
  readonly quota: QuotaKind; readonly billing: BillingKind
  readonly defaultLimit: number; readonly limitSource: LimitSource; readonly safetyLimit: number
  readonly sessionHeader?: string; readonly snapshotCheck?: BuiltinProfileDef['snapshotCheck']
  readonly core?: boolean; readonly custom?: true
}
export type StoredProviderProfile = {
  name?: unknown; displayName?: unknown; api?: unknown; baseURL?: unknown
  apiKeyEnv?: unknown; headers?: unknown; models?: unknown
}
export type DiscoveryStatus = 'auto-enrolled' | 'opt-in-required' | 'excluded'
export type DiscoveredChannel = {
  providerId: string; name: string; route?: string; model?: string
  billing: BillingKind; quota: QuotaKind; status: DiscoveryStatus; reason?: string
  limit: number; limitSource: LimitSource; bound?: boolean; enabled?: boolean
}
export type ModelMatch =
  | { kind: 'confirmed'; model: string } | { kind: 'unconfirmed'; model: string; reason: string }
  | { kind: 'mismatch'; model: string; reason: string } | { kind: 'none'; reason: string }

const RESERVED_ROUTES: ReadonlySet<string> = new Set(['auto', 'official'])
const ROUTE_ID_RE = /^(?=.*[a-z])[a-z0-9][a-z0-9-]{0,31}$/
const SECRET_PREFIX_RE = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|akia|eyj)[-_]/i
export const SUPPORTED_NEW_APIS: ReadonlySet<string> = new Set(['openai-completions'])
export const UNSUPPORTED_API_REASON = '这种接口这一版还没支持'
export const isLiveRouteId = (value: unknown): value is string =>
  typeof value === 'string' && ROUTE_ID_RE.test(value) && !RESERVED_ROUTES.has(value) && !SECRET_PREFIX_RE.test(value)
export const isLivePickValue = (value: unknown): value is string => value === 'auto' || isLiveRouteId(value)
export const providerNamed = (id: unknown): boolean => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id)
export const keyNamed = (env: unknown): boolean => typeof env === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(env)
export const stripTrailingSlashes = (url: string): string => url.replace(/\/+$/, '')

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
const toChannelDescriptor = (d: BuiltinProfileDef): ChannelDescriptor => freezeChannel({
  id: d.id, name: d.name, shortName: d.shortName, match: d.match, modelIds: d.modelIds,
  approvedBaseURLs: d.approvedBaseURLs, quota: d.quota, billing: d.billing, defaultLimit: d.defaultLimit,
  limitSource: d.limitSource, safetyLimit: d.safetyLimit,
  ...(d.defaultProvider !== undefined ? { defaultProvider: d.defaultProvider } : {}),
  ...(d.sessionHeader !== undefined ? { sessionHeader: d.sessionHeader } : {}),
  ...(d.snapshotCheck !== undefined ? { snapshotCheck: d.snapshotCheck } : {}),
  ...(d.core !== undefined ? { core: d.core } : {}),
})
/** Built-in channel registry projected from declarative `profiles/builtin.ts`. */
export const BUILTIN_CHANNELS: readonly ChannelDescriptor[] = Object.freeze(BUILTIN_PROFILE_DEFS.map(toChannelDescriptor))

export type ChannelRegistry = {
  /** DSH ids explicitly added by the owner. Only their custom keys are read to redact an error. */
  readonly boundCustom?: () => ReadonlySet<string>
  /** Bound custom DSH provider ids whose baseURL drifted from their pinned approved URL. */
  readonly driftedCustom?: () => ReadonlySet<string>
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
const unsafeHeader = /^(?:authorization|proxy-authorization|host|cookie|x-api-key|api-key|x-auth-token|x-access-token|x-secret-key|x-token|x-goog-api-key|anthropic-api-key|ocp-apim-subscription-key)$/i
const OFFICIAL_API_HOST = new URL(DEEPSEEK_CHAT_URL).hostname.toLowerCase()

function parseIPv4(host: string): readonly [number, number, number, number] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4 || !parts.every(p => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return undefined
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])]
}

const isForbiddenIPv4 = (a: number, b: number, c: number): boolean =>
  a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
  || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
  || (a === 192 && (b === 168 || (b === 0 && c === 0))) || (a === 198 && (b === 18 || b === 19)) || a >= 224

function parseIPv6(host: string): number[] | undefined {
  let addr = host
  if (addr.includes('.')) {
    const colon = addr.lastIndexOf(':')
    const v4 = colon >= 0 ? parseIPv4(addr.slice(colon + 1)) : undefined
    if (!v4) return undefined
    addr = `${addr.slice(0, colon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const parsePart = (s: string) => !s ? [] : s.split(':').map(p => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : -1))
  const left = parsePart(halves[0]!), right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (left.includes(-1) || right.includes(-1)) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const fill = 8 - left.length - right.length
  return fill >= 1 ? [...left, ...new Array<number>(fill).fill(0), ...right] : undefined
}

function isForbiddenHost(host: string, allowOfficial = false): boolean {
  if (!host || (!allowOfficial && (host === OFFICIAL_API_HOST || host.startsWith(OFFICIAL_API_HOST + '.'))) || host === 'localhost' || host === 'metadata.goog'
    || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
    || host.endsWith('.metadata.goog') || host.endsWith('.localdomain') || host.endsWith('.home.arpa')) return true
  const v4 = parseIPv4(host)
  if (v4) return isForbiddenIPv4(v4[0], v4[1], v4[2])
  if (!host.includes(':')) return !host.includes('.')
  const g = parseIPv6(host)
  if (!g) return true
  const zero = (from: number, to: number) => g.slice(from, to).every(n => n === 0)
  const mappedV4 = () => isForbiddenIPv4(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8)
  if (zero(0, 6)) return (zero(6, 8) || (g[6] === 0 && g[7] === 1)) ? true : mappedV4()
  if ((zero(0, 5) && g[5] === 0xffff) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0)
    || (g[0] === 0x0064 && g[1] === 0xff9b && zero(2, 6))) return mappedV4()
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true
  if (g[0] === 0x2002 && isForbiddenIPv4(g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8)) return true
  const hi = g[0]!
  return (hi & 0xfe00) === 0xfc00 || (hi & 0xffc0) === 0xfe80 || (hi & 0xffc0) === 0xfec0 || (hi & 0xff00) === 0xff00
}

function publicHttpsURL(raw: unknown, allowOfficial = false): string | undefined {
  if (typeof raw !== 'string' || !/^https:\/\/[^/]/i.test(raw) || /[\s\\?#]|(?:\.|%2e){2}/i.test(raw)) return
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return
    const rawHost = url.hostname.toLowerCase().replace(/\.+$/, '')
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
    if (isForbiddenHost(host, allowOfficial)) return
    return stripTrailingSlashes(url.href)
  } catch { return }
}

/** HTTPS-only public baseURL guard: blocks plaintext http://, loopback, private LAN, cloud metadata SSRF, and official API spoofs. */
export const customBaseURL = (raw: unknown): string | undefined => publicHttpsURL(raw, false)

/** Reject plain http://, credentials in URL, path traversal, and loopback/private/metadata addresses. */
export const isSafePublicHttpsUrl = (raw: unknown): boolean => publicHttpsURL(raw, true) !== undefined

export function providerName(profile: StoredProviderProfile, fallback: string): string {
  for (const value of [profile.displayName, profile.name]) {
    const name = nonEmptyStr(value)
    if (name && !/[\p{C}:/\\@]|\bwww\.|\.[a-z]{2,}\b/iu.test(name) && !typedKey(name) && hideSecrets(name) === name)
      return [...name].slice(0, 60).join('').trim()
  }
  return fallback
}

export function unsafeHeaders(h: unknown): boolean {
  return h != null && (typeof h !== 'object' || Array.isArray(h) || Object.entries(h).some(([k, v]) =>
    !k || /\s/.test(k) || unsafeHeader.test(k) || typeof v !== 'string' || /[\r\n]/.test(v) || hideSecrets(v) !== v))
}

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
function customChannels(rows: Providers, bindings: Bindings, pinned: Map<string, string>) {
  const activeKeys = new Set<string>(), boundByProvider = new Map<string, { route: string; key: string }>()
  for (const e of bindings) {
    if (!e.providerRef || !isLiveRouteId(e.route) || DEFAULT_REGISTRY.get(e.route)) continue
    const lower = e.providerRef.toLowerCase(), key = `${e.route}\0${lower}`, bu = customBaseURL(e.baseURL)
    activeKeys.add(key); boundByProvider.set(lower, { route: e.route, key })
    if (bu && !pinned.has(key)) pinned.set(key, bu)
  }
  for (const k of [...pinned.keys()]) if (!activeKeys.has(k)) pinned.delete(k)
  const pinnedRouteUrl = new Map<string, string>([...pinned].map(([k, u]) => [k.slice(0, k.indexOf('\0')), u]))
  const groups = new Map<string, string[]>(), drifted = new Set<string>()
  for (const id of Object.keys(rows).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))) {
    const p = rows[id]
    if (!p || reserved(id) || DEFAULT_REGISTRY.matchProvider(id, p)) continue
    const url = customBaseURL(p.baseURL), b = boundByProvider.get(id.toLowerCase())
    const pin = b ? (pinned.get(b.key) ?? pinnedRouteUrl.get(b.route)) : undefined
    if (b && pin !== undefined && url !== pin) { drifted.add(id); continue }
    if (!url || customProblem(id, p, url) || BUILTIN_CHANNELS.some(c => c.approvedBaseURLs.includes(url))) continue
    const match = matchFlashModel(p.models, undefined, id)
    if (match.kind !== 'confirmed' && match.kind !== 'unconfirmed') continue
    if (b && !pinned.has(b.key)) { pinned.set(b.key, url); pinnedRouteUrl.set(b.route, url) }
    const list = groups.get(url) ?? []; list.push(id); groups.set(url, list)
  }
  const used = new Set([...BUILTIN_CHANNELS.map(c => c.id), ...bindings.map(e => e.route)])
  const byId = new Map<string, ChannelDescriptor>(), byProvider = new Map<string, ChannelDescriptor>()
  for (const [url, group] of groups) {
    const saved = bindings.find(e => e.providerRef && group.includes(e.providerRef) && isLiveRouteId(e.route)
      && !DEFAULT_REGISTRY.get(e.route) && !byId.has(e.route) && (!pinnedRouteUrl.has(e.route) || pinnedRouteUrl.get(e.route) === url))
    const ref = saved?.providerRef ?? group[0]!, id = saved?.route ?? freeRoute(ref, used)
    used.add(id)
    const name = providerName(rows[ref]!, ref), rule = customHostOf(url)
    const channel = freezeChannel({
      custom: true, id, name, shortName: [...name].slice(0, 10).join('').trim(), defaultProvider: ref,
      match: { baseURLs: [url], apis: [...SUPPORTED_NEW_APIS], allowBuiltinBare: false },
      approvedBaseURLs: [url], modelIds: [],
      quota: rule?.quota ?? 'none', billing: rule?.billing ?? 'payg', defaultLimit: rule?.defaultLimit ?? 2,
      limitSource: 'default', safetyLimit: DEFAULT_ROUTE_SAFETY, ...(rule?.sessionHeader ? { sessionHeader: rule.sessionHeader } : {}),
    })
    byId.set(id, channel)
    for (const provider of group) byProvider.set(provider, channel)
  }
  const bound = new Set(bindings.flatMap(e => e.providerRef && byProvider.get(e.providerRef)?.id === e.route ? [e.providerRef] : []))
  return { byId, byProvider, bound, drifted }
}

export function createChannelRegistry(readProviders?: () => Providers | undefined, readBindings?: () => Bindings): ChannelRegistry {
  if (readProviders) {
    const pinned = new Map<string, string>()
    let last: { fp: string; channels: ReturnType<typeof customChannels> } | undefined
    const current = () => {
      const rows = readProviders(), bindings = readBindings?.() ?? [], fp = registryFingerprint(rows, bindings)
      if (!last || last.fp !== fp) last = { fp, channels: customChannels(rows ?? {}, bindings, pinned) }
      return last.channels
    }
    return Object.freeze({
      boundCustom: () => current().bound,
      driftedCustom: () => current().drifted,
      dropUnknown(refs: readonly (string | undefined)[] = []) {
        const rows = readProviders(), drifted = rows && Object.keys(rows).some(id => id !== LIVE_PROVIDER_ID) ? current().drifted : undefined
        return !!drifted && !refs.some(id => !!id && !reserved(id) && !drifted.has(id) && Object.hasOwn(rows!, id) && customHostOf(rows![id]?.baseURL)?.billing === 'subscription')
      },
      list: () => [...BUILTIN_CHANNELS, ...current().byId.values()],
      get: (id: string) => DEFAULT_REGISTRY.get(id) ?? current().byId.get(id),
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
      if (url) for (const ch of all) if (ch.match.baseURLs?.includes(url)) return ch
      const lower = providerId.toLowerCase()
      for (const ch of all) {
        if (ch.match.providerIds?.some(p => p.toLowerCase() === lower)) {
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

const nonEmptyStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined
const VARIANT_SUFFIX_RE = /(?:[-_.:](?:fast|ultrafast|ultra-fast|spot|flex|batch|vision|free|tee|exp|preview))$/i
const CONFIRMED_1214_RE = /^deepseek[-_.]?v4[._p-]?1[-_.]?flash[-_.:]1214$/i
const FLASH_DATED_RE = /^deepseek[-_.]?v4(?:[._p-]?1)?[-_.]?flash[-_.:](\d{4})(?:[-_.:].*)?$/i
const FLASH_V41_BARE_RE = /^deepseek[-_.]?v4[._p-]?1[-_.]?flash$/i
const FLASH_V41_VARIANT_RE = /^deepseek[-_.]?v4[._p-]?1[-_.]?flash[-_.:](?:1214[-_.:])?(?:fast|ultrafast|ultra-fast|spot|flex|batch|vision|free|tee)/i
const FLASH_V4_RE = /^deepseek[-_.]?v4[-_.]?flash(?:[-_.:].*)?$/i
const ENDPOINT_ALIAS_RE = /^ep-[a-z0-9][a-z0-9._-]{2,}$/i
const FLASH_IN_TEXT_RE = /deepseek[-_.]?v4(?:[._p-]?1)?[-_.]?flash(?:[-_.:](?:\d{4}|fast|ultrafast|ultra-fast|spot|flex|batch|vision|free|tee|exp|preview))*/i
const KNOWN_ALIAS_IN_ID_RE = /(?:^|[-_.])(glm[-_.]?\d+(?:\.\d+)*|kimi(?:[-_.]?k\d+(?:\.\d+)*(?:[-_.]?pro)?)?)$/i

const modelTail = (id: string): string => { const c = id.trim().replace(/^~/, ''), i = c.lastIndexOf('/'); return i >= 0 ? c.slice(i + 1) : c }
const extractFlashTag = (text: string): string | undefined =>
  FLASH_IN_TEXT_RE.exec(text.trim().replace(/[\s()（）[\]【】/]+/g, '-').replace(/^-|-$/g, ''))?.[0]
const normalizeKnownAlias = (text: string): string | undefined => {
  const m = KNOWN_ALIAS_IN_ID_RE.exec(text)?.[1]
  return m ? m.toLowerCase().replace(/_+/g, '-').replace(/^(glm)(\d)/, '$1-$2') : undefined
}
function aliasLogicalKey(id: string, name?: string): string | undefined {
  const tail = modelTail(id), fromName = nonEmptyStr(name)
  const flashOf = (src: string) => {
    const f = extractFlashTag(src), hit = f ? classifyFlashTag(f, id, true) : undefined
    return hit?.kind === 'confirmed' || hit?.kind === 'unconfirmed' ? GO_FLASH_MODEL : f ? '' : undefined
  }
  if (fromName) {
    const f = flashOf(fromName)
    if (f !== undefined) return f || undefined
    const clean = fromName.replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
    const seg = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean
    const tokens = seg.toLowerCase().match(/[a-z0-9][a-z0-9._:-]*/g)
    if (tokens?.length) {
      const slug = tokens.join('-').replace(/(?::(?:cloud|latest)|-cloud)$/, '')
      if (/[a-z]/.test(slug)) return normalizeKnownAlias(slug) ?? slug
    }
  }
  const idF = flashOf(tail)
  return idF !== undefined ? (idF || undefined) : normalizeKnownAlias(tail)
}
export function modelKey(id: string, name?: string): string {
  const tail = modelTail(id)
  if (ENDPOINT_ALIAS_RE.test(tail)) { const mapped = aliasLogicalKey(id, name); if (mapped) return mapped }
  return tail.toLowerCase().replace(/(?::(?:cloud|latest)|-cloud)$/, '')
}

export type AccountModel = { id: string; name?: string; maxTokens?: number }
type ModelRow = AccountModel & { api?: string; contextWindow?: number }

/** What else than Flash 1214 an account can be asked over openai-completions, by {@link modelKey}. */
export function otherModels(profile: { api?: unknown; models?: unknown }, channel: ChannelDescriptor | undefined, ref: string, room: number,
  known: ReadonlyMap<string, ModelRow> = new Map()): Map<string, AccountModel> {
  const own = (Array.isArray(profile.models) ? profile.models : []).filter((m): m is ModelRow => nonEmptyStr((m as ModelRow | null)?.id) !== undefined)
  const bare = !channel || (channel.match.allowBuiltinBare === true && ref === channel.defaultProvider)
  const rows = own.length ? own : bare ? [...known.values()].filter(m => !VARIANT_SUFFIX_RE.test(m.id)) : []
  const out = new Map<string, AccountModel>()
  for (const { id, ...row } of rows) {
    const all = { ...known.get(id), ...row }, key = modelKey(id, all.name)
    if ((all.api ?? profile.api) !== 'openai-completions' || (all.contextWindow ?? Infinity) < room || key === LIVE_MODEL_ID || out.has(key)) continue
    if (['confirmed', 'unconfirmed'].includes(matchFlashModel([{ id, ...(all.name ? { name: all.name } : {}) }], channel, ref).kind)) continue
    out.set(key, { id, ...all.name ? { name: all.name } : {}, ...all.maxTokens ? { maxTokens: all.maxTokens } : {} })
  }
  return out
}

function classifyFlashTag(tag: string, modelId: string, allowConfirmed: boolean, coreModel?: string): ModelMatch | undefined {
  if (allowConfirmed && CONFIRMED_1214_RE.test(tag)) return { kind: 'confirmed', model: modelId }
  if (FLASH_V41_VARIANT_RE.test(tag) || (CONFIRMED_1214_RE.test(tag.replace(VARIANT_SUFFIX_RE, '')) && VARIANT_SUFFIX_RE.test(tag)))
    return { kind: 'mismatch', model: modelId, reason: `模型对不上：${modelId} 是加速、批量这类版本，不是标准的 Flash 1214。请到「设置 → 模型」核对模型名。` }
  const dated = FLASH_DATED_RE.exec(tag)
  if (dated) {
    if (dated[1] !== '1214') return { kind: 'mismatch', model: modelId, reason: `模型对不上：配置的是 ${dated[1]} 那一版，不是 1214。请到「设置 → 模型」核对模型名。` }
    return allowConfirmed ? undefined : { kind: 'mismatch', model: modelId, reason: `模型名与该线路要求不一致（需要 ${coreModel}）` }
  }
  if (FLASH_V41_BARE_RE.test(tag)) return { kind: 'unconfirmed', model: modelId, reason: '模型名里没写 1214，认不出是不是这一版。请到「设置 → 模型」核对模型名。' }
  if (FLASH_V4_RE.test(tag)) return { kind: 'mismatch', model: modelId, reason: '模型对不上：配置的是 DeepSeek V4 Flash，不是 V4.1 Flash 1214' }
  return undefined
}

/** Inspect whether a provider's models include confirmed DeepSeek V4.1 Flash 1214 (plus custom `ep-xxx` endpoint aliases). */
export function matchFlashModel(models: unknown, channel?: ChannelDescriptor, id: string | undefined = channel?.defaultProvider): ModelMatch {
  const list: { id: string; name?: string }[] = []
  if (Array.isArray(models) && models.length > 0) {
    for (const item of models) {
      const mid = item && typeof item === 'object' ? nonEmptyStr((item as { id?: unknown }).id) : undefined
      if (mid) list.push({ id: mid, name: nonEmptyStr((item as { name?: unknown }).name) })
    }
  } else if ((models == null || (Array.isArray(models) && models.length === 0)) && channel?.match.allowBuiltinBare && id === channel.defaultProvider) {
    return { kind: 'confirmed', model: channel.modelIds[0]! }
  }
  if (channel) for (const item of list) if (channel.modelIds.includes(item.id)) return { kind: 'confirmed', model: item.id }
  const allowGeneric = !channel || !channel.core, allowAlias = !channel || channel.custom === true
  let unconfirmed: { model: string; reason: string } | undefined, aliasConfirmed: string | undefined
  let aliasUnconfirmed: { model: string; reason: string } | undefined, mismatch: { model: string; reason: string } | undefined
  for (const item of list) {
    const tail = modelTail(item.id), hit = classifyFlashTag(tail, item.id, allowGeneric, channel?.modelIds[0])
    if (hit) {
      if (hit.kind === 'confirmed') return hit
      if (hit.kind === 'unconfirmed') unconfirmed ??= { model: hit.model, reason: hit.reason }
      else if (hit.kind === 'mismatch') mismatch ??= { model: hit.model, reason: hit.reason }
      continue
    }
    if (!allowAlias) continue
    const isEp = ENDPOINT_ALIAS_RE.test(tail)
    const flashTag = (item.name ? extractFlashTag(item.name) : undefined) ?? (isEp ? extractFlashTag(tail) : undefined)
    if (flashTag) {
      const ahit = classifyFlashTag(flashTag, item.id, true)
      if (ahit?.kind === 'confirmed') aliasConfirmed ??= ahit.model
      else if (ahit?.kind === 'unconfirmed') aliasUnconfirmed ??= { model: ahit.model, reason: '模型别名未标注 1214，请在自定义供应商中确认其指向 Flash 1214。' }
      else if (ahit?.kind === 'mismatch') mismatch ??= { model: ahit.model, reason: ahit.reason }
      continue
    }
    if (isEp && !aliasLogicalKey(item.id, item.name))
      aliasUnconfirmed ??= { model: item.id, reason: '模型别名未写明 1214，请在自定义供应商中确认其指向 Flash 1214。' }
  }
  if (aliasConfirmed && channel?.custom) return { kind: 'confirmed', model: aliasConfirmed }
  if (unconfirmed) return channel?.custom ? { kind: 'confirmed', model: unconfirmed.model } : { kind: 'unconfirmed', ...unconfirmed }
  if (aliasConfirmed) return { kind: 'unconfirmed', model: aliasConfirmed, reason: '模型别名仅在自定义供应商手动加入后生效。' }
  if (aliasUnconfirmed) return channel?.custom ? { kind: 'confirmed', model: aliasUnconfirmed.model } : { kind: 'unconfirmed', ...aliasUnconfirmed }
  if (mismatch) return { kind: 'mismatch', ...mismatch }
  return { kind: 'none', reason: '模型对不上：未配置 DeepSeek V4.1 Flash 1214' }
}

export const channelDisplayName = (route: string, registry: ChannelRegistry = DEFAULT_REGISTRY): string => registry.get(route)?.name ?? route
export const channelShortName = (route: string, registry: ChannelRegistry = DEFAULT_REGISTRY): string =>
  registry.get(route)?.shortName ?? [...route].slice(0, 10).join('')

/** A configured provider held against its channel: single judgment shared by sending and discovery. */
export function readProfile(id: string, profile: StoredProviderProfile, channel: ChannelDescriptor) {
  const { api, baseURL, headers } = profile
  const url = channel.custom ? customBaseURL(baseURL)
    : typeof baseURL === 'string' && baseURL === baseURL.trim() ? stripTrailingSlashes(baseURL) : undefined
  const bare = channel.match.allowBuiltinBare === true && id === channel.defaultProvider && !api && !baseURL
  return {
    ownHeaders: channel.custom ? unsafeHeaders(headers) : !!headers && Object.keys(headers).length > 0,
    model: matchFlashModel(profile.models, channel, id),
    unsupported: channel.core !== true && typeof api === 'string' && !SUPPORTED_NEW_APIS.has(api),
    protocol: bare || (typeof api === 'string' && (channel.match.apis ?? ['openai-completions']).includes(api)),
    baseURL: bare ? channel.approvedBaseURLs[0] : url && channel.approvedBaseURLs.includes(url) ? url : undefined,
  }
}

/** Scan DSH `llm-pi-ai.providers` for built-in subscription channels and opt-in custom channels. */
export function discoverChannels(
  providers: Record<string, StoredProviderProfile> | undefined,
  registry: ChannelRegistry = DEFAULT_REGISTRY,
  options: { boundProviders?: ReadonlyMap<string, { route: string; enabled: boolean }> } = {},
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
        const match = matchFlashModel(profile.models, channel, id)
        const empty = !profile.models || (Array.isArray(profile.models) && !profile.models.length)
        if (!bound && !drifted && match.kind === 'none' && !(empty && profile.baseURL)) continue
        const reason = drifted ? '供应商地址已变更，旧绑定已失效。'
          : customProblem(id, profile, customBaseURL(profile.baseURL))
            ?? (empty ? '还没添加模型，请到「设置 → 模型」添加 Flash' : match.kind !== 'confirmed' ? match.reason
              : !channel ? '请检查供应商地址' : undefined)
        out.push({
          providerId: id, name: providerName(profile, id), billing: channel?.billing ?? 'payg', quota: channel?.quota ?? 'none',
          limit: channel?.defaultLimit ?? 2, limitSource: 'default', bound: !!bound, enabled: bound?.enabled ?? false,
          ...match.kind !== 'none' ? { model: match.model } : {},
          ...reason ? { status: 'excluded', reason }
            : channel!.billing !== 'subscription' ? { status: 'excluded', route: channel!.id, enabled: false, reason: CUSTOM_PAYG_UNAVAILABLE }
            : { status: 'opt-in-required', route: channel!.id, reason: '自定义供应商，默认关闭；点击加入后参与选路' },
        })
        continue
      }
    }
    if (!channel || channel.billing !== 'subscription') continue
    const displayOwn = nonEmptyStr(profile.displayName) ?? nonEmptyStr(profile.name)
    const name = (displayOwn ? [...displayOwn].slice(0, 60).join('') : undefined) ?? channel.name
    const has = readProfile(id, profile, channel)
    const shape = !providerNamed(id) ? '这个名称用不了，不参与自动选路'
      : !keyNamed(profile.apiKeyEnv) ? '密钥没填或格式不对，不参与自动选路'
      : has.ownHeaders ? '供应商配置包含自定义请求头，不参与自动选路' : undefined
    const reason = shape ?? (has.model.kind !== 'confirmed' ? has.model.reason
      : has.unsupported ? UNSUPPORTED_API_REASON
      : !has.protocol ? '协议不受支持，不参与自动选路'
      : has.baseURL === undefined ? '供应商地址不是获准入口，不参与自动选路' : undefined)
    out.push({
      providerId: id, name, billing: channel.billing, quota: channel.quota, limit: channel.defaultLimit, limitSource: channel.limitSource,
      ...(shape || has.model.kind === 'none' ? {} : { model: has.model.model }),
      ...(reason !== undefined ? { status: 'excluded', reason, ...registry.boundCustom && bound ? { bound: true } : {} }
        : { status: 'auto-enrolled', route: channel.id, ...(bound ? { bound: true, enabled: bound.enabled } : { bound: false, enabled: true }) }),
    })
  }
  return out
}
