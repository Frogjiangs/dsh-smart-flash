/** 官方余额从没动过，用户只改它的“最多几路”：开关还得是关着的，存进文件的也是关着、没同意付费。 */
import { expect, it } from 'vitest'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const target = (ep: EndpointConfig): Target => ep.route === 'go'
  ? { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  : ep.route === 'ollama'
    ? { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
    : { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }

it('只改官方那一行的并发：存下新的数，开关不动；关着时没有订阅可走，就报没路，不去扣钱', async () => {
  let stored: EndpointPlan = defaultEndpoints()
  stored.endpoints = stored.endpoints.map(e => ({ ...e, enabled: false }))
  const store = { read: () => structuredClone(stored), save: (p: EndpointPlan) => { stored = structuredClone(p); return structuredClone(p) } }
  const lines = new Lines({
    store, registry: DEFAULT_REGISTRY, target,
    check: async ep => ({ ...target(ep), account: ep.id, checkedAt: Date.now(), eligible: true, quotaUnknown: true }) as never,
  })
  try {
    lines.syncOfficialDefault()
    const row = () => lines.endpointPlan().endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)!
    expect(row().enabled).toBe(false)
    lines.setLimitMode(row().group, 'fixed', 2)
    const saved = stored.endpoints.filter(e => e.route === OFFICIAL_BALANCE_ROUTE)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ limit: 2, enabled: false, paidApproved: false })
    expect(stored.groups.find(g => g.id === saved[0]!.group)).toMatchObject({ limit: 2, route: OFFICIAL_BALANCE_ROUTE })
    expect(row()).toMatchObject({ limit: 2, enabled: false })
    expect(lines.isOfficialEnabled()).toBe(false)
    await expect(lines.acquire('owner', new AbortController().signal, undefined, undefined, { primary: true })).rejects.toThrow()
  } finally { lines.dispose() }
})
