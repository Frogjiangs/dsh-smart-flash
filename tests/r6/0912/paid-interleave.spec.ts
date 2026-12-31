import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as files from '../../../subscription/files.ts'
import { PAID_STEPS_FILE, openPaidStepsFile, paidStepState, reservePaidStep } from '../../../subscription/paid-steps.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sf-race-')) })
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

// Run the other writer exactly after preparation, before this writer owns the lock.
// Real SQLite and disk operations, no timing assumptions or sleeps.
function beforeLock(change: () => void) {
  const lock = files.withJournalLock
  return vi.spyOn(files, 'withJournalLock').mockImplementationOnce((...args) => {
    change()
    return lock(...args)
  })
}

it.each(['legacy', 'current'])('does not authorize the same step after a %s peer wins the lock', peer => {
  const first = openPaidStepsFile(dir)
  const second = openPaidStepsFile(dir)
  const file = join(dir, PAID_STEPS_FILE)
  first.add('earlier', 'sent')
  const hook = beforeLock(() => {
    if (peer === 'legacy') appendFileSync(file, '{"op":"add","s":"new","k":"same"}\n')
    else second.add('new', 'same')
  })
  expect(() => reservePaidStep(first, 'new', 'same')).toThrow()
  expect(hook).toHaveBeenCalled()
  expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2)
  const restarted = openPaidStepsFile(dir)
  expect(paidStepState(restarted, 'new', 'same')).toBe('marked')
  expect(paidStepState(restarted, 'earlier', 'sent')).toBe('marked')
})

it('rejects identical journal bytes when a peer changed the checkpoint and the latest row was lost', () => {
  const first = openPaidStepsFile(dir)
  const second = openPaidStepsFile(dir)
  const file = join(dir, PAID_STEPS_FILE)
  first.add('earlier', 'sent')
  const before = readFileSync(file)
  beforeLock(() => {
    second.add('new', 'paid')
    writeFileSync(file, before)
  })
  expect(() => reservePaidStep(first, 'new', 'paid')).toThrow()
  expect(readFileSync(file)).toEqual(before)
  expect(paidStepState(openPaidStepsFile(dir), 'new', 'paid')).toBe('unknown')
})

it('does not drop a peer append between committing a cancellation and tidying the torn row', () => {
  const first = openPaidStepsFile(dir)
  const second = openPaidStepsFile(dir)
  const file = join(dir, PAID_STEPS_FILE)
  first.add('new', 'declined')
  appendFileSync(file, '{"op":')
  const lock = files.withJournalLock
  const hook = vi.spyOn(files, 'withJournalLock').mockImplementationOnce((...args) => lock(...args))
    .mockImplementationOnce((...args) => {
      second.add('other', 'paid')
      return lock(...args)
    })
  first.delete!('new', 'declined')
  expect(hook.mock.calls.length).toBeGreaterThanOrEqual(3)
  const reboot = openPaidStepsFile(dir)
  expect(paidStepState(reboot, 'other', 'paid')).toBe('marked')
  expect(paidStepState(reboot, 'new', 'declined')).toBe('clear')
  expect(reservePaidStep(reboot, 'new', 'declined')).toBe(true)
})
