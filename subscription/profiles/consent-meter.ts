import type { LiveMeter } from '../contracts.ts'
import type { CatalogProfile } from './catalog-0615.mjs'

/** These checks can veto an account's consent, never replace it. */
export function consentMeterAllows(product: CatalogProfile, m: LiveMeter | undefined, now: number): boolean {
  if (!m?.eligible || m.readFailed || m.stale || m.proof || !Number.isFinite(m.checkedAt)
    || !(m.checkedAt <= now && now - m.checkedAt <= 120_000)) return false
  if (product.requirePrepaid) return m.prepaid === true && m.quotaUnknown === true && !m.windows?.length
  if (!product.quotaCredential) return false
  if (m.quotaUnknown) return product.quotaCredential.optional && m.reason === 'QUOTA_KEY_NOT_CONFIGURED' && !m.windows?.length
  const { windows } = m
  return windows?.length === 2 && ['rolling', 'weekly'].every(key => windows.some(w =>
    w.key === key && w.status === 'ok' && w.percent >= 0 && w.percent < 100 && (w.remaining ?? 0) > 0
    && (w.used === undefined || w.limit === undefined || w.used < w.limit)
    // A new, unused Flow window does not have a reset date yet.
    && (w.resetsAt === undefined ? w.percent === 0 : Date.parse(w.resetsAt) > now)))
}
