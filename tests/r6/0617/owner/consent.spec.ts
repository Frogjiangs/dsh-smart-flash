/** Consent for Go and Ollama is given per account. A change to one account never stops the others, and an account nobody confirmed gets nothing. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { digest } from '../../../../subscription/gateway-state.ts'
import { Lines } from '../../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { stopwatch } from '../../clock.ts'
import { done, frame, meter, ownerFixture, peer } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const status = { kind: 'gatewayStatus' } as const, allow = { kind: 'setGatewayMeteredPools', allow: true } as const
const disk = (f: Fixture) => JSON.parse(readFileSync(join(f.root, 'gateway', 'state.json'), 'utf8'))
const saved = (f: Fixture) => Object.keys(disk(f).consent ?? {}).sort()
const ids = (...list: string[]) => list.map(id => digest(id)).sort()
const consented = (metered: string[], pending: string[]) => ({ allowMeteredPools: metered.length > 0,
  ...pending.length ? { meteredPending: pending.map(id => expect.objectContaining({ id, route: 'go' })) } : {} })
const real = Date.now
afterEach(() => { Date.now = real })

/** `a` has the least left, so any other account that may be used is used first. */
const quota = (id: string) => ({ ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: id === 'a' ? 60 : 20 })) })
/** Accounts of OpenCode Go, each its own key and quota. Everything else is off. */
async function pool(...names: string[]) {
  const went: string[] = [], held = new Map<string, PromiseWithResolvers<void>>()
  const f = await ownerFixture({ transport: async function* (request, binding, admit) {
    if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
    went.push(binding.ep.id)
    yield Buffer.from(frame({ content: 'a' }))
    if (JSON.stringify(request.messages).includes('slow')) { const wait = Promise.withResolvers<void>(); held.set(binding.ep.id, wait); await wait.promise }
    yield Buffer.from(done)
  } })
  const change = async (edit: (plan: ReturnType<Fixture['lines']['endpointPlan']>) => void, ...check: string[]) => {
    const plan = f.lines.endpointPlan()
    edit(plan)
    f.lines.save(plan)
    for (const id of check) await f.lines.verify(id)
  }
  const add = (...list: string[]) => change(plan => {
    const ep = plan.endpoints.find(e => e.id === 'go')!, group = plan.groups.find(g => g.id === 'go')!
    for (const id of list) {
      f.profiles[id] = { ...f.profiles.go!, apiKeyEnv: 'TEST_' + id }
      f.meters[id] = quota(id)
      plan.groups.push({ ...group, id, label: 'Account ' + id })
      plan.endpoints.push({ ...ep, id, group: id, label: 'Account ' + id, enabled: true, providerRef: 'test-' + id })
    }
  }, ...list)
  const turn = (id: string, on: boolean) => change(plan => { plan.endpoints.find(e => e.id === id)!.enabled = on }, ...on ? [id] : [])
  await change(plan => { for (const e of plan.endpoints) e.enabled = false })
  await add(...names)
  const { token } = await f.issue('pi', 'openai-chat').catch(async () => { await f.command(allow); return f.issue('pi', 'openai-chat') })
  const ask = async (text = 'question') => {
    const reply = await f.post(token, { stream: text === 'slow', messages: [{ role: 'user', content: text + ' ' + Math.random() }] })
    return { status: reply.status, body: reply.text().catch(() => 'cut') }
  }
  /** Everything ever asked of this account: a key read, or a request sent. */
  const touched = (id: string) => went.filter(x => x === id).length + f.resolved.filter(x => x === 'TEST_' + id).length
  const read = (): Promise<any> => f.command(status)
  /** Another DSH start with the same data. */
  const restart = async () => {
    await f.owner.stop()
    const owner = createSmartFlashOwner(f.deps)
    const look = (): Promise<any> => owner.command(status, peer())
    await vi.waitFor(async () => expect(await look()).toMatchObject({ phase: 'running' }))
    return { owner, read: look, command: (cmd: unknown): Promise<any> => owner.command(cmd, peer()),
      ask: async () => (await fetch('http://127.0.0.1:' + (await look()).port + '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + token },
        body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'again' + Math.random() }] }) })).status }
  }
  return { f, went, held, add, turn, change, ask, touched, read, restart }
}

describe('consent per account', () => {
  it('requires a fresh confirmation even when two saves land before the next notification', async () => {
    const p = await pool('a', 'b')
    try {
      await Promise.all([p.turn('b', false), p.turn('b', true)])
      expect((await p.ask()).status).toBe(200)
      expect(p.went).toEqual(['a'])
      expect(saved(p.f)).toEqual(ids('a'))
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
    } finally { await p.f.close() }
  })

  it('withdraws a disabled account even when another DSH makes both edits before this one reloads', async () => {
    const p = await pool('a', 'b')
    const lines = new Lines({ store: p.f.store, registry: p.f.deps.registry, target() { throw Error('unused') } })
    const other = createSmartFlashOwner({ ...p.f.deps, lines })
    try {
      await vi.waitFor(async () => expect(await other.command(status, peer())).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
      for (const enabled of [false, true]) {
        const plan = lines.endpointPlan()
        plan.endpoints.find(e => e.id === 'b')!.enabled = enabled
        lines.save(plan)
      }
      p.f.lines.reload()
      expect((await p.ask()).status).toBe(200)
      expect(p.went).toEqual(['a'])
      expect(saved(p.f)).toEqual(ids('a'))
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
    } finally { await other.stop(); lines.dispose(); await p.f.close() }
  })

  it('stops all sends if the complete account table is damaged but the legacy table still loads', async () => {
    const p = await pool('a')
    const db = new DatabaseSync(join(p.f.root, 'endpoints.sqlite'))
    try {
      expect((await p.ask()).status).toBe(200)
      const row = db.prepare('SELECT body FROM endpoint_config_v2').get()!
      db.prepare('UPDATE endpoint_config_v2 SET body = ?').run('{')
      expect((await p.ask()).status).toBe(503)
      expect(p.went).toEqual(['a'])
      db.prepare('UPDATE endpoint_config_v2 SET body = ?').run(row.body!)
      expect((await p.ask()).status).toBe(200)
      expect(saved(p.f)).toEqual(ids('a'))
    } finally { db.close(); await p.f.close() }
  })

  it('never sends anything to a new account before it is confirmed, while the old one goes on', async () => {
    const p = await pool('a')
    try {
      expect(await p.read()).toMatchObject(consented(['a'], []))
      expect((await p.read()).meteredPending).toBeUndefined()
      await p.add('b')
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
      expect((await p.read()).meteredPending[0].label).toBe('Account b')
      for (let n = 0; n < 8; n++) expect((await p.ask()).status).toBe(200)
      // Not even when the confirmed one has nothing left.
      p.f.meters.a = { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: 100 })) }
      await p.f.lines.verify('a')
      for (let n = 0; n < 3; n++) expect((await p.ask()).status).toBe(503)
      expect(p.touched('b')).toBe(0)
      expect(p.went).toEqual(Array(8).fill('a'))
      expect(saved(p.f)).toEqual(ids('a'))
      const next = await p.f.command({ ...allow, accounts: ['b'] })
      expect(next).toMatchObject({ allowMeteredPools: true })
      expect(next.meteredPending).toBeUndefined()
      expect((await p.ask()).status).toBe(200)
      expect(p.went.at(-1)).toBe('b')
      expect(saved(p.f)).toEqual(ids('a', 'b'))
    } finally { await p.f.close() }
  })

  it('confirms only the accounts the user was shown', async () => {
    const p = await pool('a')
    try {
      await p.f.command({ ...allow, allow: false })
      await p.add('b', 'c')
      const next = await p.f.command({ ...allow, accounts: ['a', 'c', 'gone'] })
      expect(next).toMatchObject(consented(['a', 'c'], ['b']))
      expect(saved(p.f)).toEqual(ids('a', 'c'))
      for (let n = 0; n < 6; n++) expect((await p.ask()).status).toBe(200)
      expect(p.touched('b')).toBe(0)
      for (const accounts of ['a', [], [''], [1], ['a', 'a'], ['x'.repeat(300)]]) await expect(p.f.command({ ...allow, accounts } as never)).rejects.toThrow('INVALID_GATEWAY_COMMAND')
      await expect(p.f.command({ ...allow, allow: false, accounts: ['a'] } as never)).rejects.toThrow('INVALID_GATEWAY_COMMAND')
    } finally { await p.f.close() }
  })

  it('withdraws a disabled account alone, stops its running request and asks again when it comes back', async () => {
    const p = await pool('a', 'b')
    try {
      expect(await p.read()).toMatchObject(consented(['a', 'b'], []))
      const slow = [await p.ask('slow'), await p.ask('slow'), await p.ask('slow')]
      expect(slow.map(r => r.status)).toEqual([200, 200, 200])
      await vi.waitFor(() => expect([...p.held.keys()].sort()).toEqual(['a', 'b']))
      await p.turn('b', false)
      await p.read()
      const answers = p.went.map((id, n) => [id, slow[n]!.body] as const)
      expect(await answers.find(([id]) => id === 'b')![1]).not.toContain('[DONE]')
      p.held.get('a')!.resolve()
      expect(await answers.find(([id]) => id === 'a')![1]).toContain('[DONE]')
      expect(saved(p.f)).toEqual(ids('a'))
      expect((await p.ask()).status).toBe(200)
      await p.turn('b', true)
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
      const before = p.touched('b')
      for (let n = 0; n < 6; n++) expect((await p.ask()).status).toBe(200)
      const next = await p.restart()
      try {
        await vi.waitFor(async () => expect(await next.read()).toMatchObject(consented(['a'], ['b'])))
        for (let n = 0; n < 4; n++) expect(await next.ask()).toBe(200)
        expect(p.touched('b')).toBe(before)
      } finally { await next.owner.stop() }
    } finally { for (const w of p.held.values()) w.resolve(); await p.f.close() }
  })

  it.each(['key', 'provider', 'address'] as const)('withdraws only the account whose %s changed', async what => {
    const p = await pool('a', 'b')
    try {
      const before = p.touched('b')
      if (what === 'key') { p.f.lines.accountsChanged('TEST_b'); p.f.lines.invalidateProviders() }
      if (what === 'provider') await p.change(plan => { p.f.profiles.other = p.f.profiles.b!; plan.endpoints.find(e => e.id === 'b')!.providerRef = 'test-other' })
      if (what === 'address') p.f.profiles.b = { ...p.f.profiles.b!, apiKeyEnv: 'TEST_b2' }
      await p.f.lines.verify('b').catch(() => {})
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
      for (let n = 0; n < 6; n++) expect((await p.ask()).status).toBe(200)
      expect(p.touched('b')).toBe(before)
      expect(saved(p.f)).toEqual(ids('a'))
    } finally { await p.f.close() }
  })

  it('refuses nothing while DSH reads every quota again because some provider or key was changed', async () => {
    const p = await pool('a')
    try {
      const add = p.add('b')
      p.f.lines.accountsChanged('TEST_b')
      p.f.lines.invalidateProviders()
      const took = stopwatch()
      expect((await p.read()).models).toHaveLength(1)
      expect(await Promise.all(Array.from({ length: 3 }, async () => (await p.ask()).status))).toEqual([200, 200, 200])
      expect(took()).toBeLessThan(1000)
      await add
      // An account that cannot be read is not waited for longer than a reading takes.
      p.f.meters.a = { ...meter(), readFailed: true }
      p.f.lines.invalidateProviders()
      const again = stopwatch()
      expect((await p.ask()).status).toBe(503)
      expect(again()).toBeLessThan(1000)
      expect(p.touched('b')).toBe(0)
    } finally { await p.f.close() }
  })

  it('withdraws only the account whose key is another one when it is read for sending', async () => {
    const p = await pool('a', 'b'), resolve = p.f.deps.resolveCredential
    try {
      p.f.deps.resolveCredential = async ref => ref === 'TEST_b' ? { value: 'someone-elses-key' } : resolve(ref)
      const replies: number[] = []
      for (let n = 0; n < 8; n++) replies.push((await p.ask()).status)
      expect(replies.filter(s => s !== 200)).toEqual([503])
      expect(p.went).not.toContain('b')
      expect(await p.read()).toMatchObject(consented(['a'], ['b']))
      expect(saved(p.f)).toEqual(ids('a'))
    } finally { await p.f.close() }
  })

  it('stops every one of them while the account table cannot be read, and goes on afterwards', async () => {
    const p = await pool('a', 'b')
    try {
      const unreadable = vi.spyOn(p.f.store, 'unreadable', 'get').mockReturnValue(true)
      expect(await p.read()).toMatchObject({ allowMeteredPools: false, models: [] })
      expect((await p.ask()).status).toBe(503)
      expect(p.went).toEqual([])
      unreadable.mockRestore()
      expect(await p.read()).toMatchObject(consented(['a', 'b'], []))
      expect((await p.ask()).status).toBe(200)
      expect(saved(p.f)).toEqual(ids('a', 'b'))
    } finally { await p.f.close() }
  })

  it('does not tell the user to confirm again while the only saved account has no readable key', async () => {
    const p = await pool('a')
    try {
      p.f.deps.resolveCredential = async () => undefined
      const next = await p.restart()
      try {
        const view = await next.read()
        expect(view).toMatchObject({ models: [], allowMeteredPools: false, meteredReady: false })
        expect(view.meteredPending).toBeUndefined()
        expect(saved(p.f)).toEqual(ids('a'))
        await next.command({ ...allow, allow: false })
        expect(saved(p.f)).toEqual([])
      } finally { await next.owner.stop() }
    } finally { await p.f.close() }
  })

  it.each(['replaced', 'unreadable'] as const)('restores the others when one key was %s while DSH was closed', async what => {
    const p = await pool('a', 'b'), resolve = p.f.deps.resolveCredential
    try {
      p.f.deps.resolveCredential = async ref => ref === 'TEST_b' ? what === 'replaced' ? { value: 'new' } : undefined : resolve(ref)
      const next = await p.restart()
      try {
        await vi.waitFor(async () => expect(await next.read()).toMatchObject({ allowMeteredPools: true }))
        for (let n = 0; n < 6; n++) expect(await next.ask()).toBe(200)
        expect(p.went).not.toContain('b')
        if (what === 'replaced') {
          expect(await next.read()).toMatchObject(consented(['a'], ['b']))
          expect(saved(p.f)).toEqual(ids('a'))
        } else {
          // Its consent is still there. It only counts again once the key is seen to be the same.
          expect((await next.read()).meteredPending).toBeUndefined()
          expect(saved(p.f)).toEqual(ids('a', 'b'))
          p.f.deps.resolveCredential = resolve
          p.f.lines.checkLinesChanged()
          await vi.waitFor(async () => { await next.ask(); expect(p.went).toContain('b') })
        }
      } finally { await next.owner.stop() }
    } finally { await p.f.close() }
  })

  it('restores a confirmed account without waiting for another key that has not loaded', async () => {
    const p = await pool('a', 'b'), resolve = p.f.deps.resolveCredential
    const slow = Promise.withResolvers<void>()
    p.f.deps.resolveCredential = async ref => { if (ref === 'TEST_b') await slow.promise; return resolve(ref) }
    try {
      const next = await p.restart()
      try {
        await vi.waitFor(async () => expect(await next.read()).toMatchObject({ allowMeteredPools: true }))
        expect(await next.ask()).toBe(200)
        expect(p.went).toEqual(['a'])
        await next.command({ ...allow, allow: false })
        slow.resolve()
        await sleep(10)
        expect(await next.ask()).toBe(503)
        expect(saved(p.f)).toEqual([])
      } finally { slow.resolve(); await next.owner.stop() }
    } finally { slow.resolve(); await p.f.close() }
  })

  it('drops a saved consent when the account was turned off while DSH was closed', async () => {
    const p = await pool('a', 'b')
    try {
      await p.f.owner.stop()
      await p.turn('b', false)
      const next = await p.restart()
      try {
        await vi.waitFor(async () => expect(await next.read()).toMatchObject(consented(['a'], [])))
        await vi.waitFor(() => expect(saved(p.f)).toEqual(ids('a')))
        await p.turn('b', true)
        expect(await next.read()).toMatchObject(consented(['a'], ['b']))
        for (let n = 0; n < 4; n++) expect(await next.ask()).toBe(200)
        expect(p.went).not.toContain('b')
      } finally { await next.owner.stop() }
    } finally { await p.f.close() }
  })

  it('lets the withdrawal of one account win over a confirmation that is still reading keys', async () => {
    const p = await pool('a'), resolve = p.f.deps.resolveCredential
    try {
      await p.add('b', 'c')
      const go = Promise.withResolvers<void>(), reading = vi.fn()
      p.f.deps.resolveCredential = async ref => { reading(); await go.promise; return resolve(ref) }
      const pending = p.f.command({ ...allow, accounts: ['b', 'c'] })
      await vi.waitFor(() => expect(reading).toHaveBeenCalled())
      await p.turn('b', false)
      await p.turn('b', true)
      p.f.lines.accountsChanged('TEST_c')
      go.resolve()
      p.f.deps.resolveCredential = resolve
      const next = await pending
      expect(next.allowMeteredPools).toBe(true)
      expect(next.meteredPending.map((x: any) => x.id)).toContain('c')
      expect(saved(p.f)).not.toContain(digest('c'))
      // All off takes everything back, also what is still being read.
      const slow = Promise.withResolvers<void>()
      reading.mockClear()
      p.f.deps.resolveCredential = async ref => { reading(); await slow.promise; return resolve(ref) }
      const late = p.f.command({ ...allow, accounts: ['c'] })
      await vi.waitFor(() => expect(reading).toHaveBeenCalled())
      await p.f.command({ ...allow, allow: false })
      slow.resolve()
      p.f.deps.resolveCredential = resolve
      await late
      expect(await p.read()).toMatchObject({ allowMeteredPools: false })
      expect(disk(p.f).consent).toBeUndefined()
      const count = p.went.length
      expect((await p.ask()).status).toBe(503)
      expect(p.went).toHaveLength(count)
    } finally { await p.f.close() }
  })
})

/** MiniMax and Tencent ask on the account's own card in the panel. One word is enough: the gateway never asks again. */
describe.each([['minimax-m-plan-cn', 'sk-cp-'], ['tencent-tokenhub-personal', 'sk-tp-']])('an account confirmed on its own card: %s', (route, key) => {
  it('gets nothing before, everything after, and nothing again once it is taken back', async () => {
    const p = await pool('a'), plan = getCatalogProfile(route)!
    try {
      p.f.profiles.card = { api: plan.api, apiKeyEnv: 'TEST_card', baseURL: plan.exactBases[0], models: [{ id: plan.flash1214Ids[0]! }] }
      p.f.keys.TEST_card = key + 'fixture'
      p.f.meters.card = plan.meterMode === 'none' ? { checkedAt: Date.now(), eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' } : meter()
      await p.change(all => {
        all.endpoints.find(e => e.id === 'a')!.enabled = false
        all.groups.push({ id: 'card', label: 'Card', route, limit: 2 })
        all.endpoints.push({ id: 'card', group: 'card', label: 'Card', route, providerRef: 'test-card', enabled: true, limit: 2 })
      })
      expect((await p.ask()).status).toBe(503)
      // The gateway's own switch is about Go and Ollama. It neither names this account nor lets it in.
      expect(await p.read()).toMatchObject({ hasMeteredPool: false, models: [] })
      expect((await p.read()).meteredPending).toBeUndefined()
      await p.f.command(allow).catch(() => {})
      expect((await p.ask()).status).toBe(503)
      expect(p.touched('card')).toBe(0)

      await p.f.lines.setOverageConsent('card', true)
      await vi.waitFor(async () => expect((await p.ask()).status).toBe(200))
      expect(p.went).toEqual(['card'])
      expect(await p.read()).toMatchObject({ hasMeteredPool: false, models: [{ id: p.f.model }] })
      expect((await p.read()).meteredPending).toBeUndefined()

      // The key store may already return another value before DSH's change notification.
      p.f.keys.TEST_card = key + 'other'
      expect((await p.ask()).status).toBe(503)
      expect(p.went).toEqual(['card'])
      await p.f.lines.setOverageConsent('card', true)
      await vi.waitFor(async () => expect((await p.read()).models).toHaveLength(1))
      await p.f.lines.setOverageConsent('card', false)
      expect((await p.ask()).status).toBe(503)
      expect(p.went).toEqual(['card'])
    } finally { await p.f.close() }
  })
})
