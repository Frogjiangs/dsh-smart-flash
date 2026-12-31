import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openPaidStepsFile, paidSteps, paidStepState, PAID_STEPS_FILE, reservePaidStep, type PaidSteps } from '../../../subscription/paid-steps.ts'

let dir: string, file: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sf-journal-')); file = join(dir, PAID_STEPS_FILE) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function peer(action: string) {
  const code = "import { openPaidStepsFile, paidStepState } from './subscription/paid-steps.ts'; " +
    'const ledger = openPaidStepsFile(process.argv[1]); ' + action
  return execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, dir],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true }).trim()
}

it.each(['missing', 'empty', 'torn', 'prior', 'other'] as const)('refuses a lost paid step (%s) even across processes, then recognises the restored original', loss => {
  const writer = openPaidStepsFile(dir)
  writer.add('chat', 'previous')
  const first = readFileSync(file)
  writer.add('chat', 'sent')
  const full = readFileSync(file)
  const beforeLoss = openPaidStepsFile(dir)
  expect(beforeLoss.has('chat', 'fresh')).toBe(false)
  renameSync(file, file + '.copy')
  if (loss === 'empty') writeFileSync(file, '')
  if (loss === 'torn') writeFileSync(file, full.subarray(0, full.length - 10))
  if (loss === 'prior') writeFileSync(file, first)
  if (loss === 'other') writeFileSync(file, full.toString().replace('sent', 'else'))
  const snapshot = () => existsSync(file) ? readFileSync(file) : null
  const damaged = snapshot()
  for (const ledger of [writer, beforeLoss, openPaidStepsFile(dir)]) {
    expect(paidStepState(ledger, 'chat', 'sent')).toBe('unknown')
    expect(ledger.has('chat', 'sent')).toBe(true)
    expect(paidStepState(ledger, 'other', 'fresh')).toBe('unknown')
    expect(() => ledger.add('chat', 'sent')).toThrow()
    ledger.delete?.('chat', 'previous')
    expect(snapshot()).toEqual(damaged)
  }
  expect(peer("try { ledger.add('chat', 'sent') } catch { console.log(paidStepState(ledger, 'chat', 'sent')) }")).toBe('unknown')
  expect(snapshot()).toEqual(damaged)
  writeFileSync(file, full)
  expect(paidStepState(beforeLoss, 'chat', 'sent')).toBe('marked')
  expect(paidStepState(beforeLoss, 'chat', 'fresh')).toBe('clear')
  expect(peer("try { ledger.add('chat', 'sent') } catch { console.log(paidStepState(ledger, 'chat', 'sent')) }")).toBe('marked')
  expect(readFileSync(file)).toEqual(full)
})

it('does not trust an earlier negative check at the point of writing', () => {
  const earlier = openPaidStepsFile(dir)
  expect(earlier.has('chat', 'sent')).toBe(false)
  openPaidStepsFile(dir).add('chat', 'sent')
  renameSync(file, file + '.copy')
  expect(() => earlier.add('chat', 'sent')).toThrow()
  expect(existsSync(file)).toBe(false)
})

it('can release a confirmed rejection and compact to an empty journal, including after a restart', () => {
  writeFileSync(file, ('{"op":"add","s":"old","k":"k"}\n{"op":"del","s":"old","k":"k"}\n').repeat(2047))
  const first = openPaidStepsFile(dir)
  first.add('chat', 'rejected')
  peer("ledger.delete('chat', 'rejected')")
  expect(readFileSync(file).length).toBe(0)
  expect(first.has('chat', 'rejected')).toBe(false)
  expect(peer("ledger.add('chat', 'rejected'); console.log(ledger.has('chat', 'rejected'))")).toBe('true')
  expect(first.has('chat', 'rejected')).toBe(true)
})

it('checks an inherited writer without replacing its guards or approving an unrecorded send', () => {
  const current = paidSteps(dir)
  const shared: Map<string, PaidSteps> = Reflect.get(globalThis, Symbol.for('smart-flash/paid-steps/1'))
  const item = [...shared].find(([, ledger]) => ledger === current)
  if (!item) throw Error('Expected the process-wide journal')
  const [scope] = item
  let attempts = 0
  const older: PaidSteps = {
    has: (s, k) => openPaidStepsFile(dir).has(s, k),
    add(s, k) {
      attempts++
      if (attempts === 1) throw Error('earlier adapter refused')
      if (attempts === 2) return
      appendFileSync(file, JSON.stringify({ op: 'add', s, k }) + '\n')
    },
  }
  shared.set(scope, older)
  try {
    const ledger = paidSteps(dir)
    expect(ledger).toBe(older)
    expect(() => reservePaidStep(ledger, 'chat', 'one')).toThrow(/earlier adapter refused/)
    expect(reservePaidStep(ledger, 'chat', 'one')).toBe(false)
    expect(existsSync(file)).toBe(false)
    expect(reservePaidStep(ledger, 'chat', 'one')).toBe(true)
    renameSync(file, file + '.copy')
    expect(reservePaidStep(ledger, 'chat', 'one')).toBe(false)
    expect(attempts).toBe(3)
    expect(existsSync(file)).toBe(false)
    expect(paidStepState(openPaidStepsFile(dir), 'chat', 'one')).toBe('unknown')
  } finally { shared.set(scope, current) }
})

it('keeps a newer payment checkpoint and journal untouched, including when they contain a familiar table', () => {
  const ledger = openPaidStepsFile(dir)
  ledger.add('mine', 'one')
  const future = new DatabaseSync(file + '.lock')
  try {
    future.exec("ALTER TABLE paid_checkpoint ADD COLUMN next_format TEXT DEFAULT 'v2'; PRAGMA user_version=2")
  } finally { future.close() }
  const bytes = readFileSync(file), lock = readFileSync(file + '.lock')
  const next = openPaidStepsFile(dir)
  expect(paidStepState(next, 'mine', 'two')).toBe('unknown')
  expect(() => next.add('mine', 'two')).toThrow()
  next.delete?.('mine', 'one')
  expect(readFileSync(file)).toEqual(bytes)
  expect(readFileSync(file + '.lock')).toEqual(lock)
})

it('only an approved first writer can start a checkpoint, and raw session names stay out of it', () => {
  const session = 'private-session-in-ordinary-journal', step = 'private-first-step-identifier'
  const ledger = openPaidStepsFile(dir)
  expect(ledger.has(session, step)).toBe(false)
  expect(existsSync(file + '.lock')).toBe(false)
  ledger.add(session, step)
  const lock = readFileSync(file + '.lock')
  expect(lock.includes(session)).toBe(false)
  expect(lock.includes(step)).toBe(false)
  // If the lock is unexpectedly lost as well, an already-open ledger still has the last proof.
  rmSync(file + '.lock')
  renameSync(file, file + '.copy')
  expect(ledger.has(session, step)).toBe(true)
  expect(() => ledger.add(session, step)).toThrow()
  expect(existsSync(file)).toBe(false)
})

it('keeps accepting legacy appends and explicit cancellations', () => {
  const first = openPaidStepsFile(dir)
  first.add('chat', 'a')
  appendFileSync(file, '{"op":"add","s":"other","k":"b"}\n{"op":"del","s":"chat","k":"a"}\n')
  expect(first.has('chat', 'a')).toBe(false)
  first.add('chat', 'a')
  expect(openPaidStepsFile(dir).has('other', 'b')).toBe(true)
})
