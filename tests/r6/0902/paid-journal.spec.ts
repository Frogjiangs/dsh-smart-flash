import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openPaidStepsFile, paidStepState, paidSteps, type PaidSteps } from '../../../subscription/paid-steps.ts'

const date = new Date(2026, 11, 20, 12), now = date.getTime()
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-ledger-'))
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })
const path = (name: string) => join(root, name)
const text = (name: string) => readFileSync(path(name), 'utf8')
const paid = 'paid-steps.jsonl'

it('distinguishes an unknown payment journal from a mark without changing the conservative has() result', () => {
  const paidFile = path(paid)
  const record = '{"op":"add","s":"owner","k":"first"}\n'
  const future = record + '{"op":"hold","s":"other","k":"future","v":2}\r\n'
  const ledger = openPaidStepsFile(root)
  expect(paidStepState(ledger, 'owner', 'first')).toBe('clear')
  writeFileSync(paidFile, record)
  expect(paidStepState(ledger, 'owner', 'first')).toBe('marked')
  expect(paidStepState(ledger, 'owner', '')).toBe('marked')
  expect(paidStepState(ledger, 'other', 'fresh')).toBe('clear')
  writeFileSync(paidFile, future)
  expect(paidStepState(ledger, 'other', 'fresh')).toBe('unknown')
  expect(ledger.has('other', 'fresh')).toBe(true)
  expect(() => ledger.add('other', 'fresh')).toThrow()
  ledger.delete?.('owner', 'first')
  expect(text(paid)).toBe(future)
  writeFileSync(paidFile, record)
  expect(paidStepState(ledger, 'owner', 'first')).toBe('marked')
  expect(paidStepState(ledger, 'other', 'fresh')).toBe('clear')
})


it('paid journal replays del, delete and undated adds, and compacts only live marks after a torn tail', () => {
  const op = (op: string, k: string) => JSON.stringify({ op, k, s: 'session' })
  writeFileSync(path(paid), [op('add','a'), op('add','b'), op('del','b'), op('add','c'), op('delete','c'), '{'].join('\n'))
  const marks = openPaidStepsFile(root)
  expect(['a','b','c',''].map(k => marks.has('session', k))).toEqual([true,false,false,true])
  marks.add('session', 'd')
  expect(text(paid).trim().split('\n').map(s => JSON.parse(s))).toEqual([
    { op: 'add', s: 'session', k: 'a' }, { op: 'add', s: 'session', k: 'd', at: now },
  ])
  openPaidStepsFile(root).delete!('session', 'a')
  expect(JSON.parse(text(paid).trim().split('\n').at(-1)!)).toEqual({ op: 'delete', s: 'session', k: 'a', at: now })
  expect(['a','d'].map(k => openPaidStepsFile(root).has('session', k))).toEqual([false, true])
})

it.each(['unreadable', 'versioned', 'unknown op'])('paid journal fails closed with %s state and never restores a backup cancellation', mode => {
  writeFileSync(path(paid + '.bak'), '{"op":"delete","s":"s","k":"k"}\n')
  const newer = mode === 'versioned' ? '{"version":2,"data":["s","k"]}' : '{"op":"reserve","s":"s","k":"k"}'
  if (mode === 'unreadable') mkdirSync(path(paid))
  else writeFileSync(path(paid), newer)
  const marks = openPaidStepsFile(root)
  expect.soft(marks.has('s', 'k')).toBe(true)
  expect.soft(() => marks.add('s', 'k')).toThrow()
  if (mode !== 'unreadable') expect(text(paid)).toBe(newer)
})

it('distinguishes an earlier adapter blocking on an unreadable journal from a recorded payment after hot reload', () => {
  // Simulate an older adapter that exposed only has/add/delete. Keep the existing shared object and its guard.
  const live = paidSteps(root)
  const shared: Map<string, PaidSteps> = Reflect.get(globalThis, Symbol.for('smart-flash/paid-steps/1'))
  const entry = [...shared].find(([, store]) => store === live)
  if (!entry) throw Error('Expected the process-wide journal')
  const [key] = entry
  const unknown = '{"op":"reserve","version":2}\n'
  const old: PaidSteps = { has: live.has, add: live.add, delete: live.delete! }
  shared.set(key, old)
  try {
    writeFileSync(path(paid), unknown)
    const next = paidSteps(root)
    expect(next).toBe(old)
    expect(next.has('chat', '1')).toBe(true)
    expect(paidStepState(next, 'chat', '1')).toBe('unknown')
    expect(text(paid)).toBe(unknown)
    writeFileSync(path(paid), '{"op":"add","s":"chat","k":"1"}\n')
    expect(paidStepState(next, 'chat', '1')).toBe('marked')
    expect(paidStepState(next, 'chat', '2')).toBe('clear')
    old.has = () => true
    expect(paidStepState(next, 'chat', '2')).toBe('unknown')
  } finally { shared.set(key, live) }
})

// Use the installed adapter's process-wide entry, with a second Node process sharing the same directory.
function peer(code: string) {
  return execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { paidSteps } from './subscription/paid-steps.ts'; const ledger = paidSteps(process.argv[1]); " + code, root],
  { encoding: 'utf8', timeout: 15_000 }).trim()
}
it.each(['torn', 'threshold'])('cross-process compaction preserves peer charges and cancellations (%s)', mode => {
  const before = '{"op":"add","s":"old","k":"k"}\n'
  writeFileSync(path(paid), mode === 'torn' ? before + '{"op":' : before.repeat(4097))
  const a = paidSteps(root)
  expect(a.has('old', 'k')).toBe(true)
  peer("ledger.add('B','step7'); ledger.delete('old','k')")
  a.add('A', 'step1')
  expect(peer("console.log([ledger.has('A','step1'), ledger.has('B','step7'), ledger.has('old','k')].join(','))"))
    .toBe('true,true,false')
  expect(a.has('B', 'step7')).toBe(true)
  expect(a.has('old', 'k')).toBe(false)
})

it('two open adapters cannot both acquire the same paid step after simultaneous negative checks', () => {
  const a = paidSteps(root), b = openPaidStepsFile(root)
  expect(a.has('s', 'one') || b.has('s', 'one')).toBe(false)
  b.add('s', 'one')
  expect.soft(() => a.add('s', 'one')).toThrow()
  expect.soft(() => a.add('s', '')).toThrow()
  expect(a.has('s', 'one')).toBe(true)
  expect(text(paid).trim().split('\n')).toHaveLength(1)
})

it.each([
  '{"op":"reserve","s":"s","k":"k"}', '{"kind":"reserve","s":"s","k":"k"}',
  '{"op":"add","session":"s","step":"k"}', '[{"op":"add","s":"s","k":"k"}]', 'null', '42',
])('a live journal cannot compact away an unrecognized complete record %s', raw => {
  writeFileSync(path(paid), '{"op":\n')
  const a = paidSteps(root)
  expect(a.has('s', 'k')).toBe(false)
  appendFileSync(path(paid), raw + '\n')
  const before = text(paid)
  expect.soft(a.has('s', 'k')).toBe(true)
  expect.soft(() => a.add('other', 'new')).toThrow()
  expect.soft(text(paid)).toBe(before)
  expect(openPaidStepsFile(root).has('s', 'k')).toBe(true)
})

it('a busy peer lock prevents both mutation and compaction, then releases on close', () => {
  const prior = '{"op":"add","s":"s","k":"old"}\n{'
  writeFileSync(path(paid), prior)
  const lock = new DatabaseSync(path(paid + '.lock'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    const output = peer("try { ledger.add('s','new') } catch { console.log('refused') }")
    expect(output).toBe('refused')
    expect(text(paid)).toBe(prior)
  } finally { lock.close() }
  peer("ledger.add('s','new')")
  const restarted = openPaidStepsFile(root)
  expect(restarted.has('s', 'new')).toBe(true)
  expect(restarted.has('s', 'old')).toBe(true)
})

it('a threshold reached by the peer is compacted only after its last append has been read', () => {
  const repeated = '{"op":"add","s":"s","k":"old"}\n'
  writeFileSync(path(paid), repeated)
  const writer = paidSteps(root)
  expect(writer.has('s','old')).toBe(true)
  appendFileSync(path(paid), repeated.repeat(4096) + '{"op":"add","s":"peer","k":"late"}\n')
  writer.add('s', 'next')
  expect(text(paid).trim().split('\n')).toHaveLength(3)
  expect(openPaidStepsFile(root).has('peer', 'late')).toBe(true)
})
