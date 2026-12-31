import { expect, it } from 'vitest'
import { listSources } from '../../../subscription/account-plan.ts'
import { filterAccountSources } from '../../../subscription/client-accounts-parts.tsx'
import { CATALOG_SUBSCRIPTION_PLANS } from '../../../subscription/profiles/builtin.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

function search(q: string, stored: Record<string, unknown> = {}) {
  const rows = Object.keys(stored).map(provider => ({ provider, displayName: provider, settingsNs: 'llm-pi-ai' }))
  const { sources } = listSources(rows, stored, new Set(), { includeCatalog: true })
  return filterAccountSources(sources, true, '', q)
}

it('finds every advertised preset by its exact API base and still requires a choice', () => {
  for (const plan of CATALOG_SUBSCRIPTION_PLANS) {
    for (const base of getCatalogProfile(plan.route)!.exactBases) {
      const url = new URL(base)
      for (const q of [base, ' HTTPS://' + url.host.toUpperCase() + url.pathname + '/ ', base.slice(8)]) {
        const result = search(q)
        expect(result.matches.map(s => s.route), q).toEqual([plan.provider])
        expect(result.byHost, q).toBe(true)
        expect(result.base, q).toBe(base)
      }
    }
  }
})

it('limits saved accounts to that exact destination, including per-model overrides', () => {
  const product = getCatalogProfile('synthetic')!
  const [primary, other] = product.exactBases
  const model = { id: product.supportedModelIds[0] }
  const profile = { api: product.api, models: [model], apiKeyEnv: 'FIXTURE', baseURL: primary }
  const stored = {
    synthetic: profile,
    renamed: { ...profile, baseURL: other },
    mixed: { ...profile, models: [model, { id: 'other', baseURL: other }] },
    switched: { ...profile, models: [model, { id: 'other', api: 'anthropic-messages' }] },
  }
  expect(search(primary!, stored).matches.map(s => s.route)).toEqual(['synthetic'])
  expect(search(other!, stored).matches.map(s => s.route)).toEqual(['renamed'])
  const missing = search(other!, { synthetic: profile })
  expect(missing.matches).toEqual([])
  expect(missing.savedMismatch).toBe(true)
})

it('does not suggest subscriptions for known metered URLs or mismatched paths', () => {
  for (const q of ['https://api.deepseek.com', 'https://api.stepfun.ai/v1', 'https://ark.cn-beijing.volces.com/api/v3']) {
    const result = search(q)
    expect(result.matches, q).toEqual([])
    expect(result.payg, q).toBe(true)
  }
  for (const q of ['http://ollama.com/v1', 'https://ollama.com/V1', 'https://ollama.com./v1', 'https://ollama.com/v1?x=1',
    'https://ollama.com/v1#help', 'https://ollama.com/%761', 'https://ollama.com:443/v1', 'https://ollama.com/../v1',
    'https://ollama.com.example/v1', 'https://me@ollama.com/v1', 'https://ollama.com/v1/chat/completions']) {
    const result = search(q)
    expect(result.matches, q).toEqual([])
    expect(result.base, q).toBeUndefined()
    expect(result.payg, q).toBeFalsy()
  }
})

it('only offers an existing website root when copying it can preserve the address and protocol', () => {
  const root = 'https://nano-gpt.com'
  const model = { id: 'custom-model' }
  const saved = { api: 'anthropic-messages', apiKeyEnv: 'FIXTURE', models: [model], baseURL: root }
  const providers = {
    legacy: saved,
    away: { ...saved, baseURL: 'https://nano-gpt.com.example/' },
    other: { ...saved, baseURL: 'https://nano-gpt.com/settings' },
    changed: { ...saved, models: [model, { id: 'other', baseURL: 'https://example.com/v1' }] },
    switched: { ...saved, models: [{ ...model, api: 'openai-completions' }] },
    incomplete: { ...saved, models: [] },
    hidden: { ...saved, baseURL: root + '/?hidden=1' },
    misleading: { ...saved, baseURL: 'https://account@nano-gpt.com' },
  }
  for (const q of [root, 'nano-gpt.com/', 'HTTPS://NANO-GPT.COM/']) {
    const match = search(q, providers)
    expect(match.hasSavedRoot).toBe(true)
    expect(match.matches.map(s => s.route).sort()).toEqual(['legacy', 'nanogpt-subscription'])
  }
  for (const q of ['https://api.nano-gpt.com/api/v1', root + '/settings', 'https://www.nano-gpt.com/']) {
    expect(search(q, providers).matches.some(s => s.route === 'legacy')).toBe(false)
  }
})
