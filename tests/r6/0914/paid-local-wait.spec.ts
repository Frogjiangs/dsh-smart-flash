import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Lines } from '../../../subscription/lines.ts'
import { PAID_STEPS_FILE, openPaidStepsFile } from '../../../subscription/paid-steps.ts'
import { SEC, world, type World } from '../service/seat-decision-rig.ts'

let host: World | undefined
let peer: DatabaseSync | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  peer?.close()
  peer = undefined
  await host?.close()
  host = undefined
})

describe.each([false, true])('a local payment check blocks the send (earlier subscription refused: %s)', refused => {
  it.each(['busy', 'peer paid'] as const)('waits for a subscription without declaring an outage or spinning: %s', async cause => {
    const w = host = await world({ lines: refused ? { go: 1, ol: 1, pay: 1 } : { go: 1, pay: 1 } })
    const resuming = refused ? 'ol' : 'go'
    await w.failAndLeave(await w.hold('A', resuming), 429, { after: 30 })
    await w.pass(SEC)
    w.zero()
    const dir = join(w.home, 'state', 'smart-flash-subscriptions')
    const writer = openPaidStepsFile(dir)
    writer.add('other', 'earlier')
    const db = peer = new DatabaseSync(join(dir, PAID_STEPS_FILE + '.lock'))
    db.exec('BEGIN IMMEDIATE')
    setTimeout(() => db.exec('COMMIT'), cause === 'busy' ? 700 : 100)
    const requests = vi.spyOn(Lines.prototype, 'acquire')
    const job = await w.say('B', 'one')
    if (cause === 'peer paid') setTimeout(() => writer.add('B', 'one'), 101)
    if (refused) {
      await w.pass(5)
      await w.last('B').refuse(401)
    }
    await w.pass(13 * SEC)
    expect(job.text ?? '').not.toMatch(/网络断了|offline/i)
    expect(job.running).toBe(true)
    expect(requests.mock.calls.length).toBeLessThanOrEqual(4)
    await w.pass(22 * SEC)
    expect(w.paid()).toBe(0)
    expect(w.log('B')).toEqual([...(refused ? ['B→go@0'] : []), 'B→' + resuming + '@29'])
    await w.last('B').ok()
    expect(job.end).toBe('stop')
  })
})
