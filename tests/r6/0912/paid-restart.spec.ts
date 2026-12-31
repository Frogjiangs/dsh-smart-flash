import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PAID_STEPS_FILE, cancelPaidStep, openPaidStepsFile, paidSteps, paidStepState, reservePaidStep, type PaidSteps } from '../../../subscription/paid-steps.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sf-recovery-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// Capture the bytes after SQLite spills an uncommitted transaction. The copy has no
// live owner, as after process loss. Never leave a running child or interrupt the host.
function interrupted() {
  const current = join(dir, 'active'), reboot = join(dir, 'restored')
  mkdirSync(current)
  mkdirSync(reboot)
  const file = join(current, PAID_STEPS_FILE), journal = join(reboot, PAID_STEPS_FILE)
  openPaidStepsFile(current).add('already', 'sent')
  const writer = new DatabaseSync(file + '.lock')
  try {
    writer.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      PRAGMA cache_size=2; PRAGMA cache_spill=1;
      BEGIN IMMEDIATE;
      UPDATE paid_checkpoint SET active=0;
      CREATE TABLE uncommitted(bytes BLOB);
      INSERT INTO uncommitted VALUES(zeroblob(131072));`)
    for (const suffix of ['', '.lock', '.lock-journal']) copyFileSync(file + suffix, journal + suffix)
  } finally {
    writer.close()
  }
  expect(existsSync(journal + '.lock-journal')).toBe(true)
  const probe = new DatabaseSync(journal + '.lock', { readOnly: true })
  try {
    expect(() => probe.prepare('SELECT * FROM sqlite_master').all()).toThrow(expect.objectContaining({ errcode: 776 }))
  } finally { probe.close() }
  return { reboot, journal }
}

it('recovers an interrupted checkpoint before checking the first request after restart', () => {
  const { reboot, journal } = interrupted()
  const before = readFileSync(journal)
  const gate = openPaidStepsFile(reboot)
  expect(paidStepState(gate, 'new', 'turn')).toBe('clear')
  expect(paidStepState(gate, 'already', 'sent')).toBe('marked')
  expect(readFileSync(journal)).toEqual(before)
  expect(existsSync(journal + '.lock-journal')).toBe(false)
  expect(() => reservePaidStep(gate, 'already', 'sent')).toThrow()
  expect(reservePaidStep(gate, 'new', 'turn')).toBe(true)
  const next = openPaidStepsFile(reboot)
  expect(next.has('new', 'turn')).toBe(true)
  expect(next.has('already', 'sent')).toBe(true)
})

it.each([false, true])('commits a confirmed rejection before inherited cleanup (other paid step %s)', keepOther => {
  const current = paidSteps(dir)
  const registry: Map<string, PaidSteps> = Reflect.get(globalThis, Symbol.for('smart-flash/paid-steps/1'))
  const entry = [...registry].find(([, ledger]) => ledger === current)
  if (!entry) throw Error('No shared paid ledger')
  const [scope] = entry
  const file = join(dir, PAID_STEPS_FILE)
  if (keepOther) current.add('other', 'paid')
  const previous: PaidSteps = {
    has: (s, k) => openPaidStepsFile(dir).has(s, k),
    add(s, k) { appendFileSync(file, JSON.stringify({ op: 'add', s, k }) + '\n') },
    delete() { throw Error('The older writer cannot checkpoint a cancellation') },
  }
  registry.set(scope, previous)
  try {
    const ledger = paidSteps(dir)
    expect(ledger).toBe(previous)
    expect(reservePaidStep(ledger, 'client', 'declined')).toBe(true)
    appendFileSync(file, '{"op":"ad')
    cancelPaidStep(ledger, 'client', 'declined')
    const restored = openPaidStepsFile(dir)
    expect(paidStepState(restored, 'client', 'declined')).toBe('clear')
    expect(paidStepState(restored, 'client', 'next')).toBe('clear')
    expect(paidStepState(restored, 'other', 'paid')).toBe(keepOther ? 'marked' : 'clear')
    if (!keepOther) expect(readFileSync(file)).toHaveLength(0)
    expect(reservePaidStep(ledger, 'client', 'declined')).toBe(true)
  } finally { registry.set(scope, current) }
})

it('leaves no false paid mark if a reader would block the checkpoint commit', () => {
  const ledger = openPaidStepsFile(dir)
  ledger.add('earlier', 'sent')
  const file = join(dir, PAID_STEPS_FILE)
  const before = readFileSync(file)
  const reader = new DatabaseSync(file + '.lock', { readOnly: true })
  try {
    reader.exec('BEGIN')
    reader.prepare('SELECT * FROM paid_checkpoint').get()
    expect(() => reservePaidStep(ledger, 'chat', 'not-sent')).toThrow()
    expect.soft(paidStepState(ledger, 'chat', 'not-sent')).toBe('clear')
    expect.soft(readFileSync(file).equals(before)).toBe(true)
  } finally { reader.close() }
  const restarted = openPaidStepsFile(dir)
  expect(paidStepState(restarted, 'chat', 'not-sent')).toBe('clear')
  expect(reservePaidStep(restarted, 'chat', 'not-sent')).toBe(true)
  expect(() => reservePaidStep(restarted, 'chat', 'not-sent')).toThrow()
  expect(paidStepState(restarted, 'earlier', 'sent')).toBe('marked')
})

it('does not erase a live payment if its cancellation cannot acquire the commit lock', () => {
  const ledger = openPaidStepsFile(dir)
  ledger.add('chat', 'pending')
  const file = join(dir, PAID_STEPS_FILE)
  const before = readFileSync(file)
  const reader = new DatabaseSync(file + '.lock', { readOnly: true })
  try {
    reader.exec('BEGIN')
    reader.prepare('SELECT * FROM paid_checkpoint').get()
    ledger.delete!('chat', 'pending')
    expect.soft(readFileSync(file).equals(before)).toBe(true)
  } finally { reader.close() }
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'pending')).toBe('marked')
  ledger.delete!('chat', 'pending')
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'pending')).toBe('clear')
})

it('restoring a lock cannot approve a new payment if the journal itself was lost', () => {
  const { reboot, journal } = interrupted()
  rmSync(journal)
  const gate = openPaidStepsFile(reboot)
  expect(paidStepState(gate, 'new', 'turn')).toBe('unknown')
  expect(() => reservePaidStep(gate, 'already', 'sent')).toThrow()
  expect(existsSync(journal)).toBe(false)
})
