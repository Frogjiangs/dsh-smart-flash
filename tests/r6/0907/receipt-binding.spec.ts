import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'
import { Checks, MemoryStore, plan, signal, useClock } from '../routing/harness.ts'

const routers: Lines[] = []
const disks: LocalEndpointStore[] = [], scratch: string[] = []
beforeEach(() => useClock())
afterEach(() => {
  for (const router of routers.splice(0)) router.dispose()
  for (const disk of disks.splice(0)) disk.close()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

async function setup(route: 'go' | 'ollama' = 'ollama', disk?: (initial: EndpointPlan) => LocalEndpointStore) {
  const groups = ['main', 'other'].map(id => ({ id, route, limit: 2 }))
  const endpoints = [
    { id: 'a', group: 'main', route, limit: 2, label: 'Original account', providerRef: 'provider-a' },
    { id: 'alias', group: 'other', route, limit: 2, providerRef: 'provider-alias' },
  ]
  const initial = plan(groups, endpoints)
  const store = Object.assign(new MemoryStore(initial), { unreadable: false, incomplete: false })
  const checks = new Checks()
  const router = new Lines({ store: disk?.(initial) ?? store, registry: DEFAULT_REGISTRY, target: targetOf, check: checks.check })
  routers.push(router)
  const refs = new Map([['provider-a', 'SECRET_REFERENCE'], ['provider-alias', 'ALIAS_REFERENCE']])
  let profilesReadable = true
  router.trackBindings(rows => profilesReadable ? rows.flatMap(ep => {
    const ref = refs.get(ep.providerRef ?? '')
    if (!ref) return []
    const { provider, baseURL: url } = targetOf({ ...ep, enabled: true })
    return [{ id: ep.id, route: ep.route, provider, ref, url }]
  }) : [])
  await router.refresh()
  const view = () => router.view('chat')
  const receipt = () => view().receipts.at(-1)!
  const edit = (change: (draft: ReturnType<typeof router.endpointPlan>) => void) => {
    const draft = router.endpointPlan()
    change(draft)
    return router.save(draft)
  }
  const reserve = () => router.acquire('chat', signal(), undefined, undefined, {
    primary: true,
    excludeEndpoints: router.endpointPlan().endpoints.filter(ep => ep.id !== 'a').map(ep => ep.id),
    until: Date.now(),
  })
  const send = async () => {
    const seat = await reserve()
    expect(seat.admit()).toBe(true)
    seat.finish({ state: 'ok', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } })
    return seat
  }
  return { router, store, refs, checks, view, receipt, edit, reserve, send, hideProfiles: () => { profilesReadable = false } }
}

it.each(['go', 'ollama'] as const)('keeps the original label and shows a pure %s rename', async route => {
  const f = await setup(route)
  const seat = await f.send()
  f.edit(draft => { draft.endpoints[0]!.label = 'Renamed account' })
  const row = f.receipt()
  expect(row).toMatchObject({ label: 'Original account', currentLabel: 'Renamed account', state: 'ok', input: 20, output: 5 })
  if (route === 'ollama') expect(row).toHaveProperty('bindingChanged', false)
  else expect(row).not.toHaveProperty('bindingChanged')
  expect(seat.receipt()).not.toHaveProperty('bindingChanged')
  expect(JSON.stringify(row)).not.toMatch(/SECRET_REFERENCE|ollama\.com|opencode\.ai|rekeyed|currentAccountGroup/)
})

function diskFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-receipt-peer-'))
  scratch.push(dir)
  return (initial: EndpointPlan) => {
    const db = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), initial)
    disks.push(db)
    return db
  }
}

it.each(['go', 'ollama'] as const)('tracks repeated local %s renames without granting new billing evidence', async route => {
  const f = await setup(route, diskFixture())
  await f.send()
  f.edit(plan => { plan.endpoints[0]!.label = 'First rename' })
  f.edit(plan => { plan.endpoints[1]!.enabled = false })
  f.edit(plan => { plan.endpoints[0]!.label = 'Latest name' })
  const row = f.receipt()
  expect(row).toMatchObject({ label: 'Original account', currentLabel: 'Latest name' })
  expect(row).not.toHaveProperty('bindingChanged')
  f.edit(plan => { plan.endpoints[0]!.label = 'Original account' })
  expect(f.receipt()).not.toHaveProperty('currentLabel')
})

it.each(['provider replaced', 'credential saved', 'move group', 'delete and recreate'] as const)('keeps a completed result separate after %s', async change => {
  const f = await setup()
  await f.send()
  const original = f.router.endpointPlan().endpoints[0]!
  if (change === 'credential saved') f.router.accountsChanged('SECRET_REFERENCE')
  else if (change === 'provider replaced') {
    f.refs.set('replacement', 'REPLACEMENT_REFERENCE')
    f.edit(draft => { draft.endpoints[0]!.providerRef = 'replacement' })
    expect(f.receipt()).toHaveProperty('bindingChanged', true)
    f.edit(draft => { draft.endpoints[0]!.providerRef = original.providerRef })
  } else if (change === 'move group') {
    f.edit(draft => { draft.endpoints[0]!.group = 'other' })
  } else {
    f.edit(draft => { draft.endpoints = draft.endpoints.filter(ep => ep.id !== original.id) })
    expect(f.receipt()).not.toHaveProperty('bindingChanged')
    f.edit(draft => { draft.endpoints.unshift({ ...original, label: 'Recreated account' }) })
  }
  expect(f.receipt()).toMatchObject({ label: 'Original account', state: 'ok', input: 20, bindingChanged: true })
  expect(f.receipt()).not.toHaveProperty('currentLabel')
})

it('omits binding status when unsent or when the current Ollama binding cannot be verified', async () => {
  const f = await setup()
  const seat = await f.reserve()
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  expect(seat.admit()).toBe(true)
  seat.finish({ state: 'unsent' })
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  await f.send()
  expect(f.receipt()).toHaveProperty('bindingChanged', false)

  f.store.unreadable = true
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  f.store.unreadable = false
  f.store.incomplete = true
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  f.store.incomplete = false

  f.edit(draft => { draft.endpoints[0]!.enabled = false })
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  f.edit(draft => { draft.endpoints[0]!.enabled = true })
  f.hideProfiles()
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
})

it('checks the selected Ollama meter against the sent credential across shared groups', async () => {
  const f = await setup()
  f.refs.set('provider-alias', 'SECRET_REFERENCE')
  f.router.accountsChanged()
  await f.router.refresh()
  await f.send()
  expect(f.receipt()).toHaveProperty('bindingChanged', false)

  f.refs.set('provider-b', 'INDEPENDENT_REFERENCE')
  f.checks.reply.set('b', { kind: 'ok', includedUsd: 7 })
  f.edit(draft => { draft.endpoints.push({
    id: 'b', route: 'ollama', group: 'other', limit: 2, label: 'Independent account', providerRef: 'provider-b', enabled: true,
  }) })
  await vi.advanceTimersByTimeAsync(1000)
  await f.router.verify('b')
  expect(f.view().accounts.find(account => account.endpointIds?.includes('a'))?.meter?.includedUsd).toBe(7)
  expect(f.receipt()).not.toHaveProperty('bindingChanged')
  expect(f.receipt()).toMatchObject({ label: 'Original account', state: 'ok' })
})

it('omits same-binding evidence after a peer deletes and recreates a row between observations', async () => {
  const open = diskFixture()
  const f = await setup('ollama', open)
  await f.send()
  const peer = open(f.router.endpointPlan())
  const original = peer.read()
  const renamed = structuredClone(original)
  renamed.endpoints[0]!.label = 'Rename by peer'
  const saved = peer.save(renamed, original)
  expect(f.receipt()).toMatchObject({ currentLabel: 'Rename by peer', bindingChanged: false })

  const deletion = {
    ...saved, groups: saved.groups.filter(group => group.id !== 'main'),
    endpoints: saved.endpoints.filter(ep => ep.id !== 'a'),
  }
  const removed = peer.save(deletion, saved)
  const restored = peer.save({ ...saved, revision: removed.revision }, removed)
  expect(restored.revision).toBe(saved.revision + 2)

  const row = f.receipt()
  expect(row).toMatchObject({ label: 'Original account', state: 'ok' })
  expect(row).not.toHaveProperty('bindingChanged')
  expect(row).not.toHaveProperty('currentLabel')

  await f.send()
  expect(f.view().receipts[0]).not.toHaveProperty('bindingChanged')
  expect(f.receipt()).toHaveProperty('bindingChanged', false)
  f.edit(plan => { plan.endpoints[0]!.label = 'New account after the gap' })
  f.edit(plan => { plan.endpoints[0]!.label = 'Renamed again' })
  const [beforeGap, afterGap] = f.view().receipts
  expect(beforeGap).not.toHaveProperty('currentLabel')
  expect(afterGap).toMatchObject({ label: 'Rename by peer', currentLabel: 'Renamed again' })
  expect(afterGap).not.toHaveProperty('bindingChanged')
})
