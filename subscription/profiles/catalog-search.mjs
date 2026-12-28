import { getCatalogProfile } from './catalog-0615.mjs'

export function isGoRoute(routeOrId) {
  return routeOrId === 'go' || routeOrId === 'opencode-go'
}

/** What the add dialog says about a plan: its catalog entry's own `intro`, plus where its key is made. */
export function providerSearchMeta(routeOrId) {
  const plan = getCatalogProfile(routeOrId)
  return plan?.intro && { ...plan.intro, ...(plan.keyPage ? { keyPage: plan.keyPage } : {}) }
}

export function matchesProviderQuery(routeOrId, displayName, query) {
  const tokens = typeof query === 'string' ? query.toLowerCase().split(/\s+/).filter(Boolean) : []
  const plan = getCatalogProfile(routeOrId)
  const hay = [
    routeOrId, displayName, plan?.intro?.zhName, plan?.intro?.enName, ...(plan?.intro?.keywords ?? []),
    plan?.id, plan?.name, plan?.shortName, ...(plan?.aliases ?? []), ...(plan?.providerIds ?? []),
  ].filter(Boolean).join(' ').toLowerCase()
  return tokens.every(tok => hay.includes(tok))
}
