/**
 * Pure URL/SSRF guards, custom-provider validation, and Flash 1214 model-matching helpers
 * for `subscription/channels.ts`. Zero `node:*` imports; erasable TS syntax only.
 */
import { DEEPSEEK_CHAT_URL, GO_FLASH_MODEL } from './profiles/builtin.ts'
import type { ChannelDescriptor, StoredProviderProfile } from './quota-dto.ts'
import { hideSecrets, typedKey } from './secret-shape.ts'

export const LIVE_MODEL_ID = 'flash-1214'
/** The least a line must offer to be used, and what is declared while no line can be read. */
export const LIVE_CONTEXT_WINDOW = 128_000
export const SUPPORTED_NEW_APIS: ReadonlySet<string> = new Set(['openai-completions'])
export const UNSUPPORTED_API_REASON = '这种接口这一版还没支持'

export type ModelMatch =
  | { kind: 'confirmed'; model: string } | { kind: 'unconfirmed'; model: string; reason: string }
  | { kind: 'mismatch'; model: string; reason: string } | { kind: 'none'; reason: string }

export type AccountModel = { id: string; name?: string; maxTokens?: number }
type ModelRow = AccountModel & { api?: string; contextWindow?: number }

export const nonEmptyStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined
export const providerNamed = (id: unknown): boolean => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id)
export const keyNamed = (env: unknown): boolean => typeof env === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(env)
export const stripTrailingSlashes = (url: string): string => url.replace(/\/+$/, '')

/** The chat SDK removes exactly one final slash before appending its request path. */
export const chatBaseURL = (url: string): string => url.endsWith('/') ? url.slice(0, -1) : url

export function modelBaseMatches(models: unknown, selected: string | undefined, base: string | undefined): boolean {
  return !selected || !Array.isArray(models) || models.every(m => typeof m?.id !== 'string' || m.id.trim() !== selected
    || m.baseURL === undefined || (typeof m.baseURL === 'string' && chatBaseURL(m.baseURL) === base))
}

const ADDR_TLD = /[A-Za-z0-9-]\.(?:com|net|org|io|ai|dev|app|cloud|cn|co|me|xyz|local|internal|lan|home|run|sh|so|top|tech|info|site|online)(?![A-Za-z0-9-])/i
const ADDR_PORT = /(?:端口|\bport)\s*[:：#]?\s*\d{2,5}|(?:^|\D)(?:11434|8080|8000|8443|8888|3000|5000|9000)(?!\d)/i
export const addressLike = (text: string): boolean => /[:/\\@]/.test(text) || /^www\./i.test(text)
  || /(?:^|[^A-Za-z0-9-])localhost(?![A-Za-z0-9-])/i.test(text) || /(?:^|\D)\d{1,3}(?:\.\d{1,3}){3}(?!\d)/.test(text)
  || ADDR_TLD.test(text) || ADDR_PORT.test(text)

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

/** What else than Flash 1214 an account can be asked over openai-completions, by {@link modelKey}. */
export function otherModels(profile: { api?: unknown; models?: unknown }, channel: ChannelDescriptor | undefined, ref: string, room: number,
  known: ReadonlyMap<string, ModelRow> = new Map()): Map<string, AccountModel> {
  const own = (Array.isArray(profile.models) ? profile.models : []).filter((m): m is ModelRow => nonEmptyStr((m as ModelRow | null)?.id) !== undefined)
  const bare = !channel || (channel.match.allowBuiltinBare === true && ref === channel.defaultProvider)
  const rows = own.length ? own : bare ? [...known.values()].filter(m => !VARIANT_SUFFIX_RE.test(m.id)) : []
  const out = new Map<string, AccountModel>()
  for (const { id: rawId, ...row } of rows) {
    const id = rawId.trim()
    if (channel?.catalog && !channel.catalog.supportedModelIds.includes(rawId)) continue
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
  if (channel?.catalog) {
    const hit = list.find(m => channel.catalog!.flash1214Ids.includes(m.id))
    if (hit) return { kind: 'confirmed', model: hit.id }
    // Diagnose variants without ever admitting a model outside this plan's exact list.
    if (channel.catalog.flash1214Ids.length) for (const { id } of list) {
      const issue = classifyFlashTag(modelTail(id), id, false, channel.catalog.flash1214Ids[0])
      if (issue && issue.kind !== 'confirmed') return issue
    }
    return { kind: 'none', reason: '未配置此套餐支持的标准 Flash 1214 模型。' }
  }
  if (channel) {
    for (const item of list) if (channel.modelIds.includes(item.id) || channel.flashAliases?.includes(item.id)) return { kind: 'confirmed', model: item.id }
  }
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
