import { describe, expect, it } from 'vitest'
import { listSources } from '../../../subscription/account-plan.ts'
import { filterAccountSources } from '../../../subscription/client-accounts-parts.tsx'
import { canReuse } from '../../../subscription/client-account-saved.tsx'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { catalogSubscriptionPlanOf } from '../../../subscription/profiles/builtin.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { subscriptionProfile } from '../../../subscription/native.mjs'

const cn = 'xiaomi-token-plan-cn', plan = 'qwen-token-plan-individual-cn'
const flash = 'deepseek-v4.1-flash-1214', earlier = 'deepseek-v4.1-flash-1017'
function choices() {
  const stored = { [cn]: { apiKeyEnv: 'CN' }, 'minimax-cn': { apiKeyEnv: 'OTHER' }, [plan]: { apiKeyEnv: 'INDIV' } }
  const rows = Object.keys(stored).map(provider => ({ provider, displayName: provider, settingsNs: 'llm-pi-ai' }))
  return listSources(rows, stored, new Set(), { includeCatalog: true }).sources
}

describe('Recommendations keep the user’s existing regions, without ranking a metered provider first', () => {
  it('keeps a native MiMo account next to both other regions', () => {
    const { matches: visible, byHost } = filterAccountSources(choices(), true, 'opencode-go', '')
    expect(byHost).toBe(false)
    const matches = visible.filter(s => s.route.startsWith('xiaomi-token-plan-')).map(s => s.route)
    expect(matches.sort()).toEqual(['xiaomi-token-plan-ams', cn, 'xiaomi-token-plan-sgp'])
    expect(visible.some(s => s.route === 'minimax-cn')).toBe(false)
  })
  it('matches a renamed account by its exact endpoint and compatible model, never its name alone', () => {
    const baseURL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
    const profile = { api: 'openai-completions', apiKeyEnv: 'PLAN', baseURL, models: [{ id: flash }] }
    const stored = {
      renamed: profile,
      othermodel: { ...profile, models: [{ id: 'unlisted' }] },
      [plan]: { ...profile, baseURL: baseURL + '-changed' },
    }
    const rows = Object.keys(stored).map(provider => ({ provider, displayName: provider, settingsNs: 'llm-pi-ai' }))
    const { sources } = listSources(rows, stored, new Set(), { includeCatalog: true })
    const { matches, byHost } = filterAccountSources(sources, true, '', new URL(baseURL).hostname)
    expect(byHost).toBe(true)
    expect(matches.map(s => s.route)).toEqual(['renamed'])
  })

  it.each(['minimax', 'MiniMax', '  miniMAX  '])('lists the plans before the separate native provider for %s', q => {
    const { matches, byHost } = filterAccountSources(choices(), true, 'opencode-go', q)
    expect(byHost).toBe(false)
    expect(matches.map(s => s.route)).toEqual(['minimax-m-plan-cn', 'minimax-m-plan-global', 'minimax-cn'])
    expect(filterAccountSources(choices(), true, '', 'minimax-cn').matches[0]?.route).toBe('minimax-cn')
  })
})

function example(route: string, ids: string[], change: object = {}) {
  const p = getCatalogProfile(route)!
  const profile = { apiKeyEnv: 'PLAN', api: p.api, baseURL: p.exactBases[0]!, models: ids.map(id => ({ id })), ...change }
  const rows = { saved: profile }, registry = createChannelRegistry(() => rows)
  return { item: discoverChannels(rows, registry)[0], send: (model?: string) => subscriptionProfile(route, 'saved', profile, registry, model) }
}
describe('Saved accounts can be linked without a 1214 model only when a supported manual model exists', () => {
  it.each(['mimo-cn-personal', 'mimo-sgp', 'mimo-ams'])('%s uses the same eligibility as the management page', route => {
    const id = catalogSubscriptionPlanOf(route)!.model
    const { item, send } = example(route, [id])
    expect(item?.model).toBe(id)
    expect(canReuse(item!)).toBe(true)
    expect(canReuse({ ...item!, status: 'excluded' })).toBe(false)
    expect(canReuse({ ...item!, bound: true })).toBe(false)
    expect(canReuse({ ...item!, model: 'unlisted' })).toBe(false)
    expect(send(id).model).toBe(id)
  })
  it.each([plan, 'qwen-token-plan-individual'])('%s with 1017 requires an explicit model and account consent', route => {
    const { item, send } = example(route, [earlier])
    expect(item).toMatchObject({ route, status: 'opt-in-required', enabled: false, billing: 'unknown', model: earlier })
    expect(canReuse(item!)).toBe(true)
    expect(send(earlier).model).toBe(earlier)
    const tooSmall = example(route, [earlier], { models: [{ id: earlier, contextWindow: 16_384 }] })
    expect(tooSmall.item?.status).toBe('excluded')
    expect(() => send(flash)).toThrow()
    expect(() => send()).toThrow()
    for (const ids of [['fake-1017'], ['deepseek-v4.1-flash-1214-batch']]) {
      const invalid = example(route, ids).item
      expect(!invalid || !canReuse(invalid)).toBe(true)
    }
  })
})
