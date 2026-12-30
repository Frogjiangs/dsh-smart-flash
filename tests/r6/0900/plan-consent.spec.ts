/** MiniMax and Tencent sell plans that can also bill. The user's word that one account does not is kept for that account,
 * its provider and its key: over a restart, whatever happens to other accounts, and until it is taken back. */
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createHostProviders, createOfficialLocks } from '../../../subscription/host-providers.ts'
import { Lines, WAIT } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const HOUR = 3_600_000
const MINIMAX = 'minimax-m-plan-cn', TENCENT = 'tencent-tokenhub-personal'
const tick = () => new Promise(r => setTimeout(r, 5))
let root = ''
const open: Lines[] = []
beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'sf-consent-')) })
afterEach(() => {
  vi.useRealTimers()
  for (const l of open.splice(0)) l.dispose()
  fs.rmSync(root, { recursive: true, force: true })
})

/** One DSH: the accounts, their keys, what the usage page answers. `start()` again is a restart. */
function host(route: string, ids = ['a', 'b']) {
  const p = getCatalogProfile(route)!, reads: string[] = []
  const group = (id: string) => ({ id: 'g-' + id, route, label: id, limit: 2 })
  const row = (id: string) => ({ id, group: 'g-' + id, route, label: id, limit: 2, enabled: true, providerRef: 'p-' + id })
  const dsh = {
    reads, keys: Object.fromEntries(ids.map(id => ['p-' + id, 'key-' + id])) as Record<string, string | undefined>,
    percent: 10, resetIn: 4 * HOUR, unreadable: false, keysLocked: false,
    plan: { revision: 1, groups: ids.map(group), endpoints: ids.map(row) } as EndpointPlan,
    file: join(root, 'plan-consent.json'),
    add(lines: Lines, id: string) {
      dsh.keys['p-' + id] = 'key-' + id
      const at = lines.endpointPlan()
      lines.save({ ...at, groups: [...at.groups, group(id)], endpoints: [...at.endpoints, row(id)] } as EndpointPlan)
    },
    edit(lines: Lines, id: string, patch: object) {
      const at = lines.endpointPlan()
      lines.save({ ...at, endpoints: at.endpoints.map(e => e.id === id ? { ...e, ...patch } : e) })
    },
    rekey(lines: Lines, id: string, key: string) {
      dsh.keys['p-' + id] = key
      lines.accountsChanged('REF_p-' + id)
      lines.invalidateProviders()
    },
    start() {
      const target = (ep: { providerRef?: string }) => ({ route, baseURL: p.exactBases[0]!, model: p.supportedModelIds[0]!, provider: ep.providerRef! })
      const lines = new Lines({
        registry: createChannelRegistry(),
        store: {
          get unreadable() { return dsh.unreadable },
          read: () => structuredClone(dsh.unreadable ? { revision: 0, groups: [], endpoints: [] } : dsh.plan),
          save: (next: EndpointPlan) => structuredClone(dsh.plan = { ...structuredClone(next), revision: dsh.plan.revision + 1 }),
        },
        target,
        keyStamp: async (ep: { providerRef?: string }) => {
          await tick()
          const key = dsh.keysLocked ? undefined : dsh.keys[ep.providerRef!]
          return key && [ep.providerRef, key].join(' ')
        },
        check: async (ep: { id: string; group: string; providerRef?: string }) => {
          reads.push(ep.id)
          const now = Date.now()
          return { ...target(ep), account: ep.group, checkedAt: now, eligible: dsh.percent < 100, ...p.meterMode === 'http'
            ? { windows: [{ key: 'weekly', percent: dsh.percent, status: dsh.percent < 100 ? 'ok' : 'exhausted', resetsAt: new Date(now + dsh.resetIn).toISOString() }] }
            : { quotaUnknown: true } }
        },
        file: join(root, 'lines.json'),
      } as never)
      lines.trackBindings(endpoints => endpoints.map(e => ({ id: e.id, provider: e.providerRef!, route, ref: 'REF_' + e.providerRef })))
      open.push(lines)
      return lines
    },
  }
  return dsh
}
let sessions = 0
const seat = (lines: Lines, exclude: string[] = []) =>
  lines.acquire('s' + ++sessions, new AbortController().signal, undefined, undefined, { until: Date.now() + 20_000, excludeEndpoints: exclude })
/** Which accounts a request can get right now. */
async function serving(lines: Lines, ids = ['a', 'b']): Promise<string[]> {
  const out: string[] = []
  for (const id of ids) {
    const got = await seat(lines, ids.filter(x => x !== id)).catch(e => { expect(e.code).toBe('SMART_FLASH_LIVE_NO_ROUTE'); return undefined })
    if (!got) continue
    if (got.endpointId === id && got.admit()) out.push(id)
    got.finish({ state: 'ok' })
  }
  return out
}
const confirmed = (lines: Lines) => lines.view('').channels.find(c => c.overageConsent)!.overageConsent!.confirmed
const onDisk = (file: string) => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).consent).length

describe.each([MINIMAX, TENCENT])('The user\'s word about one account of %s', route => {
  it('nothing is sent before it, and it counts for that account only', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
    await lines.setOverageConsent('a', true)
    expect(await serving(lines)).toEqual(['a'])
    expect(confirmed(lines)).toEqual(['a'])
    // The one not confirmed is not shown as ready.
    const status = Object.fromEntries(lines.view('').endpoints.map(e => [e.id, e.status]))
    expect(status.a?.kind).toBe('ok')
    expect(status.b).toEqual({ kind: 'off', confirm: true })
  })

  it('another window cannot send or write back a confirmation withdrawn here', async () => {
    const dsh = host(route), first = dsh.start()
    await first.setOverageConsent('a', true)
    const second = dsh.start(), held = await seat(second)
    await first.setOverageConsent('a', false)
    const sent = held.admit()
    held.finish({ state: 'unsent' })
    await second.setOverageConsent('b', true)
    expect({ sent, afterRestart: await serving(dsh.start()) }).toEqual({ sent: false, afterRestart: ['b'] })
  })

  it('a window opened before the other one confirmed preserves its independent choice', async () => {
    const dsh = host(route), first = dsh.start(), second = dsh.start()
    await first.setOverageConsent('a', true)
    await second.setOverageConsent('b', true)
    expect(await serving(dsh.start())).toEqual(['a', 'b'])
  })

  it('a confirmation still reading its key does not undo a later withdrawal in another window', async () => {
    const dsh = host(route), first = dsh.start(), second = dsh.start()
    await first.setOverageConsent('a', true)
    const slow = second.setOverageConsent('a', true)
    await first.setOverageConsent('a', false)
    await slow.catch(() => {})
    expect(await serving(dsh.start())).toEqual([])
  })

  it('deletion from a window open before confirmation also removes the new word', async () => {
    const dsh = host(route), first = dsh.start(), second = dsh.start()
    await first.setOverageConsent('a', true)
    const at = second.endpointPlan()
    second.save({ ...at, groups: at.groups.slice(1), endpoints: at.endpoints.slice(1) })
    dsh.add(second, 'a')
    expect(await serving(dsh.start())).toEqual([])
  })

  it('deleting then re-adding the same id cancels a confirmation still reading the key', async () => {
    const dsh = host(route), lines = dsh.start()
    const yes = lines.setOverageConsent('a', true)
    const at = lines.endpointPlan()
    lines.save({ ...at, groups: at.groups.slice(1), endpoints: at.endpoints.slice(1) })
    dsh.add(lines, 'a')
    await yes
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
  })

  it('outlives a restart, first request included', async () => {
    const dsh = host(route), before = dsh.start()
    await before.setOverageConsent('a', true)
    before.dispose()
    const after = dsh.start(), first = await seat(after)
    expect([first.endpointId, first.admit()]).toEqual(['a', true])
    first.finish({ state: 'ok' })
    expect(await serving(after)).toEqual(['a'])
    // No key and no account id in the file, and no second copy that could bring back what was taken back.
    expect(fs.readFileSync(dsh.file, 'utf8')).not.toMatch(/key-|p-a|"a"/)
    expect(fs.existsSync(dsh.file + '.bak')).toBe(false)
  })

  it('a new key takes it back for that account alone, also when it came while DSH was closed', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.setOverageConsent('b', true)
    expect(await serving(lines)).toEqual(['a', 'b'])
    dsh.rekey(lines, 'a', 'key-a2')
    expect(await serving(lines)).toEqual(['b'])
    expect(confirmed(lines)).toEqual(['b'])
    expect(onDisk(dsh.file)).toBe(1)
    lines.dispose()
    dsh.keys['p-b'] = 'key-b2'
    expect(await serving(dsh.start())).toEqual([])
    expect(onDisk(dsh.file)).toBe(0)
  })

  it('a new provider cannot inherit the old confirmation by switching back before the key read ends', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    dsh.edit(lines, 'a', { providerRef: 'p-c' })
    dsh.edit(lines, 'a', { providerRef: 'p-a' })
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
  })

  it('the same key saved again keeps it', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    dsh.rekey(lines, 'a', 'key-a')
    lines.invalidateQuotaProofs()
    expect(await serving(lines)).toEqual(['a'])
  })

  it('a key changed without a word is seen with the next reading', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    dsh.keys['p-a'] = 'key-a2'
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
  })

  it('another provider takes it back for that account alone', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.setOverageConsent('b', true)
    dsh.keys['p-c'] = 'key-c'
    dsh.edit(lines, 'a', { providerRef: 'p-c' })
    expect(await serving(lines)).toEqual(['b'])
    expect(confirmed(lines)).toEqual(['b'])
  })

  it('a new account asks for its own, and the old one goes on', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    dsh.add(lines, 'c')
    await lines.refresh()
    expect(await serving(lines, ['a', 'c'])).toEqual(['a'])
  })

  it('a message that waits for a confirmed account goes on waiting while another account is changed', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.refresh()
    const at = lines.endpointPlan()
    lines.save({ ...at, groups: at.groups.map(g => ({ ...g, limit: 1 })), endpoints: at.endpoints.map(e => ({ ...e, limit: 1 })) })
    const held = await seat(lines)
    expect(held.endpointId).toBe('a')
    const next = lines.acquire('waits', new AbortController().signal, undefined, undefined, { until: Date.now() + 60_000 })
    await tick()
    expect(lines.queued()).toBe(1)
    dsh.rekey(lines, 'b', 'key-b2')
    lines.invalidateQuotaProofs()
    dsh.edit(lines, 'b', { label: 'renamed' })
    held.finish({ state: 'ok' })
    const got = await next
    expect([got.endpointId, got.admit()]).toEqual(['a', true])
    got.finish({ state: 'ok' })
  })

  it('switched off and back on, or removed and added, both revoke confirmation and ask again', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    dsh.edit(lines, 'a', { enabled: false })
    expect(await serving(lines)).toEqual([])
    expect(onDisk(dsh.file)).toBe(0)
    dsh.edit(lines, 'a', { enabled: true })
    expect(await serving(lines)).toEqual([])
    await lines.setOverageConsent('a', true)
    expect(await serving(lines)).toEqual(['a'])
    const at = lines.endpointPlan()
    lines.save({ ...at, groups: at.groups.filter(g => g.id !== 'g-a'), endpoints: at.endpoints.filter(e => e.id !== 'a') })
    expect(onDisk(dsh.file)).toBe(0)
    dsh.add(lines, 'a')
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
  })

  it('taken back, it is gone at once, from a seat already given and from the disk', async () => {
    const dsh = host(route), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    const held = await seat(lines)
    void lines.setOverageConsent('a', false)
    expect(held.admit()).toBe(false)
    expect(lines.gatewayRows().some(r => r.usable)).toBe(false)
    expect(onDisk(dsh.file)).toBe(0)
    held.finish({ state: 'cancelled' })
    expect(await serving(lines)).toEqual([])
    lines.dispose()
    expect(await serving(dsh.start())).toEqual([])
  })

  it('taken back while the key is still being looked at, it stays taken back', async () => {
    const dsh = host(route), lines = dsh.start(), asked = lines.setOverageConsent('a', true)
    await lines.setOverageConsent('a', false)
    await asked
    expect(await serving(lines)).toEqual([])
    expect(confirmed(lines)).toEqual([])
  })

  it('the key changed while reading it for a new confirmation', async () => {
    const dsh = host(route), lines = dsh.start()
    const yes = lines.setOverageConsent('a', true)
    dsh.rekey(lines, 'a', 'another')
    await yes.catch(() => {})
    expect(await serving(lines)).toEqual([])
  })

  it('a key that cannot be read confirms nothing and takes nothing back', async () => {
    const dsh = host(route), before = dsh.start()
    await before.setOverageConsent('a', true)
    dsh.keysLocked = true
    await expect(before.setOverageConsent('b', true)).rejects.toThrow('没读到')
    before.dispose()
    const after = dsh.start()
    expect(await serving(after)).toEqual([])
    dsh.keysLocked = false
    after.invalidateProviders()
    expect(await serving(after)).toEqual(['a'])
  })

  it('settings that cannot be read take nothing back', async () => {
    const dsh = host(route), before = dsh.start()
    await before.setOverageConsent('a', true)
    before.dispose()
    dsh.unreadable = true
    const after = dsh.start()
    expect(await serving(after)).toEqual([])
    dsh.unreadable = false
    after.reload()
    expect(await serving(after)).toEqual(['a'])
  })

  it('a future file grants nothing, even to an open window or a confirmation waiting for the key', async () => {
    const dsh = host(route), first = dsh.start()
    await first.setOverageConsent('a', true)
    const v1 = JSON.parse(fs.readFileSync(dsh.file, 'utf8'))
    const future = JSON.stringify({ ...v1, version: 2, newRule: true })
    const gateway = dsh.start(), desktop = dsh.start()
    expect([gateway.matchesPlanKey('a', 'p-a key-a'), await desktop.verifyPlanKey('a')]).toEqual([true, true])
    const pending = first.setOverageConsent('b', true)
    fs.writeFileSync(dsh.file, future)
    await expect(pending).rejects.toThrow('磁盘写不进去')
    expect(gateway.matchesPlanKey('a', 'p-a key-a')).toBe(false)
    expect(await desktop.verifyPlanKey('a')).toBe(false)
    const second = dsh.start()
    expect(await serving(second)).toEqual([])
    await expect(second.setOverageConsent('a', true)).rejects.toThrow('磁盘写不进去')
    await first.setOverageConsent('a', false)
    expect(first.overageConsentSaved()).toBe(false)
    expect(await serving(first)).toEqual([])
    first.dispose()
    expect(fs.readFileSync(dsh.file, 'utf8')).toBe(future)
  })

  it('a damaged file confirms nothing, and the next word writes a good one', async () => {
    const dsh = host(route)
    for (const bad of ['', '{', '[]', '{"version":1,"consent":{"a":"b"}}', '{"version":1,"consent":[]}']) {
      fs.writeFileSync(dsh.file, bad)
      const lines = dsh.start()
      expect(await serving(lines), bad).toEqual([])
      await lines.setOverageConsent('a', true)
      expect(await serving(lines), bad).toEqual(['a'])
      expect(onDisk(dsh.file)).toBe(1)
      lines.dispose()
      fs.rmSync(dsh.file)
    }
  })

  it('a file that is also another file is not ours', async () => {
    const dsh = host(route), before = dsh.start()
    await before.setOverageConsent('a', true)
    before.dispose()
    fs.linkSync(dsh.file, join(root, 'other.json'))
    expect(await serving(dsh.start())).toEqual([])
  })
})

describe('A disk that refuses', () => {
  const refuse = (...calls: ('renameSync' | 'writeFileSync' | 'unlinkSync' | 'readFileSync')[]) => {
    const real = Object.fromEntries(calls.map(c => [c, fs[c]])), hit = (a: unknown) => String(a).includes('plan-consent')
    const spies = calls.map(c => vi.spyOn(fs, c).mockImplementation(((...a: unknown[]) => {
      if (hit(a[0]) || hit(a[1])) throw Object.assign(Error('EACCES'), { code: 'EACCES' })
      return (real[c] as (...x: unknown[]) => unknown)(...a)
    }) as never))
    syncBuiltinESMExports()
    return () => { for (const s of spies) s.mockRestore(); syncBuiltinESMExports() }
  }
  it('takes no confirmation that it could not keep', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    fs.mkdirSync(dsh.file)
    await expect(lines.setOverageConsent('a', true)).rejects.toThrow('磁盘写不进去')
    expect(await serving(lines)).toEqual([])
    expect(confirmed(lines)).toEqual([])
  })
  it('still obeys at once when a word is taken back, says so, and tries until the disk has it', async () => {
    const dsh = host(MINIMAX), lines = dsh.start(), slow = WAIT.diskRetryMs
    await lines.setOverageConsent('a', true)
    WAIT.diskRetryMs = 20
    const again = refuse('renameSync', 'writeFileSync', 'unlinkSync')
    try {
      await lines.setOverageConsent('a', false)
      expect(await serving(lines)).toEqual([])
      expect(lines.overageConsentSaved()).toBe(false)
      expect(onDisk(dsh.file)).toBe(1)
      again()
      await vi.waitFor(() => { expect(onDisk(dsh.file)).toBe(0) })
      expect(lines.overageConsentSaved()).toBe(true)
    } finally { again(); WAIT.diskRetryMs = slow }
  })
  it('that cannot read the file now does not bring the word back later', async () => {
    const dsh = host(MINIMAX), before = dsh.start()
    await before.setOverageConsent('a', true)
    before.dispose()
    const again = refuse('readFileSync'), lines = dsh.start()
    try {
      expect(await serving(lines)).toEqual([])
      await lines.setOverageConsent('a', false)
    } finally { again() }
    lines.dispose()
    expect(await serving(dsh.start())).toEqual([])
  })
  it('a temporarily unreadable file blocks a seat even after the key was checked', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    const held = await seat(lines), again = refuse('readFileSync')
    try { expect(held.admit()).toBe(false) } finally { again(); held.finish({ state: 'unsent' }) }
    expect(await serving(lines)).toEqual(['a'])
  })
  it('that will not replace the file loses the file rather than the user\'s no', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    const again = refuse('renameSync')
    try { await lines.setOverageConsent('a', false) } finally { again() }
    expect(fs.existsSync(dsh.file) ? onDisk(dsh.file) : 0).toBe(0)
    lines.dispose()
    expect(await serving(dsh.start())).toEqual([])
  })
})

describe('What the host says about a key', () => {
  it('one text for account, address and key, and none for a key that is not the plan\'s', async () => {
    const p = getCatalogProfile(MINIMAX)!, keys: Record<string, unknown> = { K1: 'sk-cp-one', K2: 'sk-api-paygo', K3: undefined }
    const rows = Object.fromEntries(['K1', 'K2', 'K3'].map(k => ['p' + k, { api: p.api, baseURL: p.exactBases[0], apiKeyEnv: k, models: [{ id: p.flash1214Ids[0] }] }]))
    const plan = { revision: 1, groups: [], endpoints: ['K1', 'K2', 'K3'].map(k => ({ id: k, group: k, route: MINIMAX, label: k, limit: 1, enabled: true, providerRef: 'p' + k })) }
    const hp = createHostProviders({
      ctx: { on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() }, llm: {}, credentials: { resolve: async (ref: string) => ({ value: keys[ref] }) } } as never,
      root, store: { read: () => plan } as never, registry: createChannelRegistry(() => rows as never, () => plan.endpoints as never),
      providers: () => rows as never, stored: () => undefined,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) } as never,
      officialLocks: createOfficialLocks(), endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
    })
    const stamp = (id: string) => hp.keyStamp(plan.endpoints.find(e => e.id === id) as never)
    const one = await stamp('K1')
    expect(one).toContain(p.exactBases[0])
    expect(await stamp('K1')).toBe(one)
    keys.K1 = 'sk-cp-two'
    expect(await stamp('K1')).not.toBe(one)
    await expect(stamp('K2')).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL_KIND' })
    expect([await hp.keyStamp(plan.endpoints[1] as never, true), await stamp('K3')]).toEqual([undefined, undefined])
    hp.dispose()
  })
})

describe('MiniMax: a confirmed account still needs a good reading', () => {
  it('a new key does not borrow the previous key’s remaining quota', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.refresh()
    expect(await serving(lines)).toEqual(['a'])
    await lines.setOverageConsent('a', false)
    dsh.percent = 100
    dsh.rekey(lines, 'a', 'new-key')
    await lines.setOverageConsent('a', true)
    expect(lines.gatewayRows().some(r => r.usable)).toBe(false)
    await expect(lines.acquire('now', new AbortController().signal, undefined, undefined, { noQuotaWait: true, until: Date.now() }))
      .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  })

  it('the first confirmation cannot rely on an older reading from another key', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.refresh()
    dsh.percent = 100
    dsh.keys['p-a'] = 'other'
    await lines.setOverageConsent('a', true)
    expect(lines.gatewayRows().some(r => r.usable)).toBe(false)
  })

  it('a silent key change caught at dispatch cannot recycle the quota on re-confirmation', async () => {
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.refresh()
    dsh.percent = 100
    dsh.keys['p-a'] = 'other'
    expect(await lines.verifyPlanKey('a')).toBe(false)
    await lines.setOverageConsent('a', true)
    expect(lines.gatewayRows().some(r => r.usable)).toBe(false)
  })

  it('not one from long ago, and not one whose window is over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const dsh = host(MINIMAX), lines = dsh.start()
    await lines.setOverageConsent('a', true)
    await lines.refresh()
    expect(lines.gatewayRows().find(r => r.ep.id === 'a')!.usable).toBe(true)
    vi.setSystemTime(Date.now() + 2 * WAIT.readEveryMs + 1)
    expect(lines.gatewayRows().find(r => r.ep.id === 'a')!.usable).toBe(false)
    await lines.refresh()
    expect(lines.gatewayRows().find(r => r.ep.id === 'a')!.usable).toBe(true)
    dsh.resetIn = -1
    await lines.refresh()
    expect(await serving(lines)).toEqual([])
  })
})
