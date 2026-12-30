import { expect, it, vi } from 'vitest'
import { correctKey, rejectedAccount } from '../../../subscription/client-accounts-parts.tsx'
import { rememberAddition, takeBackAddition, type AdditionState } from '../../../subscription/client-account-rollback.ts'
import type { AccountsApi } from '../../../subscription/account-storage.ts'
import type { AccountPlan } from '../../../subscription/account-plan.ts'

const profile = { api: 'openai-completions', baseURL: 'https://api.stepfun.com/step_plan/v1', displayName: 'Step',
  apiKeyEnv: 'STEP_EXAMPLE', models: [{ id: 'deepseek-v4.1-flash' }] }
const plan: AccountPlan = { profile, api: profile.api, displayName: profile.displayName, baseURL: profile.baseURL,
  route: 'stepfun-step-plan-cn', ref: profile.apiKeyEnv, dropped: [], first: true, optIn: true, subscription: 'stepfun-step-plan-cn' }
const added = { id: 'stepfun-step-plan-cn-1', generation: 2, keyStamp: 'first-write', observed: 'observed-at-first-write' }
const state = (): AdditionState => ({ stored: true, bound: added.id, checkedEndpoint: added.id, addition: added })

function desk() {
  let providers: Record<string, unknown> = { [plan.route]: profile }
  let line = true, stamp: string | undefined = added.keyStamp, refuse = true
  const set = vi.fn(async () => { stamp = 'own-correction'; return { ok: true as const, value: null } })
  const unset = vi.fn(async () => ({ ok: true as const, value: null }))
  const mutate = vi.fn(async () => { providers = {}; return { ok: true as const, value: null } })
  const host = vi.fn(async (command: unknown) => {
    const cmd = command as { kind: string; observed?: string; trackAddition?: boolean }
    const addition = stamp && { ...added, keyStamp: stamp }
    if (cmd.kind === 'accountCatalog') return line ? { addition } : { absent: true, keyStamp: stamp }
    if (cmd.kind === 'changePlan') {
      if (cmd.observed !== added.observed) throw Error('Unconfirmed deletion')
      line = false
      return {}
    }
    if (cmd.kind === 'bindAccount') return { endpointId: added.id, verified: !refuse,
      ...refuse ? { reason: 'SERVICE_HTTP_401' } : {}, ...cmd.trackAddition ? { addition } : {} }
    throw Error('Unexpected call')
  })
  const api: AccountsApi = { host, remotes: {
    settings: { describe: async () => ({ ok: true, value: { namespaces: [
      { ns: 'llm-pi-ai', revision: 3, value: { providers } },
    ] } }), mutate },
    credentials: { describe: async () => ({ ok: true, value: { [plan.ref]: { configured: !!stamp } } }), set, unset },
    llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
  } }
  return { api, host, set, mutate, unset, line: () => line, accept: () => { refuse = false },
    deleted: () => { providers = {}; stamp = undefined },
    profileGone: () => { providers = {} }, relinked: () => { line = true },
    rename: () => { providers[plan.route] = { ...profile, displayName: 'renamed elsewhere' } },
    replaced: () => { stamp = undefined }, removed: () => { line = false } }
}

it.each(['key', 'profile'])('rechecks the %s on a removal retry after a settings conflict', async change => {
  const d = desk(), s = state()
  d.mutate.mockRejectedValueOnce(Object.assign(Error('revision'), { code: 'settings/conflict' }))
  const first = await takeBackAddition(d.api, plan, s, true)
  expect(first).toMatchObject({ kind: 'fail', retry: 'remove' })
  expect(d.line()).toBe(false)
  if (change === 'key') d.replaced()
  else d.rename()
  const second = await takeBackAddition(d.api, plan, s, true)
  expect(second).toMatchObject({ kind: 'done', tone: 'warn' })
  expect(d.mutate).toHaveBeenCalledTimes(1)
  expect(d.unset).not.toHaveBeenCalled()
  expect(d.host.mock.calls.filter(([c]) => (c as { kind: string }).kind === 'changePlan')).toHaveLength(1)
})

it('takes back an orphaned original line when DSH has already removed its account and key', async () => {
  const d = desk()
  d.deleted()
  await takeBackAddition(d.api, plan, state(), true)
  expect(d.line()).toBe(false)
  expect(d.mutate).not.toHaveBeenCalled()
  expect(d.unset).not.toHaveBeenCalled()
})
it('will not remove a reused name or clear a newer key when the line is already gone', async () => {
  const d = desk()
  d.removed()
  d.replaced()
  await takeBackAddition(d.api, plan, state(), true)
  expect(d.mutate).not.toHaveBeenCalled()
  expect(d.unset).not.toHaveBeenCalled()
})
it.each(['unchanged', 'new-key', 'relinked'])('finishes an unacknowledged profile deletion only for the original key (%s)', async variant => {
  const d = desk(), s = state()
  d.mutate.mockImplementationOnce(async () => {
    d.profileGone()
    throw Error('lost reply after DSH applied profile deletion')
  })
  expect(await takeBackAddition(d.api, plan, s, true)).toMatchObject({ kind: 'fail', retry: 'remove' })
  expect(d.unset).not.toHaveBeenCalled()
  if (variant === 'new-key') d.replaced()
  if (variant === 'relinked') d.relinked()
  const retry = await takeBackAddition(d.api, plan, s, true)
  expect(retry).toMatchObject({ kind: 'done', tone: variant === 'unchanged' ? 'ok' : 'warn' })
  expect(d.unset).toHaveBeenCalledTimes(variant === 'unchanged' ? 1 : 0)
  expect(d.mutate).toHaveBeenCalledTimes(1)
})

it.each(['applied', 'before', 'key-changed', 'line-reused', 'refused'] as const)(
  'handles the DSH gateway failure envelope while undoing an account (%s)', async variant => {
    const d = desk(), s = state()
    const mutate = vi.fn<AccountsApi['remotes']['settings']['mutate']>(d.api.remotes.settings.mutate)
    d.api.remotes.settings.mutate = mutate
    mutate.mockImplementationOnce(async () => {
      if (variant !== 'before' && variant !== 'refused') d.profileGone()
      return { ok: false, error: { code: variant === 'refused' ? 'settings/rejected' : 'gateway/internal' } }
    })
    const first = await takeBackAddition(d.api, plan, s, true)
    expect(first).toMatchObject({ kind: 'fail', retry: 'remove' })
    expect(d.unset).not.toHaveBeenCalled()
    if (variant === 'key-changed') d.replaced()
    if (variant === 'line-reused') d.relinked()
    if (variant === 'refused') d.profileGone() // somebody else later removed the profile
    const again = await takeBackAddition(d.api, plan, s, true)
    const ours = variant === 'applied' || variant === 'before'
    expect(again).toMatchObject({ kind: 'done', tone: ours ? 'ok' : 'warn' })
    expect(d.unset).toHaveBeenCalledTimes(ours ? 1 : 0)
    expect(mutate).toHaveBeenCalledTimes(variant === 'before' ? 2 : 1)
    expect(d.host.mock.calls.filter(([c]) => (c as {kind:string}).kind === 'changePlan')).toHaveLength(1)
  })

it.each(['unknown', 'replaced', 'linked'])('will not infer ownership from a refused bind when the key is %s', async mode => {
  const d = desk()
  if (mode !== 'linked') d.removed()
  if (mode === 'replaced') d.replaced()
  const state: AdditionState = { stored: true, ...mode === 'unknown' ? {} : { unboundStamp: added.keyStamp } }
  const result = await takeBackAddition(d.api, plan, state, false)
  expect(result).toMatchObject({ kind: 'done', tone: 'warn' })
  expect(d.mutate).not.toHaveBeenCalled()
  expect(d.unset).not.toHaveBeenCalled()
})

it('checks the key change marker again before the last step, including an unset retry', async () => {
  const d = desk()
  d.mutate.mockImplementationOnce(async () => { d.deleted(); d.replaced(); d.removed(); return { ok: true, value: null } })
  const s = state()
  await takeBackAddition(d.api, plan, s, true)
  expect(d.mutate).toHaveBeenCalledTimes(1)
  expect(d.unset).not.toHaveBeenCalled()
  expect(s.removed).toBe(true)
  await takeBackAddition(d.api, plan, s, true)
  expect(d.unset).not.toHaveBeenCalled()
})
it('does not claim a row added by another page between setup and verification', () => {
  const s: AdditionState = { bound: added.id, firstGeneration: 1 }
  rememberAddition(s, plan, { endpointId: added.id, addition: added, created: false }, false)
  expect(s.addition).toBeUndefined()
  const secondary: AdditionState = {}
  rememberAddition(secondary, { ...plan, first: undefined }, { endpointId: added.id, addition: added, created: false }, false)
  expect(secondary.addition).toBeUndefined()
})
it('lets the original window correct its own second refusal, without accepting another window’s correction', async () => {
  const d = desk()
  const entry = { plan, endpointId: added.id, addition: added, share: false, source: plan.route }
  rejectedAccount.set(d.api, entry)
  expect((await correctKey(d.api, entry, 'another-bad-fixture')).kind).toBe('fail')
  expect(d.set).toHaveBeenCalledTimes(1)
  d.accept()
  // The next verification will accept the key even before a replacement. It must not be overwritten.
  await correctKey(d.api, entry, 'not-applied')
  expect(d.set).toHaveBeenCalledTimes(1)
  expect(rejectedAccount.get(d.api, plan.route)).toBeUndefined()
})
it('keeps the correction action usable when a second wrong key is followed by a third attempt', async () => {
  const d = desk()
  const entry = { plan, endpointId: added.id, addition: added, share: false, source: plan.route }
  rejectedAccount.set(d.api, entry)
  await correctKey(d.api, entry, 'one')
  await correctKey(d.api, entry, 'two')
  expect(d.set).toHaveBeenCalledTimes(2)
})
