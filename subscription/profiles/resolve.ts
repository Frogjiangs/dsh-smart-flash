import { getCatalogProfile, getCatalogProfileByBase, normalizeExactBase, resolveProfileBinding, type CatalogProfile } from './catalog-0615.mjs'

type StoredRow = { api?: unknown; baseURL?: unknown; models?: unknown }

/** Recognize a product even if its model list still needs attention. Never infer a region from an alias. */
export function optInProduct(providerId: string, row: StoredRow) {
  const named = getCatalogProfile(providerId.toLowerCase()), base = normalizeExactBase(row.baseURL)
  // Several plans can share an address. The provider's own ID wins only on an address of that plan.
  const product = named && base && named.exactBases.some(b => b === base) ? named : getCatalogProfileByBase(row.baseURL) ?? named
  if (product?.tier !== 'A' && product?.tier !== 'B') return
  if (row.baseURL === undefined && providerId !== product.defaultProvider) return
  if (row.baseURL !== undefined && typeof row.baseURL !== 'string') return
  const match = resolveProfileBinding({ providerId, baseURL: row.baseURL,
    api: product.api, model: product.supportedModelIds[0] })
  if (match.ok && match.profile === product) return product
}

/** The model and endpoint must belong to this exact product. Do not fall back to a generic Flash alias. */
export function matchPlan(providerId: string, row: StoredRow, product: CatalogProfile, model?: string) {
  const { baseURL, api, models } = row
  if ((api !== undefined && typeof api !== 'string') || (baseURL !== undefined && typeof baseURL !== 'string')
    || (models !== undefined && !Array.isArray(models))) return
  const match = resolveProfileBinding({ providerId, api, baseURL, models, model })
  if (!match.ok || match.profile !== product) return
  if (Array.isArray(models) && models.length && !models.some(m => m?.id === match.model
    && (m.api === undefined || m.api === product.api) && (m.baseURL === undefined || m.baseURL === match.baseURL))) return
  return match
}
