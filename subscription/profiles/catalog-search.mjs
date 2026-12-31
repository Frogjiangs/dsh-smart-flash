import { CATALOG_PROFILES_0615, getCatalogProfile } from './catalog-0615.mjs'
import { guideFor } from './plan-guide.mjs'

// Search the links already bundled with each plan. Keep paths case-sensitive and preserve shared pages.
const byHost = new Map(), byPage = new Map()
function add(index, key, plan) {
  const prior = index.get(key) ?? []
  if (!prior.includes(plan)) index.set(key, Object.freeze([...prior, plan]))
}
function pageKey(input) {
  const name = input.trim().replace(/^https:\/\//i, '')
  const slash = name.indexOf('/')
  const host = (slash < 0 ? name : name.slice(0, slash)).toLowerCase()
  const path = slash < 0 ? '' : name.slice(slash).replace(/\/$/, '')
  return host + path
}

// A new subpage on the console may not have a catalog entry yet. It is still a webpage.
const bailianConsoles = new Set(CATALOG_PROFILES_0615
  .filter(p => p.overageWarning === 'interactive-coding-tools-only' && p.keyPage)
  .map(p => new URL('https://' + p.keyPage).origin))
export const isBailianConsole = origin => bailianConsoles.has(origin)

for (const profile of CATALOG_PROFILES_0615) {
  const guide = guideFor(profile.id)
  const links = guide ? guide.links.map(link => link.href) : []
  if (profile.keyPage) links.push('https://' + profile.keyPage)
  if (guide?.rate?.source) links.push(guide.rate.source)
  for (const fee of guide?.fees ?? []) if (fee.source) links.push(fee.source)
  for (const link of links) {
    const url = new URL(link)
    add(byPage, pageKey(url.href), profile)
    add(byPage, pageKey(url.origin + url.pathname), profile)
    // The bare domain behind www. or platform. is the same website, not a chat API.
    if (guide) for (const host of [url.hostname, url.hostname.replace(/^(?:www|platform)\./, '')]) add(byPage, host, profile)
  }
  if (!guide) continue
  for (const link of [...profile.exactBases, ...links]) add(byHost, new URL(link).hostname, profile)
  for (const word of profile.intro?.keywords ?? []) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(word)) add(byHost, word.toLowerCase(), profile)
  }
}

// A chat address takes precedence even if a future guide also links to it.
for (const p of CATALOG_PROFILES_0615) for (const base of p.exactBases) byPage.delete(pageKey(base))

/** Only a known page or its website root. Never infer an API path from a domain. */
export function plansForPage(input) {
  const key = pageKey(input)
  return byPage.get(key) ?? (key.startsWith('www.') ? byPage.get(key.slice(4)) : undefined)
}

export function plansForHost(query) {
  const host = query.trim().toLowerCase().replace(/\/$/, '')
  return byHost.get(host) ?? plansForPage(query)
}

export function isGoRoute(routeOrId) {
  return routeOrId === 'go' || routeOrId === 'opencode-go'
}

/** What the add dialog says about a plan: its catalog entry's own `intro`, plus where its key is made. */
export function providerSearchMeta(routeOrId) {
  const plan = getCatalogProfile(routeOrId)
  return plan?.intro && { ...plan.intro, ...(plan.keyPage ? { keyPage: plan.keyPage } : {}) }
}

// One region has several everyday names. The plan's own variant decides which it is.
const REGIONS = [
  [/^cn\b/, /中国(?:大陆)?[区版站]?|国内[区版站]?|国区|大陆[区版站]?|\bchina\b/g],
  [/^(?:intl|global|sgp|ams|ap)\b/, /国际[区版站]?|海外[区版站]?|国外[区版站]?|境外|\b(?:global|international|overseas)\b/g],
]

/** Match "阶跃海外" or "小米mimo" against catalog text only. An account name the user chose stays literal. */
function describesPlan(plan, text, query) {
  for (const [variant, names] of REGIONS) {
    const rest = query.replace(names, ' ')
    if (rest !== query && !variant.test(plan.variant ?? '')) return false
    query = rest
  }
  return (query.match(/\p{Script=Han}+|[^\s\p{Script=Han}]+/gu) ?? []).every(tok => text.includes(tok))
}

export function matchesProviderQuery(routeOrId, displayName, query) {
  const q = typeof query === 'string' ? query.toLowerCase() : ''
  const plan = getCatalogProfile(routeOrId)
  const text = [
    routeOrId, plan?.intro?.zhName, plan?.intro?.enName, ...(plan?.intro?.keywords ?? []),
    plan?.id, plan?.name, plan?.shortName, ...(plan?.aliases ?? []), ...(plan?.providerIds ?? []),
  ].filter(Boolean).join(' ').toLowerCase()
  const hay = text + ' ' + (displayName ?? '').toLowerCase()
  return q.split(/\s+/).every(tok => hay.includes(tok)) || !!plan && describesPlan(plan, text, q)
}
