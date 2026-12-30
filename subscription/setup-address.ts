/** Suggestions for the setup dialog only. These never authorize a request, select a model or replace a URL. */
import { CATALOG_SUBSCRIPTION_PLANS } from './profiles/builtin.ts'
import { CATALOG_PROFILES_0615, getCatalogProfile, normalizeExactBase, type CatalogProfile } from './profiles/catalog-0615.mjs'
import { GLM_KIMI_REJECTED_PAYG_BASES } from './profiles/glm-kimi-profiles.mjs'
import { MINIMAX_REJECTED_PAYG_BASES } from './profiles/minimax-profiles.mjs'
import { STEPFUN_REJECTED_PAYG_BASES } from './profiles/stepfun-profiles.mjs'

const metered = new Set([
  ...GLM_KIMI_REJECTED_PAYG_BASES, ...MINIMAX_REJECTED_PAYG_BASES,
  ...STEPFUN_REJECTED_PAYG_BASES.filter(base => base.endsWith('/v1')),
  'https://tokenhub.tencentmaas.com/v1', 'https://ark.cn-beijing.volces.com/api/v3',
  'https://qianfan.baidubce.com/v2',
])

// A provider may sell a second edition that Smart Flash doesn't list. Counting the catalog rows alone misses Tencent.
export type SharedEdition = 'enterprise' | 'team'
export function sharedEdition(profile?: CatalogProfile): SharedEdition | undefined {
  return profile?.overageConsent === 'tencent-personal-plan' ? 'enterprise'
    : profile?.overageConsent === 'bailian-personal-plan' ? 'team' : undefined
}

// Link catalog aliases (e.g. go / opencode-go) by identity. Only the exact same origin can suggest a different path.
const presets = CATALOG_SUBSCRIPTION_PLANS.flatMap(p => {
  const profile = getCatalogProfile(p.route)
  return profile ? [{ profile, origins: new Set(profile.exactBases.map(base => new URL(base).origin)) }] : []
})

export function inspectAddress(raw: string) {
  const base = normalizeExactBase(raw.trim())
  const matches = base ? CATALOG_PROFILES_0615.filter(p => p.exactBases.some(b => b === base)) : []
  const origin = base && new URL(base).origin
  const choices = presets.filter(p => matches.length ? matches.includes(p.profile) : !!origin && p.origins.has(origin))
    .map(p => p.profile)
  const edition = matches.map(sharedEdition).find(Boolean)
  const payg = !!base && (metered.has(base) || matches.some(p => p.billingBoundary === 'official-only'))
  return { matches, choices, payg, edition, shared: !!edition || matches.length > 1 }
}
