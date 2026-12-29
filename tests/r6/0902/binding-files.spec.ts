import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createChannelRegistry, DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { routeProfile } from '../../../subscription/host-providers.ts'
import { createOfficialLocks, customPinStore } from '../../../subscription/provider-state.ts'

let root: string
const path = (name: string) => join(root, name + '.json')
const text = (name: string) => readFileSync(path(name), 'utf8')
const save = (name: string, value: unknown) => writeFileSync(path(name), JSON.stringify(value))
const future = '{"version":8,"added":{"previous":"preserve"}}'
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sf-bindings-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it.each(['official-locks', 'subscription-bindings'])('%s keeps its own v1 data but never restores a superseded binding from backup', name => {
  const locks = name === 'official-locks', key = locks ? 'locks' : 'pins'
  const read = () => locks ? createOfficialLocks(path(name)).get('account') : customPinStore(path(name)).pins.get('account')
  const write = (v: string) => {
    if (locks) createOfficialLocks(path(name)).lock('account', v)
    else expect(customPinStore(path(name)).save(new Map([['account', v]]))).toBe(true)
  }
  save(name, { version: 1, [key]: { account: 'before' } })
  expect(read()).toBe('before')
  write('new')
  expect(read()).toBe('new')
  writeFileSync(path(name), '{')
  expect.soft(read()).toBeUndefined()
  writeFileSync(path(name), future)
  expect(read()).toBeUndefined()
  write('side')
  expect(read()).toBe('side')
  expect(text(name)).toBe(future)
  write('changed')
  writeFileSync(path(name + '.v1'), '{')
  expect(read()).toBeUndefined()
})

it.each(['torn', 'missing', 'first-save-lost', 'upgraded', 'invalid', 'side', 'future'])('a pin file never enrolls a changed subscription URL after damage or rollback (%s)', damage => {
  const name = 'subscription-bindings'
  if (damage === 'side') writeFileSync(path(name), future)
  const file = path(damage === 'side' ? name + '.v1' : name)
  const binding = { id: 'a', label: 'work', group: 'g', route: 'work-sub', providerRef: 'work', limit: 1, enabled: true }
  const rows = { work: { api: 'openai-completions', apiKeyEnv: 'TEST_ONLY_KEY', baseURL: 'https://api.synthetic.new/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214' }] } }
  const boot = () => {
    const reg = createChannelRegistry(() => rows, () => [binding])
    reg.attachPins!(customPinStore(path(name)))
    return reg
  }
  // A deliberate save can populate the downgrade side, but discovery alone cannot approve a future file.
  if (damage === 'upgraded') {
    // Older versions only made a backup on the second save.
    const digest = customPinStore(file).fingerprint(rows.work.baseURL)
    save(name, { version: 1, pins: { ['work-sub\0work']: digest } })
    expect(existsSync(file + '.bak')).toBe(false)
  } else if (damage === 'side') {
    const pins = customPinStore(path(name))
    expect(pins.save(new Map([['work-sub\0work', pins.fingerprint(rows.work.baseURL)]]))).toBe(true)
  }
  expect(boot().boundCustom?.().has('work')).toBe(true)
  if (damage !== 'first-save-lost' && damage !== 'upgraded') {
    const store = customPinStore(path(name))
    expect(store.save(store.pins)).toBe(true)
  }
  if (damage === 'missing' || damage === 'first-save-lost' || damage === 'upgraded') rmSync(file)
  else writeFileSync(file, damage === 'future' ? future : damage === 'invalid' ? '{"version":1,"pins":null}' : '{')
  rows.work.baseURL = 'https://api.commandcode.ai/v1'
  const reg = boot()
  expect.soft(reg.driftedCustom?.().has('work')).toBe(true)
  expect.soft(reg.boundCustom?.().has('work')).toBe(false)
  expect.soft(reg.matchProvider('work', rows.work)).toBeUndefined()
  expect(() => routeProfile(() => rows, binding, reg)).toThrow('UNAPPROVED_PROVIDER_TARGET')
  expect(boot().boundCustom?.().has('work')).toBe(false)
  reg.resetUnboundPins?.([binding])
  expect(reg.boundCustom?.().has('work')).toBe(false)
  reg.resetUnboundPins?.([]) // Owner removed the last custom binding. A later explicit re-add may bind again.
  expect(boot().boundCustom?.().has('work')).toBe(true)
  if (damage === 'side' || damage === 'future') expect(text(name)).toBe(future)
})

it('protects only valid old custom pins once, without rewriting the primary or an existing backup', () => {
  const file = path('subscription-bindings')
  for (const raw of [undefined, '{', 'null', '{"version":1,"pins":{"bad":false}}', '{"version":1,"pins":{}}', future]) {
    if (raw !== undefined) writeFileSync(file, raw)
    customPinStore(file)
    expect(existsSync(file + '.bak')).toBe(false)
    expect(existsSync(path('subscription-bindings.v1') + '.bak')).toBe(false)
  }
  const raw = '{ "version": 1, "pins": {"work":"original"} }\n'
  writeFileSync(file, raw)
  expect(customPinStore(file).pins.get('work')).toBe('original')
  expect(readFileSync(file + '.bak', 'utf8')).toBe('{}')
  writeFileSync(file + '.bak', future)
  expect(customPinStore(file).pins.get('work')).toBe('original')
  expect(readFileSync(file + '.bak', 'utf8')).toBe(future)
  expect(readFileSync(file, 'utf8')).toBe(raw)
})

it.each(['direct', 'attached'])('an upgraded single-save payment source stays pinned even if its primary later disappears (%s)', mode => {
  const file = path('official-locks')
  const ep = { id: 'paid', label: 'paid', route: 'deepseek-api', group: 'g', providerRef: 'deepseek', limit: 1,
    enabled: true, paidApproved: true }
  const boot = () => {
    if (mode === 'direct') return createOfficialLocks(file)
    const locks = createOfficialLocks()
    locks.attach!(file)
    return locks
  }
  const raw = '{ "version": 1, "locks": { "paid": "deepseek-account" } }\n'
  writeFileSync(file, raw)
  expect(boot().get(ep.id)).toBe('deepseek-account')
  expect(text('official-locks')).toBe(raw)
  rmSync(file)
  const restart = boot()
  restart.seedFromPlan([ep], DEFAULT_REGISTRY, { deepseek: { apiKeyEnv: 'TEST_ONLY' } })
  expect(restart.get(ep.id)).toBeUndefined()
  expect(existsSync(file)).toBe(false)
  restart.lock(ep.id, 'confirmed')
  expect(boot().get(ep.id)).toBe('confirmed')
})

it('opening a payment source never alters an existing backup or marks an unused or future store', () => {
  const file = path('official-locks')
  for (const raw of [undefined, '{', '{"version":1,"locks":{}}', future]) {
    if (raw !== undefined) writeFileSync(file, raw)
    createOfficialLocks(file)
    expect(existsSync(file + '.bak')).toBe(false)
    expect(existsSync(path('official-locks.v1') + '.bak')).toBe(false)
  }
  save('official-locks', { version: 1, locks: { paid: 'original' } })
  writeFileSync(file + '.bak', future)
  expect(createOfficialLocks(file).get('paid')).toBe('original')
  expect(readFileSync(file + '.bak', 'utf8')).toBe(future)
})

it.each(['missing', 'torn', 'invalid'])('official migration cannot replace a %s payment-source lock', damage => {
  const file = path('official-locks')
  const ep = { id: 'paid', label: 'paid', route: 'deepseek-api', group: 'g', providerRef: 'alternate', limit: 1,
    enabled: true, paidApproved: true }
  createOfficialLocks(file).lock(ep.id, 'original')
  if (damage === 'missing') rmSync(file)
  else writeFileSync(file, damage === 'torn' ? '{' : '{"version":1,"locks":null}')
  const restart = createOfficialLocks(file)
  restart.seedFromPlan([ep], DEFAULT_REGISTRY, { alternate: { apiKeyEnv: 'OTHER' } })
  expect(restart.get(ep.id)).toBeUndefined()
  restart.lock(ep.id, 'confirmed')
  expect(createOfficialLocks(file).get(ep.id)).toBe('confirmed')
})

it('a newer file in the v1 slot cannot authorize a payment or be replaced by a retry', () => {
  const source = path('official-locks')
  writeFileSync(source, future)
  const side = '{"version":2,"locks":{"paid":"other"}}'
  writeFileSync(path('official-locks.v1'), side)
  const locks = createOfficialLocks(source)
  expect(locks.get('paid')).toBeUndefined()
  expect(() => locks.lock('paid', 'confirmed')).toThrow(/付款来源/)
  expect(text('official-locks.v1')).toBe(side)
  expect(text('official-locks')).toBe(future)
})

it.each(['missing', 'torn'])('a newer backup selects the side file without granting its lock when primary is %s', mode => {
  const file = path('official-locks')
  const backup = JSON.stringify({ version: 2, locks: { a: 'stale' } })
  writeFileSync(file + '.bak', backup)
  if (mode === 'torn') writeFileSync(file, '{')
  const locks = createOfficialLocks(file)
  expect(locks.get('a')).toBeUndefined()
  locks.lock('a', 'confirmed')
  expect(createOfficialLocks(file).get('a')).toBe('confirmed')
  expect(readFileSync(file + '.bak', 'utf8')).toBe(backup)
  writeFileSync(path('official-locks.v1'), '{')
  expect(createOfficialLocks(file).get('a')).toBeUndefined()
})
