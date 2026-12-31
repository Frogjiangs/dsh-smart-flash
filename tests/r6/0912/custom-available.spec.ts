import { expect, it, vi } from 'vitest'
import { addKeyIfOwned, clearUnusedKey, type AccountsApi, type Loaded } from '../../../subscription/account-storage.ts'
import { keyRefOf, type AccountPlan } from '../../../subscription/account-plan.ts'
import { planCustomAccount } from '../../../subscription/custom-account.ts'
import { startProfile } from '../../../subscription/client-account-saving.ts'

const loaded: Loaded = { rows: [], routes: [], refs: [], names: [], sources: [], unavailable: [] }
const draft = { name: 'Lab', baseURL: 'https://tenant.example/v1', api: 'openai-responses', model: 'lab-a' }
const make = (list = loaded) => {
  const result = planCustomAccount(draft, list)
  if (!('plan' in result)) throw Error('Invalid fixture')
  return result.plan
}

function fixture() {
  const settings: Record<string, unknown> = {}, user: Record<string, unknown> = {}
  const occupied = new Set(['CUSTOM_1_API_KEY'])
  const describe = vi.fn(async (refs: string[]) => ({ ok: true as const, value: Object.fromEntries(
    refs.map(ref => [ref, { configured: occupied.has(ref), masked: 'must-never-appear' }])) }))
  const mutate = vi.fn(async (_ns: string, ops: unknown[], _revision: number | undefined) => {
    const op = ops[0] as { path: string[]; value: object }
    user[op.path[1]!] = settings[op.path[1]!] = structuredClone(op.value)
    return { ok: true as const, value: {} }
  })
  const set = vi.fn(async (_ref: string, _key: string) => ({ ok: true as const, value: {} }))
  const api: AccountsApi = { host: vi.fn(), remotes: {
    settings: { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 3,
      user: { providers: user }, value: { providers: settings } }] } }), mutate },
    credentials: { describe, set }, llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
  } }
  return { api, occupied, describe, mutate, set, settings, user }
}

it('allocates only a new custom account, keeping both settings layers, aliases and leftover keys intact', async () => {
  const f = fixture(), list = { ...loaded, routes: ['Custom.2'], refs: ['custom__3_api_key'] }
  f.user.manual = { apiKeyEnv: 'custom_4_api_key' }
  f.settings['CUSTOM-5'] = { displayName: 'Someone else' }
  f.occupied.add('CUSTOM_6_API_KEY')
  const p = make(list)
  const started = await startProfile(f.api, p, vi.fn(), list)
  expect(started).toMatchObject({ provisional: false, plan: { route: 'custom-7', ref: 'CUSTOM_7_API_KEY', profile: {
    apiKeyEnv: 'CUSTOM_7_API_KEY', baseURL: draft.baseURL, api: draft.api, displayName: draft.name, models: [{ id: draft.model }],
  } } })
  expect(p.route).toBe('custom-1')
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.mutate.mock.calls[0]?.[2]).toBe(3)
  expect(f.user.manual).toEqual({ apiKeyEnv: 'custom_4_api_key' })
  expect(f.settings['CUSTOM-5']).toEqual({ displayName: 'Someone else' })
  expect(JSON.stringify(started)).not.toContain('must-never-appear')
  if (!('plan' in started)) throw Error('Expected new profile')
  await addKeyIfOwned(f.api, started.plan, 'new-draft')
  expect(f.set).toHaveBeenCalledExactlyOnceWith('CUSTOM_7_API_KEY', 'new-draft')
})

it('keeps the first free result past a full batch and never asks for more than 64 statuses', async () => {
  const f = fixture()
  for (let n = 1; n <= 67; n++) f.occupied.add(keyRefOf('custom-' + n))
  expect(await startProfile(f.api, make(), vi.fn(), loaded)).toMatchObject({ plan: { route: 'custom-68' } })
  expect(f.describe.mock.calls.every(([refs]) => refs.length <= 64)).toBe(true)
  expect(f.mutate).toHaveBeenCalledTimes(1)
})

it.each(['settings','user'] as const)('skips a new reference in the %s layer without changing its owner', async layer => {
  const f = fixture()
  f[layer].team = { apiKeyEnv: 'custom_1_api_key', displayName: 'Another account' }
  const before = structuredClone(f[layer].team)
  const result = await startProfile(f.api, make(), vi.fn(), loaded)
  expect(result).toMatchObject({ plan: { route: 'custom-2' } })
  if (!('plan' in result)) throw Error('Expected an alternate reference')
  await addKeyIfOwned(f.api, result.plan, 'new-draft')
  expect(f[layer].team).toEqual(before)
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.set).toHaveBeenCalledExactlyOnceWith('CUSTOM_2_API_KEY', 'new-draft')
})

it('reserves implicit route aliases and refuses new aliases after a profile write', async () => {
  const f = fixture()
  f.occupied.clear()
  f.user['CUSTOM.1'] = {}
  f.settings.work = { apiKeyEnv: 'custom__2_api_key' }
  const result = await startProfile(f.api, make(), vi.fn(), loaded)
  expect(result).toMatchObject({ plan: { route: 'custom-3' } })
  if (!('plan' in result)) throw Error('Expected an alternate reference')
  f.user['Custom.3'] = {}
  await expect(addKeyIfOwned(f.api, result.plan, 'new-draft')).rejects.toThrow()
  expect(f.set).not.toHaveBeenCalled()
})

it('keeps a leftover key once a differently spelled provider reserves its slot', async () => {
  const f = fixture()
  const unset = vi.fn(async () => ({ ok: true as const, value: {} }))
  f.api.remotes.credentials.unset = unset
  f.user['custom.1'] = {}
  await expect(clearUnusedKey(f.api, make())).rejects.toMatchObject({ code: 'settings/conflict' })
  expect(unset).not.toHaveBeenCalled()
})

it('never renumbers an explicit preset, a copy or an account another window already owns', async () => {
  const p = make()
  for (const [kind, row] of [['preset', { ...p, first: true }], ['copy', p], ['race', p]] as const) {
    const f = fixture(), reload = vi.fn()
    if (kind === 'race') f.user[p.route] = { ...p.profile, displayName: 'New owner' }
    const started = await startProfile(f.api, row, reload, kind === 'copy' ? undefined : loaded)
    expect(started).toMatchObject({ kind: 'fail' })
    expect(f.mutate).not.toHaveBeenCalled()
    expect(f.set).not.toHaveBeenCalled()
    if (kind === 'race') expect(reload).toHaveBeenCalledTimes(1)
  }
})

it.each(['missing', 'unreadable', 'full'])('refuses to claim a slot when the directory is %s', async failure => {
  const f = fixture()
  if (failure === 'missing') delete f.api.remotes.credentials.describe
  else if (failure === 'unreadable') f.describe.mockResolvedValueOnce({ ok: true, value: { CUSTOM_1_API_KEY: { configured: true, masked: '' } } })
    .mockRejectedValueOnce(Error('offline'))
  else for (let n = 1; n < 1000; n++) f.occupied.add(keyRefOf('custom-' + n))
  expect(await startProfile(f.api, make(), vi.fn(), loaded)).toMatchObject({ kind: 'fail' })
  expect(f.mutate).not.toHaveBeenCalled()
  expect(f.set).not.toHaveBeenCalled()
})

it('retains the alternate reference on a lost acknowledgement and never creates a third account', async () => {
  const f = fixture()
  const save = f.mutate.getMockImplementation()!
  f.mutate.mockImplementationOnce(async (...args) => {
    await save(...args)
    throw Error('reply lost')
  })
  const result = await startProfile(f.api, make(), vi.fn(), loaded)
  expect(result).toMatchObject({ provisional: true, plan: { route: 'custom-2', ref: 'CUSTOM_2_API_KEY' } })
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(Object.keys(f.settings)).toEqual(['custom-2'])
  expect(f.set).not.toHaveBeenCalled()
})

it('will not touch a replacement key that appears after allocating a number', async () => {
  const f = fixture()
  const started = await startProfile(f.api, make(), vi.fn(), loaded)
  expect(started).toMatchObject({ plan: { route: 'custom-2' } })
  if (!('plan' in started)) throw Error('Expected new profile')
  const p: AccountPlan = started.plan
  f.occupied.add(p.ref)
  await expect(addKeyIfOwned(f.api, p, 'new-draft')).rejects.toThrow()
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.set).not.toHaveBeenCalled()
})
