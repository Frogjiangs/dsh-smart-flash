import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openClientCapsStore } from '../../../subscription/gateway-client-caps-store.mjs'
import { createConnections } from '../../../subscription/gateway-connect.ts'
import { openGrants, savedTools } from '../../../subscription/gateway-grants.ts'
import { digest, openGatewayState, readGatewayState } from '../../../subscription/gateway-state.ts'
import { openPoolStore } from '../../../subscription/harness/pool-store.mjs'
import { PlanConsent } from '../../../subscription/plan-consent.ts'

let root: string, dir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-grants-'))
  dir = join(root, 'gateway')
  mkdirSync(dir)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const text = (name: string) => readFileSync(join(dir, name), 'utf8')
const put = (name: string, data: string) => writeFileSync(join(dir, name), data)
const issue = (grants = openGrants(dir)) => grants.create(
  { harnessId: 'opencode', wire: 'openai-chat', model: 'deepseek-v4.1-flash-1214' }, id => grants.issuer.issue(id))

it('clients.json stores only grant metadata and a digest, and rotation and revocation survive reopen', () => {
  const { clientId, token } = issue()
  const data = text('clients.json')
  expect(data).not.toContain(token)
  expect(JSON.parse(data)).toEqual({ version: 1, clients: [{ clientId, harnessId: 'opencode', generation: 1,
    model: 'deepseek-v4.1-flash-1214', wire: 'openai-chat', maskedPrefix: token.slice(0, 6) + '…', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }] })
  put('clients.json.bak', data)
  const again = openGrants(dir)
  expect(again.issuer.verify('Bearer ' + token)).toBe(clientId)
  const next = again.issuer.issue(clientId)
  const rotated = openGrants(dir)
  expect(rotated.get(clientId)?.generation).toBe(2)
  expect(rotated.issuer.verify('Bearer ' + token)).toBeUndefined()
  expect(rotated.issuer.verify('Bearer ' + next)).toBe(clientId)
  expect(rotated.issuer.revoke(clientId)).toBe(true)
  expect(openGrants(dir).list()).toEqual([])
  put('clients.json', '{')
  expect(() => openGrants(dir)).toThrow()
  expect(savedTools(dir).size).toBe(0)
})

it.each(['future', 'revoked', 'torn'])('an older live issuer cannot overwrite a %s grant file', mode => {
  const { clientId } = issue()
  const stale = openGrants(dir)
  const before = text('clients.json')
  put('clients.json.bak', before)
  const replaced = mode === 'future' ? JSON.stringify({ ...JSON.parse(before), version: 9, extra: true }) :
    mode === 'torn' ? '{' : '{"version":1,"clients":[]}'
  put('clients.json', replaced)
  if (mode !== 'revoked') expect(() => openGrants(dir)).toThrow()
  expect.soft(() => stale.issuer.issue(clientId)).toThrow()
  expect(text('clients.json')).toBe(replaced)
  if (mode === 'future') expect(JSON.parse(text('clients.json')).clients[0].clientId).toBe(clientId)
})

it('only an intact public receipt with a matching grant can manage a tool', () => {
  const { clientId } = issue()
  const name = 'connection-' + clientId + '.json', before = text('clients.json')
  const legacy = { port: 18432, owned: true, target: '~/.config/tool.json' }
  const current = { ...legacy, mainDigest: 'c'.repeat(64), extraBytes: 234, images: true, contextWindow: 32768, maxOutputTokens: 1024 }
  const restored = () => {
    const c = createConnections(dir, { homedir: root, env: {} })
    c.restore(openGrants(dir))
    return c.managed(clientId)
  }
  for (const data of [legacy, current]) {
    put(name, JSON.stringify(data))
    expect(restored()).toBe(true)
  }
  put(name + '.bak', JSON.stringify(current))
  for (const data of ['{', JSON.stringify({ ...current, mainDigest: 'oops' }), JSON.stringify({ ...legacy, port: 0 }),
    JSON.stringify({ ...current, schemaVersion: 2 }), JSON.stringify({ ...legacy, version: 3 }),
    JSON.stringify({ ...current, more: 'x'.repeat(8192) })]) {
    put(name, data)
    expect.soft(restored()).toBe(false)
    expect(text(name)).toBe(data)
    expect(text('clients.json')).toBe(before)
  }
  put(name, JSON.stringify(current))
  openGrants(dir).issuer.revoke(clientId)
  expect(restored()).toBe(false)
})

it('client caps preserve higher schemas, new fields and untouched rows while editing the two known bounds', () => {
  const file = 'client-caps.v1.json'
  const caps = () => openClientCapsStore(root)
  caps().setClientCap('one', { maxConcurrent: 1 })
  expect(JSON.parse(text(file))).toEqual({ schemaVersion: 1, clients: { one: { maxConcurrent: 1 } } })
  expect(caps().capFor('one')).toEqual({ maxConcurrent: 1 })
  const one = { maxConcurrent: 32, extra: 12 }
  const clients = { one, other: { maxPerDay: 20 }, newer: { maxConcurrent: 48, units: 'lanes' } }
  const doc = { schemaVersion: 4, next: 42, clients }
  put(file, JSON.stringify(doc))
  const old = caps()
  expect(old.capFor('newer')).toBeUndefined()
  expect(old.capFor('other')).toBeUndefined()
  old.setClientCap('one', { maxPerWindow: 600 })
  expect(caps().capFor('one')).toEqual({ maxConcurrent: 32, maxPerWindow: 600 })
  expect(JSON.parse(text(file))).toEqual({ ...doc, clients: { ...clients, one: { ...one, maxPerWindow: 600 } } })
  expect(() => caps().setClientCap('one', { maxConcurrent: 33 })).toThrow()
  expect(() => caps().setClientCap('one', { maxPerWindow: 601 })).toThrow()
  expect(() => caps().setClientCap('newer', { maxConcurrent: 1 })).toThrow()
  expect(caps().clearClient('one')).toBe(true)
  expect(JSON.parse(text(file)).clients).toEqual({ ...clients, one: { extra: 12 } })
})

it('corrupt or oversized caps never replay a backup or accept an edit, including a stale editor', () => {
  const file = 'client-caps.v1.json'
  const valid = '{"schemaVersion":1,"clients":{"a":{"maxPerWindow":1}}}'
  put(file + '.bak', valid)
  const clients = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['c' + i, { maxConcurrent: 2 }]))
  for (const raw of ['{', JSON.stringify({ schemaVersion: 1, clients }), JSON.stringify({ schemaVersion: 1, clients: { a: { maxPerWindow: 0 } } })]) {
    put(file, valid)
    const stale = openClientCapsStore(root)
    put(file, raw)
    const reopened = openClientCapsStore(root)
    expect.soft(reopened.unreadable).toBe(true)
    expect.soft(reopened.capFor('a')).toBeUndefined()
    expect.soft(() => reopened.setClientCap('b', { maxConcurrent: 1 })).toThrow()
    expect.soft(() => stale.setClientCap('b', { maxConcurrent: 1 })).toThrow()
    expect.soft(text(file)).toBe(raw)
  }
})

it('plan and gateway consent never reappear from a backup, including when a future format refuses a new grant', async () => {
  const file = join(root, 'plan-consent.json')
  const plan = () => new PlanConsent(file, async () => 'test-binding')
  const p = plan()
  expect(await p.give('a', () => p.write())).toBe('given')
  const old = readFileSync(file, 'utf8')
  writeFileSync(file + '.bak', old)
  const other = plan()
  await other.check('a')
  expect(other.current('a')).toBe(true)
  p.take('a')
  expect(p.write()).toBe(true)
  expect(other.current('a')).toBe(false)
  expect(plan().has('a')).toBe(false)
  const owner = openGatewayState(dir, () => {})
  const consent = { [digest('account')]: digest('test-binding') }
  try {
    owner.save({ enabled: true, consent })
    const gateway = text('state.json')
    put('state.json.bak', gateway)
    expect(readGatewayState(dir)).toEqual({ enabled: true, consent })
    owner.save({ enabled: false })
    expect(readGatewayState(dir).enabled).toBe(false)
    writeFileSync(file, '{')
    put('state.json', '{')
    expect(plan().has('a')).toBe(false)
    expect(() => readGatewayState(dir)).toThrow()
    const future = (s: string) => JSON.stringify({ ...JSON.parse(s), version: 2 })
    writeFileSync(file, future(old))
    put('state.json', future(gateway))
    const older = plan()
    expect(await older.give('a', () => older.write())).toBe('unsaved')
    expect(() => owner.save({ enabled: true, consent })).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(future(old))
    expect(text('state.json')).toBe(future(gateway))
  } finally { owner.close() }
})

it.each([true, false])('pool rejects user_version 99 before changing either schema or journal mode (existing=%s)', existing => {
  const file = join(dir, 'pool.sqlite')
  if (existing) {
    const store = openPoolStore(file)
    try { expect(store.bootOwner(1000)).toHaveProperty('epoch') } finally { store.close() }
  }
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=99') } finally { db.close() }
  const before = readFileSync(file)
  expect(() => openPoolStore(file)).toThrow()
  expect(readFileSync(file).equals(before)).toBe(true)
})
