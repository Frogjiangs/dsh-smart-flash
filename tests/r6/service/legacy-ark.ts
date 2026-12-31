import type { EndpointPlan } from '../../../src/endpoints.ts'

/** An enabled binding saved by a version that still accepted Ark Coding. It carried no billing approval. */
export function withLegacyArk(plan: EndpointPlan, providerRef = 'volcengine-ark-coding'): EndpointPlan {
  return withLegacySubscription(plan, 'volcengine-ark-coding', providerRef, 'Volcengine Ark Coding Plan')
}

/** Seed a stored binding without allowing the current owner commands to add it again. */
export function withLegacySubscription(plan: EndpointPlan, route: string, providerRef = route, label = route): EndpointPlan {
  const group = route + '-g1'
  const common = { route, label, limit: 2, limitSource: 'default' as const }
  return {
    revision: plan.revision,
    groups: [...plan.groups, { ...common, id: group }],
    endpoints: [...plan.endpoints, { ...common, id: route + '-1', group, providerRef, enabled: true }],
  }
}
