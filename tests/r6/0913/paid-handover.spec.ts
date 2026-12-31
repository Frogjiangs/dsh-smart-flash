import { readFileSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { PAID_STEPS_FILE, openPaidStepsFile } from '../../../subscription/paid-steps.ts'
import { HOUR, SEC, world, type World } from '../service/seat-decision-rig.ts'

const exec = DatabaseSync.prototype.exec
let host: World | undefined
let peer: DatabaseSync | undefined
afterEach(async () => {
  DatabaseSync.prototype.exec = exec
  peer?.close()
  peer = undefined
  await host?.close()
  host = undefined
})

async function handover(automatic = false, wait = 5 * HOUR) {
  const w = host = await world({ lines: { go: 1, pay: 1 } })
  const dir = join(w.home, 'state', 'smart-flash-subscriptions')
  const file = join(dir, PAID_STEPS_FILE)
  const writer = openPaidStepsFile(dir)
  writer.add('other', 'earlier')
  w.readings.go.spent = { back: Date.now() + wait }
  const job = automatic ? await w.auto('chat') : await w.say('chat', 'one')
  const db = peer = new DatabaseSync(file + '.lock')
  const failSubscription = () => w.last('chat').refuse(429, { quota: true })
  return { w, file, writer, job, db, failSubscription }
}

// Race the BEGIN itself, after the synchronous read at the last headers has already succeeded.
function onFirstClaim(before: () => void) {
  let claims = 0
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'PRAGMA busy_timeout=0; BEGIN EXCLUSIVE' && ++claims === 1) before()
    return exec.call(this, sql)
  }
  return () => claims
}

describe.each(['route', 'claim'] as const)('other window writes at %s after a subscription runs out', phase => {
  it.each(['manual', 'goal', 'stop', 'disabled', 'peer paid', 'damaged', 'held'] as const)('%s', async outcome => {
    const { w, file, writer, job, db, failSubscription } = await handover(outcome === 'goal')
    const hold = () => exec.call(db, 'BEGIN EXCLUSIVE')
    const claims = phase === 'claim' ? onFirstClaim(hold) : undefined
    if (!claims) hold()
    await failSubscription()
    await w.pass(40)
    if (claims) expect(claims()).toBe(1)
    expect(w.paid()).toBe(0)
    if (outcome === 'stop') await job.stop()
    if (outcome === 'disabled') await w.switchOfficial(false)
    if (outcome === 'held') await w.pass(SEC)
    db.exec('COMMIT')
    if (outcome === 'peer paid') writer.add('chat', 'one')
    if (outcome === 'damaged') truncateSync(file)
    const before = readFileSync(file, 'utf8')
    await w.pass(2 * SEC)
    if (outcome === 'manual' || outcome === 'goal') {
      expect(w.paid()).toBe(1)
      expect(w.admitted.filter(post => post.line === 'pay')).toHaveLength(1)
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2)
      await w.last('chat').ok()
      expect(job.end).toBe('stop')
    } else {
      expect(w.paid()).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(before)
      if (outcome === 'stop') expect(job.end).toBe('aborted')
      if (outcome === 'held') expect(job.text).toContain('付款记录正忙')
    }
  })
})

it('does not retry a non-lock failure at BEGIN even when the file still reads clear', async () => {
  const { w, file, job, failSubscription } = await handover()
  const before = readFileSync(file)
  const claims = onFirstClaim(() => { throw Object.assign(Error('disk full'), { errcode: 13 }) })
  await failSubscription()
  await w.pass(2 * SEC)
  expect(claims()).toBe(1)
  expect(w.paid()).toBe(0)
  expect(readFileSync(file)).toEqual(before)
  expect(job.text).toContain('无法保存付款记录')
})

it('can still wait for a subscription that returns in the ordinary two-minute seat window', async () => {
  const { w, db, job, failSubscription } = await handover(false, 60 * SEC)
  db.exec('BEGIN EXCLUSIVE')
  await failSubscription()
  await w.pass(SEC)
  expect(job.running).toBe(true)
  expect((await w.panel('chat')).projection?.waitDetail?.paymentRecordBusy).toBe(true)
  db.exec('COMMIT')
  await w.pass(60 * SEC)
  expect(w.posts.map(p => p.line)).toEqual(['go', 'go'])
  expect(w.paid()).toBe(0)
  await w.last('chat').ok()
  expect(job.end).toBe('stop')
})

it('handles a writer that already released its lock by the time the failed BEGIN is checked', async () => {
  const { w, job, failSubscription } = await handover()
  const claims = onFirstClaim(() => { throw Object.assign(Error('database busy'), { errcode: 5 }) })
  await failSubscription()
  await w.pass(SEC)
  expect(claims()).toBe(2)
  expect(w.paid()).toBe(1)
  await w.last('chat').ok()
  expect(job.end).toBe('stop')
})

it.each(['release', 'replace', 'paid'] as const)('rechecks the initial empty SQLite lock after %s', async action => {
  const w = host = await world({ lines: { go: 1, pay: 1 } })
  const dir = join(w.home, 'state', 'smart-flash-subscriptions')
  const file = join(dir, PAID_STEPS_FILE)
  const lock = file + '.lock'
  w.readings.go.spent = { back: Date.now() + 5 * HOUR }
  const job = await w.say('chat', 'one')
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 })
  const db = peer = new DatabaseSync(lock)
  db.exec('BEGIN EXCLUSIVE')
  expect(statSync(lock).size).toBe(0)
  await w.last('chat').refuse(429, { quota: true })
  await w.pass(50)
  expect(w.paid()).toBe(0)
  db.exec('COMMIT')
  db.close()
  peer = undefined
  if (action === 'replace') {
    renameSync(lock, lock + '.old')
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 })
  }
  if (action === 'paid') openPaidStepsFile(dir).add('chat', 'one')
  await w.pass(SEC)
  expect(w.paid()).toBe(action === 'release' ? 1 : 0)
  if (action === 'release') {
    await w.last('chat').ok()
    expect(job.end).toBe('stop')
  }
  if (action === 'replace') expect(job.text).toContain('无法读取本机付款记录')
})
