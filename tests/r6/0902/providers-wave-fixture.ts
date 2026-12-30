import { expect } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { planKey } from '../../../subscription/plan-consent.ts'
import { FLASH_PUBLIC } from '../../../subscription/profiles/gateway-policy.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile, isValidCredentialForKind } from '../../../subscription/profiles/catalog-0615.mjs'

export const allowMetered = async (gw: ReturnType<typeof createGatewayRoutes>) => (await gw.confirm())(() => {})

export function makeConsentHarness(routeId: string, token: string, opts: { check?: () => Promise<Record<string, unknown>> } = {}) {
  const p = getCatalogProfile(routeId)!
  const base = p.exactBases[0]!
  const mdl = p.flash1214Ids[0] ?? p.supportedModelIds[0]!
  const explicit = p.flash1214Ids.length ? undefined : mdl
  const ref = p.defaultProvider
  let endpoints = [{ route: routeId, id: 'e1', group: 'g1', limit: 2, enabled: true, providerRef: ref }]
  let groups = [{ id: 'g1', route: routeId, label: p.shortName, limit: 2 }]
  let rev = 1
  const store = {
    unreadable: false,
    incomplete: false,
    read: () => ({ revision: rev, groups: structuredClone(groups), endpoints: structuredClone(endpoints) }),
    save: (plan: { groups: typeof groups; endpoints: typeof endpoints }) => {
      rev++
      groups = structuredClone(plan.groups)
      endpoints = structuredClone(plan.endpoints)
      return { revision: rev, groups, endpoints }
    },
  }
  const profile = { api: p.api, baseURL: base, apiKeyEnv: 'KEY_REF', models: [{ id: mdl }] }
  const registry = createChannelRegistry(() => ({ [ref]: profile }), () => endpoints.map(e => ({ ...e, baseURL: base })))
  const target = { route: routeId, baseURL: base, model: mdl, provider: ref, ref }
  const lines = new Lines({
    store: store as never,
    registry,
    target: () => target,
    keyStamp: async () => (isValidCredentialForKind(p.credentialKind, token) ? planKey(target, profile.apiKeyEnv, token) : undefined),
    identifyCredential: value => value === token ? 'g1' : undefined,
    check: opts.check
      ? async () => ({ ...target, account: 'g1', checkedAt: Date.now(), ...(await opts.check!()) }) as never
      : async () => ({ ...target, account: 'g1', checkedAt: Date.now(), eligible: true, quotaUnknown: true, reason: p.quotaCredential ? 'QUOTA_KEY_NOT_CONFIGURED' : 'UNSUPPORTED_QUOTA_KIND' }),
  })
  lines.trackBindings(() => endpoints.map(e => ({ id: e.id, provider: ref, route: routeId, ref: 'KEY_REF', url: base })))
  const gwRoutes = createGatewayRoutes({
    lines,
    registry,
    store: store as never,
    profileOf: () => ({ profile, target }),
    otherModels: () => explicit ? [{ id: explicit }] : [],
    current: () => true,
    getProviderSeq: () => 1,
    resolveCredential: async () => ({ value: token }),
  }, new Map([['client', { clientId: 'client', wire: 'openai-chat', model: explicit ?? FLASH_PUBLIC, generation: 1 }]]) as never, () => {})
  return { lines, gwRoutes, registry, explicit }
}

/** Verifies default OFF -> 0 requests in DSH & Gateway until confirmed, then immediate revocation on uncheck. */
export async function assertConsentLifecycle(routeId: string, token: string, wantModel: string, sessionId: string) {
  const h = makeConsentHarness(routeId, token)
  try {
    await h.lines.refresh()
    expect(h.lines.billingOf(routeId)).toBe('unknown')
    await allowMetered(h.gwRoutes)
    expect(h.gwRoutes.rows().some(r => r.eligible)).toBe(false)
    await expect(h.lines.acquire(sessionId, new AbortController().signal, undefined, undefined, { until: Date.now(), model: h.explicit }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    await h.lines.setOverageConsent('e1', true)
    expect(h.lines.billingOf(routeId)).toBe('subscription')
    const seat = await h.lines.acquire(sessionId, new AbortController().signal, undefined, undefined, { model: h.explicit })
    expect([seat.route, seat.model, seat.billing]).toEqual([routeId, wantModel, 'subscription'])
    seat.finish({ state: 'ok' })
    expect(h.gwRoutes.rows().filter(r => r.eligible).map(r => r.id)).toEqual([h.explicit ?? FLASH_PUBLIC])

    await h.lines.setOverageConsent('e1', false)
    expect(h.lines.billingOf(routeId)).toBe('unknown')
    expect(h.gwRoutes.rows().some(r => r.eligible)).toBe(false)
  } finally { h.lines.dispose() }
}
