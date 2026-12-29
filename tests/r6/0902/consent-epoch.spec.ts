import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { Lines } from '../../../subscription/lines.ts'
import { planKey } from '../../../subscription/plan-consent.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const cleanup: (() => void)[] = []
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f() })

function windows(route: string, token: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-switch-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const p = getCatalogProfile(route)!, ref = p.defaultProvider, baseURL = p.exactBases[0]!, model = p.flash1214Ids[0]!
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
      check: async () => ({ ...target, eligible: true, quotaUnknown: true, checkedAt: Date.now() }),
    })
    cleanup.push(() => { lines.dispose(); store.close() })
    const routes = createGatewayRoutes({
      lines, store, registry, profileOf: () => ({ profile, target }), otherModels: () => [],
      current: () => true, getProviderSeq: () => 1, resolveCredential: async () => ({ value: token }),
    }, new Map(), () => {})
    function toggle(enabled: boolean) {
      const plan = lines.endpointPlan()
      lines.save({ ...plan, endpoints: plan.endpoints.map(e => ({ ...e, enabled: e.id === ep.id && enabled })) })
    }
    const acquire = () => lines.acquire('desk', new AbortController().signal, undefined, undefined, { until: Date.now() + 300 })
    return { lines, store, toggle, acquire, gateway: () => routes.rows().some(row => row.eligible) }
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
}
