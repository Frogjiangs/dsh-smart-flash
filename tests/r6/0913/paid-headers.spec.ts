import { readFileSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { PAID_STEPS_FILE, openPaidStepsFile, paidStepState } from '../../../subscription/paid-steps.ts'
import { SEC, world, type World } from '../service/seat-decision-rig.ts'

let w: World | undefined
let db: DatabaseSync | undefined
afterEach(async () => {
  db?.close()
  db = undefined
  await w?.close()
  w = undefined
})

describe.each([false, true])('a writer appeared at the final headers (DSH login %s)', login => {
  it.each(['clear', 'stop', 'off', 'peer paid', 'damaged', 'held'] as const)('checks again before sending after %s', async action => {
    const host = w = await world({ lines: { pay: 1 }, login })
    const dir = join(host.home, 'state', 'smart-flash-subscriptions')
    const file = join(dir, PAID_STEPS_FILE)
    const other = openPaidStepsFile(dir)
    other.add('other', 'earlier')
    await host.pick('chat', 'official')
    const peer = db = new DatabaseSync(file + '.lock')
    let calls = 0
    host.wire.beforeGate = () => {
      if (++calls === 1) peer.exec('BEGIN EXCLUSIVE')
    }
    const job = await host.say('chat', 'one')
    await host.pass(40)
    expect(calls).toBe(1)
    expect(host.admitted).toHaveLength(0)
    expect(host.paid()).toBe(0)
    if (action === 'stop') await job.stop()
    if (action === 'off') await host.switchOfficial(false)
    if (action === 'held') await host.pass(SEC)
    peer.exec('COMMIT')
    if (action === 'peer paid') other.add('chat', 'one')
    if (action === 'damaged') truncateSync(file)
    const before = readFileSync(file)
    await host.pass(SEC)
    if (action === 'clear') {
      expect(host.paid()).toBe(1)
      expect(host.admitted).toHaveLength(1)
      expect(calls).toBe(2)
      await host.last('chat').ok()
      expect(job.end).toBe('stop')
      expect(paidStepState(openPaidStepsFile(dir), 'chat', 'one')).toBe('marked')
    } else {
      expect(host.paid()).toBe(0)
      expect(host.admitted).toHaveLength(0)
      expect(readFileSync(file)).toEqual(before)
      if (action === 'stop') expect(job.end).toBe('aborted')
      if (action === 'held') expect(job.text).toContain('付款记录正忙')
      if (action === 'damaged') expect(job.text).toContain('无法读取本机付款记录')
      if (action === 'peer paid') expect(job.text).not.toContain('无法读取本机付款记录')
    }
  })

  it.each(['reader', 'reserved'] as const)('waits outside the seat when a %s lock prevents the write', async mode => {
    const host = w = await world({ lines: { pay: 1 }, login })
    const dir = join(host.home, 'state', 'smart-flash-subscriptions')
    const file = join(dir, PAID_STEPS_FILE)
    openPaidStepsFile(dir).add('other', 'earlier')
    const before = readFileSync(file)
    await host.pick('chat', 'official')
    const peer = db = new DatabaseSync(file + '.lock')
    host.wire.beforeGate = () => {
      host.wire.beforeGate = undefined
      peer.exec(mode === 'reader' ? 'BEGIN' : 'BEGIN IMMEDIATE')
      peer.prepare('SELECT * FROM paid_checkpoint').get()
    }
    const job = await host.say('chat', 'one')
    await host.pass(60)
    expect(job.running).toBe(true)
    expect(host.admitted).toHaveLength(0)
    await job.stop()
    peer.exec('COMMIT')
    await host.pass(SEC)
    expect(job.end).toBe('aborted')
    expect(readFileSync(file)).toEqual(before)
    expect(host.paid()).toBe(0)
  })
})
