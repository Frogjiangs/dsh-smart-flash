import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { Lines } from '../../../subscription/lines.ts'
import { planKey, PlanConsent } from '../../../subscription/plan-consent.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const cleanup: (() => void)[] = []
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f() })

function windows(route: string, token: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-switch-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const p = getCatalogProfile(route)!, ref = p.defaultProvider, baseURL = p.exactBases[0]!, model = p.flash1214Ids[0] ?? p.supportedModelIds[0]!
  const explicit = p.flash1214Ids.length ? undefined : model
  const target = { route, ref, baseURL, model, provider: ref }
  const profile = { apiKeyEnv: 'KEY', api: p.api, baseURL, models: [{ id: model }] }
  const group = { id: 'g1', label: 'Test', route, limit: 2 }
  const ep = { ...group, id: 'e1', group: group.id, providerRef: ref, enabled: true }
  const stamp = planKey(target, profile.apiKeyEnv, token)
  return function open(wait?: Promise<void>) {
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), { revision: 0, groups: [...defaultEndpoints().groups, group], endpoints: [...defaultEndpoints().endpoints.map(e => ({ ...e, enabled: false })), ep] })
    const registry = createChannelRegistry(() => ({ [ref]: profile }), () => [ep])
    const lines = new Lines({
      store, registry, file: join(dir, 'lines.json'), target: () => target,
      keyStamp: async () => { if (wait) await wait; return stamp },
      credentialCheck: async () => ({ valid: true, account: 'one-wallet', stamp: () => stamp }),
      check: async () => ({ ...target, account: 'one-wallet', eligible: true, quotaUnknown: true, reason: p.quotaCredential ? 'QUOTA_KEY_NOT_CONFIGURED' : 'UNSUPPORTED_QUOTA_KIND', checkedAt: Date.now() }),
    })
    cleanup.push(() => { lines.dispose(); store.close() })
    const grants = openGrants(dir)
    cleanup.push(() => grants.issuer.close())
    const routes = createGatewayRoutes({
      lines, store, registry, profileOf: () => ({ profile, target }), otherModels: () => explicit ? [{ id: explicit }] : [],
      current: () => true, getProviderSeq: () => 1, resolveCredential: async () => ({ value: token }),
    }, grants, () => {})
    function toggle(enabled: boolean) {
      const plan = lines.endpointPlan()
      lines.save({ ...plan, endpoints: plan.endpoints.map(e => ({ ...e, enabled: e.id === ep.id && enabled })) })
    }
    const acquire = () => lines.acquire('desk', new AbortController().signal, undefined, undefined, { until: Date.now() + 300, model: explicit })
    return { lines, store, toggle, acquire, file: join(dir, 'plan-consent.json'), gateway: () => routes.rows().some(row => row.eligible) }
  }
}

for (const [route, token] of [
  ['qwen-token-plan-individual-cn', 'sk-sp-test1'], ['qwen-token-plan-individual', 'sk-sp-test1'],
  ['baidu-qianfan-token-personal', 'bce-test-1'], ['zenmux-builder', 'sk-ss-v1-test1'],
]) {
  it(route + ' keeps consent on restart, but a busy withdrawal cannot revive it', async () => {
    const open = windows(route!, token!), a = open()
    await a.lines.setOverageConsent('e1', true)
    const b = open()
    await b.lines.refresh()
    const before = await b.acquire()
    expect(before.admit()).toBe(true)
    before.finish({ state: 'ok' })
    expect(b.gateway()).toBe(true)
    const held = await b.acquire()
    const lock = a.store.withConsentLock.bind(a.store)
    let busy = 0
    const blocked = vi.spyOn(a.store, 'withConsentLock').mockImplementation(write =>
      b.store.withConsentLock(() => {
        let saved = false
        a.store.withoutWait(() => {
          try { saved = lock(write) } catch (e) {
            if ((e as { errcode?: number }).errcode === 5) busy++
            throw e
          }
        })
        return saved
      }))
    cleanup.push(() => blocked.mockRestore())
    a.toggle(false)
    a.toggle(true)
    expect(busy).toBeGreaterThan(0)
    expect(a.lines.overageConsentSaved()).toBe(false)
    expect(held.admit()).toBe(false)
    held.finish({ state: 'unsent' })
    const c = open()
    await c.lines.refresh()
    expect([await c.lines.verifyPlanKey('e1'), c.gateway()]).toEqual([false, false])
    await expect(c.acquire()).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
    await c.lines.setOverageConsent('e1', true)
    await c.lines.refresh()
    blocked.mockRestore()
    a.lines.dispose()
    expect(c.gateway()).toBe(true)
  })
  it(route + ' rejects a delayed first confirmation across disable and enable', async () => {
    const open = windows(route!, token!), blocked = Promise.withResolvers<void>()
    const a = open(blocked.promise), b = open()
    const saving = a.lines.setOverageConsent('e1', true)
    b.toggle(false)
    b.toggle(true)
    blocked.resolve()
    await expect(saving).rejects.toThrow(/改过/)
    const c = open()
    await c.lines.refresh()
    expect([await c.lines.verifyPlanKey('e1'), c.gateway()]).toEqual([false, false])
    await expect(c.acquire()).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  })
  it(route + ' rejects a late first confirmation and an older file after a peer has withdrawn', async () => {
    const open = windows(route!, token!), blocked = Promise.withResolvers<void>()
    const a = open(blocked.promise), b = open()
    const late = a.lines.setOverageConsent('e1', true)
    await b.lines.setOverageConsent('e1', true)
    const oldFile = readFileSync(b.file)
    await b.lines.setOverageConsent('e1', false)
    blocked.resolve()
    await expect(late).rejects.toThrow(/改过/)
    writeFileSync(b.file, oldFile)
    const c = open()
    await c.lines.refresh()
    expect([await c.lines.verifyPlanKey('e1'), c.gateway()]).toEqual([false, false])
    await expect(c.acquire()).rejects.toThrow()
    await c.lines.setOverageConsent('e1', true)
    await c.lines.refresh()
    expect([await c.lines.verifyPlanKey('e1'), c.gateway()]).toEqual([true, true])
  })
}

it('a withdrawal survives a busy writer and the closing process without removing a later confirmation', async () => {
  const open = windows('qwen-token-plan-individual-cn', 'sk-sp-test1'), a = open()
  await a.lines.setOverageConsent('e1', true)
  const b = open()
  await b.lines.refresh()
  expect(b.gateway()).toBe(true)
  const lock = vi.spyOn(a.store, 'withConsentLock').mockImplementation(() => { throw Error('busy') })
  await a.lines.setOverageConsent('e1', false)
  expect(a.lines.overageConsentSaved()).toBe(false)
  expect(b.gateway()).toBe(false)
  const c = open()
  await c.lines.refresh()
  await expect(c.acquire()).rejects.toThrow()
  await c.lines.setOverageConsent('e1', true)
  await c.lines.refresh()
  lock.mockRestore()
  a.lines.dispose()
  expect(c.gateway()).toBe(true)
  const restored = open()
  await restored.lines.refresh()
  expect(restored.gateway()).toBe(true)
})

it('other open panels uncheck consent when the owner withdraws without changing the plan', async () => {
  const route = 'qwen-token-plan-individual-cn', open = windows(route, 'sk-sp-test1'), a = open()
  await a.lines.setOverageConsent('e1', true)
  const b = open()
  await b.lines.refresh()
  const displayed = () => b.lines.view('desk').channels.find(c => c.id === route)?.overageConsent?.confirmed
  expect(displayed()).toContain('e1')
  await a.lines.setOverageConsent('e1', false)
  expect(displayed()).not.toContain('e1')
  await expect(b.acquire()).rejects.toThrow()
})

it('withdraws from the 0.9.2 file even if the database stays busy until exit', async () => {
  const a = windows('baidu-qianfan-token-personal', 'bce-test-1')()
  await a.lines.setOverageConsent('e1', true)
  const file = () => JSON.parse(readFileSync(a.file, 'utf8')).consent
  expect(Object.keys(file())).toHaveLength(1)
  const db = new DatabaseSync(join(dirname(a.file), 'endpoints.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    await a.lines.setOverageConsent('e1', false)
    expect(a.lines.overageConsentSaved()).toBe(false)
    expect(a.lines.view('desk').channels.find(c => c.id === 'baidu-qianfan-token-personal')?.overageConsent?.pending).toEqual(['e1'])
    // An immediate rollback can read only the v1 file and the old SQLite generation.
    expect(file()).toEqual({})
    const attempt = vi.spyOn(a.store, 'withoutWait')
    a.lines.dispose()
    expect(attempt).toHaveBeenCalled()
    expect(file()).toEqual({})
  } finally { db.close() }
})

it('an interrupted withdrawal leaves other grants and a later replacement untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-legacy-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'plan-consent.json')
  let generation = 0
  const open = () => new PlanConsent(file, async id => 'account-' + id, id => id === 'a' ? generation : 0)
  const first = open()
  await first.give('a', () => first.write())
  await first.give('b', () => first.write())
  const old = open()
  expect(old.has('a')).toBe(true)
  first.withdraw('a', 0)
  expect([open().has('a'), open().has('b')]).toEqual([false, true])
  generation++
  const next = open()
  expect(await next.give('a', () => next.write())).toBe('given')
  old.withdraw('a', 0)
  expect(first.write()).toBe(true)
  expect([open().has('a'), open().has('b')]).toEqual([true, true])
  expect(next.current('a')).toBe(true)
})

it.each(['unrelated edit', 'unreadable database'])('revokes the last verified account during an %s', async problem => {
  const open = windows('baidu-qianfan-token-personal', 'bce-test-1'), a = open()
  await a.lines.setOverageConsent('e1', true)
  if (problem === 'unrelated edit') {
    const b = open(), plan = b.lines.endpointPlan()
    plan.groups[0]!.label = 'Renamed'
    b.lines.save(plan)
  } else {
    vi.spyOn(a.store, 'planStamp').mockReturnValue(undefined)
    vi.spyOn(a.store, 'consentEpoch').mockImplementation(() => { throw Error('unreadable') })
    vi.spyOn(a.store, 'withConsentLock').mockImplementation(() => { throw Error('busy') })
  }
  try {
    await a.lines.setOverageConsent('e1', false)
    expect(JSON.parse(readFileSync(a.file, 'utf8')).consent).toEqual({})
  } finally { vi.restoreAllMocks() }
  expect(await open().lines.verifyPlanKey('e1')).toBe(false)
})

it('a file-lock failure still advances the generation, then removes the obsolete grant on retry', async () => {
  const a = windows('baidu-qianfan-token-personal', 'bce-test-1')()
  await a.lines.setOverageConsent('e1', true)
  const old = a.store.consentEpoch('e1'), lock = new DatabaseSync(a.file + '.lock')
  try {
    lock.exec('BEGIN IMMEDIATE')
    await a.lines.setOverageConsent('e1', false)
    expect(a.store.consentEpoch('e1')).toBe(old + 1)
    expect(a.lines.overageConsentSaved()).toBe(false)
  } finally { lock.close() }
  a.lines.dispose()
  expect(JSON.parse(readFileSync(a.file, 'utf8')).consent).toEqual({})
})

it.each(['retry', 'recheck', 'replace'])('a cold window can revoke before its key check resolves (%s)', async how => {
  const open = windows('baidu-qianfan-token-personal', 'bce-test-1'), owner = open()
  await owner.lines.setOverageConsent('e1', true)
  const wait = Promise.withResolvers<void>(), cold = open(wait.promise)
  const generation = cold.store.consentEpoch('e1'), lock = new DatabaseSync(cold.file + '.lock')
  try {
    lock.exec('BEGIN IMMEDIATE')
    await cold.lines.setOverageConsent('e1', false)
    expect(cold.lines.overageConsentSaved()).toBe(false)
    expect(cold.store.consentEpoch('e1')).toBe(generation + 1)
  } finally { lock.close() }
  if (how === 'recheck') cold.lines.accountsChanged()
  if (how === 'replace') await owner.lines.setOverageConsent('e1', true)
  cold.lines.dispose()
  wait.resolve()
  const disk = Object.keys(JSON.parse(readFileSync(cold.file, 'utf8')).consent)
  expect(disk).toHaveLength(how === 'replace' ? 1 : 0)
  expect(await open().lines.verifyPlanKey('e1')).toBe(how === 'replace')
})

it('a pending withdrawal cannot block a fresh confirmation after a peer re-enables the account', async () => {
  const open = windows('baidu-qianfan-token-personal', 'bce-test-1'), a = open()
  await a.lines.setOverageConsent('e1', true)
  const b = open()
  const blocked = vi.spyOn(a.store, 'withConsentLock').mockImplementation(() => { throw Error('busy') })
  await a.lines.setOverageConsent('e1', false)
  b.toggle(false)
  b.toggle(true)
  await a.lines.refresh()
  blocked.mockRestore()
  await a.lines.setOverageConsent('e1', true)
  expect(await a.lines.verifyPlanKey('e1')).toBe(true)
})

it.each(['settings','credentials'])('an early %s notice cannot remove a new confirmation under an old row id', async notice => {
  const route = 'baidu-qianfan-token-personal', open = windows(route, 'bce-test-1')
  const a = open(), b = open(), updated = b.lines.endpointPlan()
  updated.endpoints.find(e => e.id === 'e1')!.providerRef = route + '-2'
  b.lines.save(updated)
  await b.lines.setOverageConsent('e1', true)
  const saved = readFileSync(b.file)
  expect(await b.lines.verifyPlanKey('e1')).toBe(true)
  // The DSH settings notification can arrive before a panel read refreshes A's cached account list.
  if (notice === 'credentials') a.lines.accountsChanged()
  else a.lines.invalidateQuotaProofs()
  await a.lines.refresh()
  expect(readFileSync(b.file)).toEqual(saved)
  expect(a.lines.endpointPlan().endpoints.find(e => e.id === 'e1')?.providerRef).toBe(route + '-2')
  expect(await a.lines.verifyPlanKey('e1')).toBe(true)
  expect(await b.lines.verifyPlanKey('e1')).toBe(true)
})
