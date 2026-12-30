import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createHostProviders, createOfficialLocks } from '../../../subscription/host-providers.ts'
import { PlanConsent, planKey } from '../../../subscription/plan-consent.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const route = 'baidu-qianfan-token-personal', id = 'my-line'
const catalog = getCatalogProfile(route)!, ref = catalog.defaultProvider
const baseURL = catalog.exactBases[0]!, active = 'deepseek-v4.1-flash-1017', retired = 'deepseek-v4.1-flash-1214'
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sf-missing-model-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function host() {
  const row = { apiKeyEnv: 'FIRST', baseURL, api: catalog.api, models: [{ id: retired }] }
  const live = { ...row, apiKeyEnv: 'CURRENT', headers: {} as Record<string, string> }
  const rows = { [ref]: row }, ep: EndpointConfig = { id, route, enabled: true, label: 'Account', group: 'mine', limit: 1, providerRef: ref }
  const keys: Record<string, string> = { FIRST: 'bce-old', CURRENT: 'bce-one' }
  const resolve = vi.fn(async (name: string) => ({ value: keys[name] }))
  const providers = createHostProviders({
    ctx: { on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {}, credentials: { resolve } } as never,
    root, store: { read: () => ({ revision: 1, groups: [], endpoints: [ep] }) } as never,
    registry: createChannelRegistry(() => rows, () => [ep]), providers: () => rows, stored: () => undefined,
    effectiveProfiles: () => new Map([[ref, live]]), account: { ready: () => false, signedIn: () => false } as never,
    officialLocks: createOfficialLocks(), endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
  })
  return { row, live, ep, resolve, keys, providers }
}

describe('An account that has lost its only supported model', () => {
  it('can still lose its old consent without agreeing to any new use, reading a quota or inventing a model', async () => {
    const { ep, keys, providers, resolve, live, row } = host()
    try {
      const legacy = planKey({ route, ref, baseURL }, 'CURRENT', keys.CURRENT!)
      expect(await providers.keyStamp(ep, true)).toBe(legacy)
      expect(resolve.mock.calls).toEqual([['CURRENT']])
      await expect(providers.keyStamp(ep)).rejects.toThrow(/MODEL_/)
      await expect(providers.credentialCheck(ep)).rejects.toThrow(/MODEL_/)
      expect(() => providers.profileOf(ep)).toThrow(/MODEL_/)
      keys.CURRENT = 'bce-two'
      expect(await providers.keyStamp(ep, true)).toBe(planKey({ route, ref, baseURL }, 'CURRENT', keys.CURRENT))
      expect(row.models).toEqual([{ id: retired }])
      expect(live.models).toEqual(row.models)
    } finally { providers.dispose() }
  })
  it.each([
    { baseURL: 'https://qianfan.baidubce.com/v2' }, { api: 'other' }, { headers: { 'x-override': 'no' } }, { apiKeyEnv: '' },
  ])('does not resolve a credential for a conflicting effective profile %o', async patch => {
    const { ep, providers, resolve, live } = host()
    try {
      Object.assign(live, patch)
      expect(await providers.keyStamp(ep, true).catch(() => undefined)).toBeUndefined()
      expect(resolve).not.toHaveBeenCalled()
    } finally { providers.dispose() }
  })
})

describe.each([0, 4])('Consent across a change from automatic to manual model selection, generation %s', epoch => {
  it('accepts the earlier on-file grant for explicit models, but older releases cannot spend a new grant', async () => {
    const file = join(root, 'plan-consent.json')
    const stamp = planKey({ route, ref, baseURL }, 'CURRENT', 'bce-one')
    const old = () => new PlanConsent(file, async () => stamp, () => epoch)
    const current = () => new PlanConsent(file, async () => stamp, () => epoch, () => true)
    const before = old()
    expect(await before.give(id, () => before.write())).toBe('given')
    const previous = readFileSync(file, 'utf8')
    const after = current()
    expect(await after.check(id)).toBe(false)
    expect(after.current(id)).toBe(true)
    expect(after.matches(id, stamp)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(await after.give(id, () => after.write())).toBe('given')
    const saved = readFileSync(file, 'utf8')
    expect(saved).not.toBe(previous)
    expect(saved).not.toMatch(/bce-one|CURRENT|my-line|qianfan/)
    expect(before.current(id)).toBe(false)
    const restart = current()
    expect(await restart.check(id)).toBe(false)
    expect(restart.matches(id, stamp)).toBe(true)
    const back = old()
    expect(back.matches(id, stamp)).toBe(false)
    expect(await back.check(id)).toBe(true)
    expect(back.current(id)).toBe(false)
  })
  it('does not let a replacement key borrow an old grant or replay it after switching back', async () => {
    const file = join(root, 'plan-consent.json')
    const { providers, ep, live, row, keys } = host()
    try {
      const was = new PlanConsent(file, async () => planKey({ route, ref, baseURL }, 'CURRENT', 'bce-one'), () => epoch)
      expect(await was.give(id, () => was.write())).toBe('given')
      const next = () => new PlanConsent(file, async (_, checking) => providers.keyStamp(ep, checking), () => epoch, () => true)
      const after = next()
      expect(await after.give(id, () => after.write())).toBe('unread')
      keys.CURRENT = 'bce-two'
      expect(await after.check(id)).toBe(true)
      expect(after.write()).toBe(true)
      keys.CURRENT = 'bce-one'
      live.models = row.models = [{ id: active }, { id: retired }]
      expect(next().has(id)).toBe(false)
      expect(was.matches(id, planKey({ route, ref, baseURL }, 'CURRENT', 'bce-one'))).toBe(false)
    } finally { providers.dispose() }
  })
})
