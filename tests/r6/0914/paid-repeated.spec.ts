import { readFileSync } from 'node:fs'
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

async function compete(bursts: number, automatic: boolean, saveError = false) {
  const w = host = await world({ lines: { go: 1, pay: 1 } })
  const dir = join(w.home, 'state', 'smart-flash-subscriptions')
  const file = join(dir, PAID_STEPS_FILE)
  const writer = openPaidStepsFile(dir)
  writer.add('other', 'earlier')
  w.readings.go.spent = { back: Date.now() + 5 * HOUR }
  const job = automatic ? await w.auto('chat') : await w.say('chat', 'one')
  const db = peer = new DatabaseSync(file + '.lock')
  const claims: number[] = []
  const began = w.now()
  // The first probe succeeds. A peer repeatedly takes the lock in the gap
  // between that probe and BEGIN, then releases it before the next probe.
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'PRAGMA busy_timeout=0; BEGIN EXCLUSIVE') {
      claims.push(w.now() - began)
      if (claims.length <= bursts) {
        exec.call(db, 'BEGIN EXCLUSIVE')
        setTimeout(() => exec.call(db, 'COMMIT'), 4)
      } else if (saveError) throw Object.assign(Error('disk full'), { errcode: 13 })
    }
    return exec.call(this, sql)
  }
  await w.last('chat').refuse(429, { quota: true })
  return { w, writer, claims, job, rows: () => readFileSync(file, 'utf8').trim().split('\n') }
}

describe.each([false, true])('repeated lock contention before any paid send (automatic %s)', automatic => {
  it.each([2, 3, 6])('rechecks after %i short collisions and charges exactly once', async count => {
    const { w, job, claims, rows } = await compete(count, automatic)
    await w.pass(SEC)
    expect(w.paid()).toBe(1)
    expect(claims).toHaveLength(count + 1)
    expect(claims.at(-1)).toBeLessThanOrEqual(500)
    await w.last('chat').ok()
    await w.pass(4 * HOUR)
    expect(job.end).toBe('stop')
    expect(w.paid()).toBe(1)
    expect(rows()).toHaveLength(2)
  })

  it('ends a sustained collision within one shared wait budget and reports the local cause', async () => {
    const { w, job, claims, rows } = await compete(Infinity, automatic)
    await w.pass(SEC)
    expect(job.running).toBe(false)
    expect(job.text).toContain('付款记录正忙')
    expect(claims.length).toBeGreaterThan(2)
    expect(claims.length).toBeLessThanOrEqual(8)
    expect(claims.at(-1)).toBeLessThanOrEqual(500)
    await w.pass(4 * HOUR)
    expect(w.paid()).toBe(0)
    expect(rows()).toHaveLength(1)
  })

  it('stops on a real save error after two collisions', async () => {
    const { w, job, claims, rows } = await compete(2, automatic, true)
    await w.pass(SEC)
    expect(claims).toHaveLength(3)
    expect(job.text).toContain('无法保存付款记录')
    expect(rows()).toHaveLength(1)
    expect(w.paid()).toBe(0)
  })
})

it.each(['stop', 'off', 'another payment'] as const)('honours %s during the second wait', async action => {
  const { w, job, claims, writer, rows } = await compete(2, false)
  await w.pass(16)
  expect(claims).toHaveLength(2)
  expect(w.paid()).toBe(0)
  if (action === 'stop') await job.stop()
  if (action === 'off') await w.switchOfficial(false)
  if (action === 'another payment') writer.add('chat', 'one')
  await w.pass(SEC)
  if (action === 'stop') expect(job.end).toBe('aborted')
  expect(claims).toHaveLength(2)
  expect(w.paid()).toBe(0)
  expect(rows()).toHaveLength(action === 'another payment' ? 2 : 1)
})
