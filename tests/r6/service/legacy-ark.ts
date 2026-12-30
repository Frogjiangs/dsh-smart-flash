import type { EndpointPlan } from '../../../src/endpoints.ts'

/** An enabled binding saved by a version that still accepted Ark Coding. It carried no billing approval. */
export function withLegacyArk(plan: EndpointPlan, providerRef = 'volcengine-ark-coding'): EndpointPlan {
  const route = 'volcengine-ark-coding', group = route + '-g1'
  const common = { route, label: 'Volcengine Ark Coding Plan', limit: 2, limitSource: 'default' as const }
  return {
    revision: plan.revision,
    groups: [...plan.groups, { ...common, id: group }],
    endpoints: [...plan.endpoints, { ...common, id: route + '-1', group, providerRef, enabled: true }],
  }
}
