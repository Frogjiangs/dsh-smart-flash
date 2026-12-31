import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PAID_STEPS_FILE, cancelPaidStep, openPaidStepsFile, paidSteps, paidStepState, reservePaidStep, type PaidSteps } from '../../../subscription/paid-steps.ts'

let dir: string, file: string
let registry: Map<string, PaidSteps>, scope: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sf-handoff-'))
  file = join(dir, PAID_STEPS_FILE)
  const first = paidSteps(dir)
  registry = Reflect.get(globalThis, Symbol.for('smart-flash/paid-steps/1'))
  scope = [...registry].find(([, ledger]) => ledger === first)![0]
})
afterEach(() => {
  registry.delete(scope)
  rmSync(dir, { recursive: true, force: true })
})

// Early adapters read the journal only at startup and later appended from memory.
// The hook places another writer in the exact gap between that read and the append.
function cachedWriter(beforeWrite = () => {}, compact = false) {
  const memory = new Map<string, { op: string; s: string; k: string }>()
  const key = (s: string, k: string) => s + '\0' + k
  const previous: PaidSteps = {
    has: (s, k) => memory.has(key(s, k)),
    add(s, k) {
      beforeWrite()
      const row = { op: 'add', s, k }
      memory.set(key(s, k), row)
      if (compact) writeFileSync(file, [...memory.values()].map(r => JSON.stringify(r) + '\n').join(''))
      else appendFileSync(file, JSON.stringify(row) + '\n')
    },
    delete(s, k) {
      if (memory.delete(key(s, k))) appendFileSync(file, JSON.stringify({ op: 'delete', s, k }) + '\n')
    },
  }
  registry.set(scope, previous)
  expect(paidSteps(dir)).toBe(previous)
  return previous
}

it.each([false, true])('blocks a second approval after a peer claim, even with cached compaction (%s)', compact => {
  const peer = openPaidStepsFile(dir)
  const previous = cachedWriter(() => peer.add('chat', 'contested'), compact)
  expect(reservePaidStep(previous, 'chat', 'contested')).toBe(false)
  expect(paidStepState(previous, 'chat', 'contested')).toBe('marked')
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'contested')).toBe('marked')
  expect(reservePaidStep(openPaidStepsFile(dir), 'other', 'fresh')).toBe(true)
})

it('can prove its own append after another window records a different step', () => {
  const peer = openPaidStepsFile(dir)
  const previous = cachedWriter(() => peer.add('other', 'paid'))
  expect(reservePaidStep(previous, 'chat', 'new')).toBe(true)
  const next = openPaidStepsFile(dir)
  expect(paidStepState(next, 'chat', 'new')).toBe('marked')
  expect(paidStepState(next, 'other', 'paid')).toBe('marked')
})

it('will not let stale memory compact away the only checkpointed record in a different session', () => {
  const previous = cachedWriter(() => {}, true)
  const peer = openPaidStepsFile(dir)
  peer.add('other', 'already-paid')
  const before = readFileSync(file)
  expect(reservePaidStep(previous, 'chat', 'new')).toBe(false)
  expect(readFileSync(file)).toEqual(before)
  expect(paidStepState(openPaidStepsFile(dir), 'other', 'already-paid')).toBe('marked')
})

it('rejects two uncheckpointed legacy adds for the same operation', () => {
  const previous = cachedWriter(() => appendFileSync(file, '{"op":"add","s":"chat","k":"contested"}\n'))
  expect(reservePaidStep(previous, 'chat', 'contested')).toBe(false)
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'contested')).toBe('marked')
})

it.each(['legacy', 'current'])('rechecks the cache after a %s peer write, not every claim', peer => {
  const previous = cachedWriter()
  for (let i = 0; i < 20; i++) expect(reservePaidStep(previous, 'chat', 'turn-' + i)).toBe(true)
  const check = vi.spyOn(previous, 'has')
  expect(reservePaidStep(previous, 'chat', 'own')).toBe(true)
  expect(check.mock.calls.length).toBeLessThan(5)
  if (peer === 'legacy') appendFileSync(file, '{"op":"add","s":"other","k":"earlier"}\n')
  else openPaidStepsFile(dir).add('other', 'recent')
  const before = readFileSync(file)
  expect(reservePaidStep(previous, 'chat', 'missing-peer')).toBe(false)
  expect(readFileSync(file)).toEqual(before)
})

it('clears the inherited memory only after a confirmed cancellation and allows the next attempt', () => {
  const previous = cachedWriter()
  expect(reservePaidStep(previous, 'other', 'paid')).toBe(true)
  expect(reservePaidStep(previous, 'chat', 'declined')).toBe(true)
  cancelPaidStep(previous, 'chat', 'declined')
  expect(previous.has('chat', 'declined')).toBe(false)
  expect(paidStepState(previous, 'chat', 'declined')).toBe('clear')
  expect(reservePaidStep(previous, 'chat', 'declined')).toBe(true)
  expect(paidStepState(openPaidStepsFile(dir), 'other', 'paid')).toBe('marked')
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'declined')).toBe('marked')
})

it('keeps a payment that arrives while a rejected request is being retired', () => {
  const previous = cachedWriter()
  expect(reservePaidStep(previous, 'chat', 'one')).toBe(true)
  const oldHas = previous.has
  let active = true
  previous.has = (s, k) => {
    if (active && !openPaidStepsFile(dir).has(s, k)) {
      active = false
      openPaidStepsFile(dir).add(s, k)
    }
    return oldHas(s, k)
  }
  cancelPaidStep(previous, 'chat', 'one')
  if (active) openPaidStepsFile(dir).add('chat', 'one')
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'one')).toBe('marked')
})

it('reuses a checkpoint-aware ledger across reloads without a second append', async () => {
  const first = paidSteps(dir)
  first.add('earlier', 'charged')
  vi.resetModules()
  const reload = await import('../../../subscription/paid-steps.ts')
  const second = reload.paidSteps(dir)
  expect(second).toBe(first)
  expect(reload.reservePaidStep(second, 'same', 'new')).toBe(true)
  expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2)
  expect(reload.paidStepState(second, 'earlier', 'charged')).toBe('marked')
  reload.cancelPaidStep(second, 'same', 'new')
  expect(paidStepState(first, 'same', 'new')).toBe('clear')
})
