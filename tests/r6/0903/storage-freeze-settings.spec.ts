import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { createKeepAwake } from '../../../subscription/keep-awake.ts'
import { Lines } from '../../../subscription/lines.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { createDefaultModel } from '../../../subscription/default-model.ts'
import { createCompactionStore } from '../../../subscription/host-commands.ts'
import { createHostProviders } from '../../../subscription/host-providers.ts'
import { createActivationRecorder, createWorkRoutesReader } from '../../../subscription/host-runtime-helpers.ts'
import { createOfficialLocks } from '../../../subscription/provider-state.ts'
import { createUpdates } from '../../../subscription/updates.ts'
import { createDifferences } from '../../../subscription/differences.ts'
import { readState, writeState } from '../../../subscription/files.ts'
import { parsePicks } from '../../../subscription/sessions.ts'
import { MAX_PICKS } from '../../../subscription/shared-settings.ts'

let root: string
const now = Date.UTC(2026, 11, 20, 12)
const path = (name: string) => join(root, name + '.json')
const text = (name: string) => readFileSync(path(name), 'utf8')
const doc = (name: string) => JSON.parse(text(name))
const save = (name: string, value: unknown) => writeFileSync(path(name), JSON.stringify(value))
const corrupt = (name: string, backup: unknown) => {
  writeFileSync(path(name) + '.bak', JSON.stringify(backup))
  writeFileSync(path(name), '{')
}
const future = '{"version":8,"added":{"previous":"preserve"}}'
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-settings-'))
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

const go = { provider: 'opencode-go', model: 'flash' }
const smart = { provider: 'smart', model: 'live', reasoningEffort: 'high' }
it.each(['primary', 'backup', 'future'])('default model reads %s and restores only an unchanged loan, including effort', async source => {
  const name = 'default-model', currentFile = source === 'future' ? name + '.v1' : name
  const old = { version: 1, profiles: { a: { before: go }, b: { before: smart } } }
  if (source === 'backup') corrupt(name, old)
  else save(currentFile, old)
  if (source === 'future') writeFileSync(path(name), future)
  let choice: { provider: string; model: string; reasoningEffort?: string } = smart
  const load = () => createDefaultModel({
    file: path(name), signal: new AbortController().signal, live: smart.provider, subscription: () => true,
    host: { on: vi.fn(), llm: { listProviders: () => [] }, get: id => id === 'profileContext' ? { dir: 'a' } :
      { currentSelection: () => choice, saveSelection: (value: typeof choice) => { choice = value } } },
  })
  expect(await load().leave()!()).toBe(true)
  expect(choice).toEqual(go)
  expect(doc(currentFile).profiles.a.lent).toEqual({ from: smart, to: go })
  await load().back()
  expect(choice).toEqual(smart)
  for (const reasoningEffort of ['low', 'high']) {
    choice = { ...go, reasoningEffort }
    load().note()
  }
  choice = smart
  expect(await load().leave()!()).toBe(true)
  expect(choice).toEqual({ ...go, reasoningEffort: 'high' })
  choice = { ...go, reasoningEffort: 'low' }
  await load().back()
  expect(choice.reasoningEffort).toBe('low')
  expect(doc(currentFile).profiles).toEqual({ a: { before: { ...go, reasoningEffort: 'high' } }, b: old.profiles.b })
  if (source === 'future') expect(text(name)).toBe(future)
})

function withLines(run: (lines: Lines) => void) {
  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'))
  const lines = new Lines({ file: path('lines'), sharePolicyFile: path('share-policy'), store, registry: DEFAULT_REGISTRY,
    target: ep => ({ route: ep.route, provider: ep.id, baseURL: 'https://fixture.invalid', model: 'flash' }),
    check: async () => { throw Error('offline') } })
  try { run(lines) } finally { lines.dispose(); store.close() }
}

it.each(['primary', 'backup', 'future'])('line limits, learned state, share policy, picks and keep-awake survive %s restart', source => {
  const learned = { limit: 1, score: 250, scoreAt: now - 2000, spent: { back: now + 60_000 }, rekeyed: now - 10000 }
  const seed = {
    lines: { version: 1, lines: { 'go-1': learned } },
    picks: { version: 1, picks: [[sessionTag('before'), { pick: 'go', picked: { by: 'user', at: now - 1 } }],
      [sessionTag('fallback'), { pick: 'auto', picked: { by: 'fallback', note: 'off' } }]] },
    'limit-modes': { version: 1, groups: { 'go-main': 'auto' }, endpoints: { 'go-1': 'auto' }, totalLimit: 2 },
    'share-policy': { version: 1, mode: 'order', order: ['go-main'], weights: {}, counts: { 'go-main': 3 }, countsSince: now - 10 },
    'keep-awake': { enabled: false },
  }
  const ours = (key: string) => source === 'future' ? key + '.v1' : key
  for (const [key, value] of Object.entries(seed)) {
    if (source === 'backup') corrupt(key, value)
    else save(ours(key), value)
    if (source === 'future') writeFileSync(path(key), future)
  }
  const awake = () => createKeepAwake({ statePath: path('keep-awake'), disabled: true })
  const first = awake()
  expect(first.status().enabled).toBe(false)
  first.setEnabled(true)
  first.dispose()
  withLines(lines => {
    expect(lines.totalLimit()).toBe(2)
    expect(lines.sharePolicy()).toMatchObject({ mode: 'order', order: ['go-main'], counts: { 'go-main': 3 }, countsSince: now - 10 })
    expect(lines.view('before')).toMatchObject({ pick: 'go', picked: { by: 'user', at: now - 1 } })
    expect(lines.view('fallback')).toMatchObject({ pick: 'auto', message: 'off' })
    expect(lines.gatewayRows().find(r => r.ep.id === 'go-1')).toMatchObject({ spent: true, limit: 1, rekeyed: learned.rekeyed })
    lines.pick('ephemeral-aux:test:1', 'go', 'user')
    lines.pick('after', 'ollama', 'user')
    lines.setTotalLimit(5)
    lines.setLimitMode('ollama-main', 'fixed', 2)
    lines.setSharePolicy({ mode: 'ratio', weights: { 'go-main': 60, 'ollama-main': 40 } })
    lines.trackBindings(() => [{ id: 'ollama-1', route: 'ollama', provider: 'test', ref: 'KEY', url: 'https://fixture.invalid' }])
    lines.accountsChanged('KEY')
  })
  expect(doc(ours('picks')).picks).toHaveLength(3)
  expect(text(ours('picks'))).not.toContain(sessionTag('ephemeral-aux:test:1'))
  expect(doc(ours('lines')).lines['go-1']).toMatchObject(learned)
  expect(doc(ours('lines')).lines['ollama-1'].rekeyed).toBeGreaterThan(0)
  expect(doc(ours('limit-modes'))).toMatchObject({ groups: { 'ollama-main': 'fixed' }, totalLimit: 5 })
  expect(doc(ours('keep-awake'))).toEqual({ version: 1, enabled: true })
  const next = awake()
  expect(next.status().enabled).toBe(true)
  next.dispose()
  withLines(lines => {
    expect(lines.totalLimit()).toBe(5)
    expect(lines.sharePolicy()).toMatchObject({ mode: 'ratio', weights: { 'go-main': 60, 'ollama-main': 40 } })
    expect(lines.view('after')).toMatchObject({ pick: 'ollama', picked: { by: 'user', at: now } })
    expect(lines.gatewayRows().find(r => r.ep.id === 'go-1')).toMatchObject({ spent: true, rekeyed: learned.rekeyed })
  })
  if (source === 'future') for (const key of Object.keys(seed)) expect(text(key)).toBe(future)
})

it(`picks restore only the latest ${MAX_PICKS} tagged choices`, () => {
  const picks = Array.from({ length: MAX_PICKS + 5 }, (_, i) => [sessionTag(String(i)), { pick: 'go', picked: { at: i } }])
  expect(parsePicks({ version: 1, picks })).toEqual(picks.slice(-MAX_PICKS))
})

it.each(['primary', 'side'])('an official OFF on the %s survives startup with a newer main file', location => {
  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'))
  try {
    const plan = store.read()
    plan.groups.push({ id: 'paid', route: 'deepseek-api', label: 'paid', limit: 1 })
    plan.endpoints.push({ id: 'paid', group: 'paid', route: 'deepseek-api', label: 'paid', limit: 1, enabled: true, paidApproved: true })
    store.save(plan)
  } finally { store.close() }
  const off = { officialOff: true, offBy: 'user' }
  save('lines', { version: 3, ...location === 'primary' && off })
  save('lines.v1', { version: 1, lines: {}, ...location === 'side' && off })
  const before = text('lines')
  withLines(lines => expect(lines.isOfficialEnabled()).toBe(false))
  expect(text('lines')).toBe(before)
  const again = new LocalEndpointStore(join(root, 'endpoints.sqlite'))
  try { expect(again.read().endpoints.find(e => e.id === 'paid')?.enabled).toBe(false) } finally { again.close() }
})

it.each(['primary', 'backup', 'future'])('updates %s discards stale installation state and remembers the mode', async source => {
  const name = 'updates', ours = source === 'future' ? 'updates.v1' : name
  const old = { version: 1, mode: 'notify', checked: now, installed: '0.9.3', available: '1.0.0', manual: true,
    pending: { from: '0.9.3', to: '1.0.0', at: now - 86400_000, pid: process.pid, here: 'other' } }
  if (source === 'backup') corrupt(name, old)
  else save(ours, old)
  if (source === 'future') writeFileSync(path(name), future)
  const installBundle = vi.fn(), fetch = vi.fn()
  const open = () => {
    const end = new AbortController()
    const updates = createUpdates({ root, version: '0.9.3', manager: () => ({
      listBundles: async () => [{ name: 'dsh-smart-flash', version: '0.9.3' }], installBundle,
    }), changed: () => {}, busy: () => false, signal: end.signal, fetch })
    return { ...updates, close: () => end.abort() }
  }
  const first = open()
  try {
    await first.tick()
    expect(first.view()).toMatchObject({ mode: 'notify', available: '1.0.0', manual: true, notice: 'restored' })
    expect(doc(ours)).not.toHaveProperty('pending')
    first.command({ kind: 'updateMode', mode: 'auto' })
  } finally { first.close() }
  const next = open()
  try {
    await next.tick()
    expect(next.view()).toMatchObject({ mode: 'auto', notice: 'failed' })
    next.command({ kind: 'updateMode', mode: 'off' })
    expect(doc(ours)).toMatchObject({ mode: 'off', checked: now, installed: '0.9.3', failed: '1.0.0' })
  } finally { next.close() }
  expect(installBundle).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  if (source === 'future') expect(text(name)).toBe(future)
})

it('work restrictions distinguish missing, a valid core subset, damaged and unknown routes without using backups', () => {
  const name = 'work-routes', read = createWorkRoutesReader(path(name))
  expect(read()).toBeUndefined()
  save(name, ['go'])
  expect(read()).toEqual(new Set(['go']))
  expect(createWorkRoutesReader(path(name))()).toEqual(new Set(['go']))
  corrupt(name, ['go'])
  expect(read()).toEqual(new Set())
  for (const value of [['ollama','non-core'], { version: 2, routes: ['go'] }]) {
    save(name, value)
    expect(read()).toEqual(new Set())
    expect(doc(name)).toEqual(value)
  }
})

function models() {
  return createHostProviders({ root, ctx: { emit() {}, on() {} }, registry: DEFAULT_REGISTRY, officialLocks: createOfficialLocks(),
    endSignal: new AbortController().signal } as never)
}
const presets = () => createCompactionStore(root, { emit() {} } as never, '0.4.0-rc.1')

it('model names and compaction keep their legacy unversioned shapes and recover a cut file', () => {
  corrupt('models', { first: 'First', version: 'Model called version' })
  corrupt('compaction-preset', { preset: 'compact' })
  const provider = models()
  expect(provider.otherModels().map(m => m.id)).toEqual(['first', 'version'])
  provider.setModelTicked('second', 'Second', true)
  expect(models().otherModels().map(m => m.name)).toEqual(['First', 'Model called version', 'Second'])
  expect(doc('models')).toEqual({ first: 'First', version: 'Model called version', second: 'Second' })
  expect(presets().get()).toBe('compact')
  presets().set('balanced')
  expect(presets().get()).toBe('balanced')
  expect(doc('compaction-preset')).toEqual({ preset: 'balanced' })
})

it.each(['version','schemaVersion'])('unversioned writers refuse future envelopes with numeric %s', marker => {
  const future = JSON.stringify({ [marker]: 2, preset: 'compact', nested: { flag: true } })
  for (const name of ['models','compaction-preset']) writeFileSync(path(name), future)
  expect.soft(models().otherModels()).toEqual([])
  expect.soft(() => models().setModelTicked('next', 'Next', true)).toThrow()
  expect.soft(() => presets().set('balanced')).toThrow()
  for (const name of ['models','compaction-preset']) expect.soft(text(name)).toBe(future)
})

it('a v1 side path occupied by a later version is never used as v1 or replaced', () => {
  writeFileSync(path('lines'), future)
  save('lines.v1', { version: 2, lines: { a: { limit: 5 } } })
  const side = text('lines.v1')
  expect.soft(readState(path('lines')).ours).toBeUndefined()
  expect.soft(writeState(path('lines'), { version: 1, lines: {} })).toBe(false)
  expect(text('lines.v1')).toBe(side)
})

it('activation is per process and differences reset with the plugin but leave newer schemas alone', () => {
  const record = createActivationRecorder(root, '0.9.3')
  for (const phase of ['ready', 'panel', 'request']) record(phase)
  expect(doc('activation')).toEqual({ version: '0.9.3', pid: process.pid, at: now, mode: 'subscription',
    phase: 'request', registered: true, panel: true, admitted: true })
  createActivationRecorder(root, '1.0.0')('ready')
  expect(doc('activation')).toMatchObject({ version: '1.0.0', registered: true, panel: false, admitted: false })
  const load = (pluginVersion: string) => createDifferences({ file: path('differences'), pluginVersion, dshVersion: '0.4.0' })
  load('0.9.3').note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
  expect(load('0.9.3').list()).toHaveLength(1)
  expect(load('1.0.0').list()).toHaveLength(0)
  const active = load('1.0.0')
  save('differences', { schemaVersion: 8, pluginVersion: '1.2.0', items: [{ future: true }] })
  const saved = text('differences')
  load('1.0.0').note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
  expect(text('differences')).toBe(saved)
  active.note('unknown_error', 'go', 'known HTTP status', 'HTTP_452')
  expect(text('differences')).toBe(saved)
})
