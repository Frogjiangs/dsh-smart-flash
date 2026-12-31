/** Two owners of one SQLite plan. Never send from a cached enabled row after its switch was turned off. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { runAccountCommand } from '../../../subscription/accounts.ts'
import { Lines } from '../../../subscription/lines.ts'
import { createOfficialLocks } from '../../../subscription/provider-state.ts'

const paid = 'deepseek-api'
const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const clean of cleanups.splice(0).reverse()) clean()
})

function pair(route: 'go' | typeof paid, meter = false) {
  const root = mkdtempSync(join(tmpdir(), 'smart-flash-switch-'))
  cleanups.push(() => rmSync(root, { recursive: true, maxRetries: 3 }))
  const file = join(root, 'lines.json')
  const seed = defaultEndpoints()
  for (const ep of seed.endpoints) ep.enabled = ep.route === route
  seed.groups.push({ id: 'balance', label: 'Balance', limit: 2, route: paid })
  seed.endpoints.push({ id: 'pay', label: 'Balance', group: 'balance', limit: 2, route: paid,
    providerRef: 'deepseek', enabled: route === paid, paidApproved: route === paid })
  const window = () => {
    const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), seed)
    const check = vi.fn(async () => ({ route, provider: 'example', model: 'example', baseURL: 'https://example.org',
      account: route, eligible: true, checkedAt: Date.now() }))
    const lines = new Lines({ store, file, registry: DEFAULT_REGISTRY, ...meter && { check }, target: ep => ({
      route: ep.route, provider: ep.providerRef ?? DEFAULT_REGISTRY.get(ep.route)!.defaultProvider!,
      baseURL: DEFAULT_REGISTRY.get(ep.route)!.approvedBaseURLs[0]!, model: 'deepseek-v4.1-flash',
    }) })
    cleanups.push(() => { lines.dispose(); store.close() })
    const on = (plan: EndpointPlan) => plan.endpoints.find(e => e.route === route)!
    function change(enabled: boolean) {
      const plan = lines.endpointPlan()
      on(plan).enabled = enabled
      return lines.save(plan, route === paid)
    }
    const acquire = (id: string) => lines.acquire(id, new AbortController().signal)
    return { store, lines, acquire, change, on, check }
  }
  return { a: window(), b: window(), file, root }
}

it.each(['off','replaced','off-on','rejected','unreadable','rename'])('keeps a late verification after %s only for the same enabled account', async state => {
  const { a, b } = pair('go')
  const endpoint = a.on(a.lines.endpointPlan()), save = vi.fn()
  const pending = runAccountCommand({
    kind: 'bindAccount', route: 'go', ref: 'opencode-go', source: 'opencode-go', label: 'Work', share: false, expectedEndpoint: endpoint.id,
  }, {
    read: () => a.lines.endpointPlan(), stamp: id => a.store.planStamp(id), save, check: vi.fn(),
    verify: async () => {
      await Promise.resolve()
      if (state === 'rejected') throw Error('SERVICE_HTTP_401')
      return { eligible: true }
    },
  })
  if (state === 'rename' || state === 'replaced') {
    const plan = b.lines.endpointPlan()
    if (state === 'rename') b.on(plan).label = 'Personal'
    else b.on(plan).providerRef = 'opencode-go-2'
    b.lines.save(plan)
  } else if (state === 'unreadable') vi.spyOn(a.store, 'planStamp').mockReturnValue(undefined)
  else {
    b.change(false)
    if (state === 'off-on') b.change(true)
  }
  if (state === 'rename') await expect(pending).resolves.toEqual({ endpointId: endpoint.id, verified: true })
  else await expect(pending).rejects.toThrow('ACCOUNT_LINK_CHANGED')
  expect(save).not.toHaveBeenCalled()
})

describe.each(['go', paid] as const)('two open instances, %s', route => {
  it('does not start a scheduled usage or balance check after a peer switched off', async () => {
    const { a, b } = pair(route, true)
    b.change(false)
    a.lines.seen()
    await Promise.resolve()
    expect(a.check).not.toHaveBeenCalled()
    b.change(true)
    await a.lines.refresh()
    expect(a.check).toHaveBeenCalled()
  })
  it('reads a peer switch before the next conversation and after refresh', async () => {
    const { a, b } = pair(route)
    const control = await a.acquire('control')
    expect(control.route).toBe(route)
    expect(control.admit()).toBe(true)
    control.finish({ state: 'ok' })
    b.change(false)
    await expect(a.acquire('after')).rejects.toThrow()
    await a.lines.refresh()
    expect(a.on(a.lines.endpointPlan()).enabled).toBe(false)
    expect(a.lines.view('after').endpointPlan.revision).toBe(b.lines.endpointPlan().revision)
    const rename = a.lines.endpointPlan()
    rename.groups[0]!.label = 'My account'
    a.lines.save(rename)
    expect(a.on(b.store.read()).enabled).toBe(false)
  })

  it('blocks a reservation held before the switch, including after a close and reopen', async () => {
    const { a, b } = pair(route)
    const before = await a.acquire('before')
    b.change(false)
    b.change(true)
    a.lines.reload()
    expect(before.admit()).toBe(false)
    before.finish({ state: 'unsent' })
    const fresh = await a.acquire('fresh')
    expect(fresh.admit()).toBe(true)
    fresh.finish({ state: 'ok' })
    expect(a.lines.seatsOut()).toBe(0)
  })

  it('checks again at the last synchronous admission, even with no refresh', async () => {
    const { a, b } = pair(route)
    const before = await a.acquire('before')
    b.change(false)
    expect(before.admit()).toBe(false)
    before.finish({ state: 'unsent' })
    expect(a.lines.seatsOut()).toBe(0)
  })

  it('never interprets a lost database connection as confirmation', async () => {
    const { a } = pair(route)
    const held = await a.acquire('before')
    a.store.close()
    expect(held.admit()).toBe(false)
    held.finish({ state: 'unsent' })
  })

  it('keeps a reply already started and permits unrelated edits', async () => {
    const { a, b } = pair(route)
    const held = await a.acquire('before')
    const plan = b.lines.endpointPlan()
    plan.groups[0]!.label = 'Changed in B'
    b.lines.save(plan)
    expect(held.admit()).toBe(true)
    b.change(false)
    expect(a.on(a.lines.view('before').endpointPlan).enabled).toBe(false)
    expect(a.lines.seatsOut()).toBe(1)
    held.finish({ state: 'ok' })
    expect(a.lines.seatsOut()).toBe(0)
    await expect(a.acquire('after')).rejects.toThrow()
  })
})

it('honours the peer’s unsaved official off marker while SQLite refuses writes', async () => {
  const { a, b } = pair(paid)
  const before = await a.acquire('before')
  const locked = () => { throw Error('temporarily locked') }
  vi.spyOn(a.store, 'save').mockImplementation(locked)
  vi.spyOn(b.store, 'save').mockImplementation(locked)
  b.change(false)
  expect(b.lines.officialOffKept()).toBe(true)
  expect(before.admit()).toBe(false)
  before.finish({ state: 'unsent' })
  await expect(a.acquire('after')).rejects.toThrow()
  vi.restoreAllMocks()
  a.lines.reload()
  expect(a.on(a.store.read()).enabled).toBe(false)
})

it('checks the actual payment source on disk, without silently choosing another one', () => {
  const { root } = pair('go')
  const file = join(root, 'official-locks.json')
  const a = createOfficialLocks(file)
  a.lock('pay', 'deepseek')
  const b = createOfficialLocks(file)
  expect(a.current?.('pay', 'deepseek')).toBe(true)
  b.clear()
  expect(a.current?.('pay', 'deepseek')).toBe(false)
  b.lock('pay', 'other')
  expect(a.current?.('pay', 'deepseek')).toBe(false)
  expect(a.current?.('pay', 'other')).toBe(false)
  a.refresh?.()
  expect(a.current?.('pay', 'other')).toBe(true)
})
