import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { PlanConsent } from '../../../subscription/plan-consent.ts'

let root: string, file: string, days: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-endpoints-'))
  file = join(root, 'endpoints.sqlite')
  days = join(root, 'endpoints.monthly-resets.json')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
function sql<T>(fn: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file)
  try { return fn(db) } finally { db.close() }
}
function legacy() {
  const v0 = { ...defaultEndpoints(), revision: 4 }
  sql(db => {
    db.exec('CREATE TABLE endpoint_config(singleton INTEGER PRIMARY KEY,rev INTEGER NOT NULL,body TEXT NOT NULL) STRICT')
    db.prepare('INSERT INTO endpoint_config VALUES(1,4,?)').run(JSON.stringify(v0))
  })
  return v0
}
const body = (table: string) => sql(db => JSON.parse(String(db.prepare('SELECT body FROM ' + table).get()?.body)))

it('migrates a legacy-only plan, writes strict v2 and rollback projection atomically, keeps consent epoch across restarts', async () => {
  const v0 = legacy()
  const id = 'go-1', consentPath = join(root, 'plan-consent.json')
  const store = new LocalEndpointStore(file)
  try {
    expect(store.read()).toEqual(v0)
    expect(store.consentEpoch(id)).toBe(0)
    const word = new PlanConsent(consentPath, async () => 'key', key => store.consentEpoch(key))
    expect(await word.give(id, () => store.withConsentLock(() => word.write()))).toBe('given')
    const plan = store.read()
    const go = plan.groups.find(g => g.route === 'go')!
    Object.assign(go, { monthlyResetDay: 31, limitMode: 'fixed', limitSource: 'user' })
    const api = { id: 'extra', group: 'extra', route: 'deepseek-api', label: 'API', limit: 1 }
    plan.groups.push({ id: api.id, route: api.route, label: api.label, limit: api.limit })
    plan.endpoints.push({ ...api, enabled: true, paidApproved: true })
    const next = store.save(plan)
    expect(next.revision).toBe(5)
    expect(body('endpoint_config')).toEqual({ ...v0, revision: 5 })
    const full = body('endpoint_config_v2')
    expect(Object.keys(full).sort()).toEqual(['endpoints','groups','revision'])
    expect(full.revision).toBe(5)
    expect(full.endpoints.at(-1)).toMatchObject({ paidApproved: true })
    expect(full.groups.find((g: typeof go) => g.id === go.id)).toMatchObject({ limitSource: 'user' })
    expect(JSON.stringify(full)).not.toMatch(/monthlyResetDay|limitMode|generation/)
    expect(JSON.parse(readFileSync(days, 'utf8'))).toEqual({ version: 1, groups: { 'go-main': 31 } })
    expect(store.consentEpoch(id)).toBe(0)
    next.endpoints.find(e => e.id === id)!.enabled = false
    const off = store.save(next)
    expect(word.current(id)).toBe(false)
    expect(store.consentEpoch(id)).toBe(1)
    off.endpoints.find(e => e.id === id)!.enabled = true
    store.save(off)
  } finally { store.close() }
  const upgraded = new LocalEndpointStore(file)
  try {
    expect(upgraded.read().endpoints.at(-1)?.paidApproved).toBe(true)
    expect(upgraded.read().groups.find(g => g.route === 'go')?.monthlyResetDay).toBe(31)
    expect(upgraded.consentEpoch(id)).toBe(2)
    const again = new PlanConsent(consentPath, async () => 'key', key => upgraded.consentEpoch(key))
    await again.check(id)
    expect(again.current(id)).toBe(false)
    const plan = upgraded.read()
    sql(db => db.exec("CREATE TRIGGER fail_v2 BEFORE UPDATE ON endpoint_config_v2 BEGIN SELECT RAISE(ABORT,'stop'); END"))
    plan.endpoints.find(e => e.id === id)!.enabled = false
    expect(() => upgraded.save(plan)).toThrow()
    expect(upgraded.consentEpoch(id)).toBe(2)
    expect(body('endpoint_config').revision).toBe(7)
    expect(upgraded.read().revision).toBe(7)
  } finally { upgraded.close() }
})

it.each(['stale', 'torn', 'additional key'])('extension falls back only on desktop and is archived verbatim (%s)', mode => {
  const plan = legacy()
  const v2 = mode === 'torn' ? '{' : JSON.stringify(mode === 'stale' ? { ...plan, revision: 3 } : { ...plan, extra: 1 })
  sql(db => {
    db.exec('CREATE TABLE endpoint_config_v2(singleton INTEGER PRIMARY KEY, rev INTEGER, body TEXT)')
    db.prepare('INSERT INTO endpoint_config_v2 VALUES(1,?,?)').run(mode === 'stale' ? 3 : 4, v2)
  })
  const store = new LocalEndpointStore(file)
  try {
    expect(store.read()).toEqual(plan)
    expect(store.incomplete).toBe(true)
    expect(sql(db => db.prepare('SELECT body FROM endpoint_config_kept').all())).toEqual([{ body: v2 }])
    expect(sql(db => db.prepare('SELECT body FROM endpoint_config_v2').get()?.body)).toBe(v2)
    if (mode === 'additional key') {
      expect(() => store.save(store.read())).toThrow()
      expect(sql(db => db.prepare('SELECT body FROM endpoint_config_v2').get()?.body)).toBe(v2)
      expect(body('endpoint_config')).toEqual(plan)
    }
    const repaired = { ...plan, groups: plan.groups.map(g => ({ ...g, limitSource: 'user' })) }
    sql(db => db.prepare('UPDATE endpoint_config_v2 SET rev=4,body=?').run(JSON.stringify(repaired)))
    expect(store.read()).toEqual(repaired)
    expect(store.incomplete).toBe(false)
  } finally { store.close() }
})

it.each(['torn', 'future'])('a %s monthly-reset file has a separate read and write path from the database', mode => {
  const future = '{"version":2,"groups":{"go-main":19},"new":123}'
  const old = JSON.stringify({ version: 1, groups: { 'go-main': 7, 'ollama-main': 32 } })
  writeFileSync(days, mode === 'future' ? future : '{')
  writeFileSync(mode === 'future' ? days.replace('.json', '.v1.json') : days + '.bak', old)
  const store = new LocalEndpointStore(file)
  try {
    const plan = store.read()
    expect(plan.groups.find(g => g.route === 'ollama')?.monthlyResetDay).toBeUndefined()
    const go = plan.groups.find(g => g.route === 'go')!
    expect(go.monthlyResetDay).toBe(7)
    go.monthlyResetDay = 16
    store.save(plan)
  } finally { store.close() }
  const reopened = new LocalEndpointStore(file)
  try { expect(reopened.read().groups.find(g => g.route === 'go')?.monthlyResetDay).toBe(16) } finally { reopened.close() }
  if (mode === 'future') expect(readFileSync(days, 'utf8')).toBe(future)
  else expect(readFileSync(days + '.bak', 'utf8')).toBe(old)
})

it.each(['empty', 'legacy', 'current'])('prevents initialization and rebuild of a future %s endpoint database', kind => {
  if (kind === 'legacy') legacy()
  if (kind === 'current') new LocalEndpointStore(file).close()
  sql(db => db.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=31; CREATE TABLE future(body); INSERT INTO future VALUES(42)'))
  const before = readFileSync(file)
  const store = new LocalEndpointStore(file)
  try {
    expect.soft(store.unreadable).toBe(true)
    expect.soft(store.read().endpoints.every(e => !e.enabled)).toBe(true)
    expect.soft(() => store.save(store.read())).toThrow()
    expect.soft(() => store.rebuild()).toThrow()
    expect.soft(() => store.withConsentLock(() => true)).toThrow()
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: () => { throw Error('offline') } })
    try { expect.soft(lines.view('test')).toMatchObject({ endpointsLocked: true, endpointsNewerFormat: true }) }
    finally { lines.dispose() }
  } finally { store.close() }
  expect(readFileSync(file).equals(before)).toBe(true)
  expect(sql(db => db.prepare('SELECT body FROM future').get()?.body)).toBe(42)
})

it('a writer open across an upgrade cannot change the future database or grant consent', () => {
  const store = new LocalEndpointStore(file)
  try {
    const before = store.read()
    sql(db => db.exec('PRAGMA user_version=9'))
    expect.soft(() => store.save(before)).toThrow()
    expect.soft(() => store.withConsentLock(() => true)).toThrow()
    expect.soft(() => store.consentEpoch('go-1')).toThrow()
    expect(body('endpoint_config')).toEqual(before)
  } finally { store.close() }
})

it('only an explicit rebuild can replace an incompatible extension at the current revision', () => {
  const plan = legacy()
  const raw = JSON.stringify({ ...plan, unknown: 'later' })
  sql(db => {
    db.exec('CREATE TABLE endpoint_config_v2(singleton INTEGER PRIMARY KEY, rev INTEGER, body TEXT)')
    db.prepare('INSERT INTO endpoint_config_v2 VALUES(1,4,?)').run(raw)
  })
  const store = new LocalEndpointStore(file)
  try {
    expect(store.read()).toEqual(plan)
    expect(() => store.save(plan)).toThrow()
    expect(store.needsRebuild).toBe(true)
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: () => { throw Error('offline') } })
    try {
      const view = lines.view('test')
      expect(view.endpointsLocked).toBe(true)
      expect(view).not.toHaveProperty('endpointsNewerFormat')
    } finally { lines.dispose() }
    expect(store.rebuild()).toEqual({ ...defaultEndpoints(), revision: 5 })
    expect(store.incomplete).toBe(false)
    expect(sql(db => db.prepare('SELECT body FROM endpoint_config_kept').all())).toEqual([{ body: raw }])
    expect(store.needsRebuild).toBe(false)
    expect(store.save(store.read()).revision).toBe(6)
  } finally { store.close() }
})
