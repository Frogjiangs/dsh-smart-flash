import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOG_DIR, localDay, localStamp, logFileOf } from '../../../subscription/run-log.ts'
import { createSavings } from '../../../subscription/savings.ts'

type Stats = ReturnType<typeof createSavings>
const start = new Date(2026, 5, 3, 12).getTime()
const opened: Stats[] = []
let root: string, file: string
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(start)
  root = mkdtempSync(join(tmpdir(), 'sf-import-'))
  file = join(root, 'savings.v1.json')
})
afterEach(() => {
  for (const s of opened.splice(0)) s.dispose()
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})
const accounts = () => [{ id: 'go-1', route: 'go', group: 'one', label: 'Unused', key: 'test' }]
async function* empty() {}
function open(reader: Parameters<typeof createSavings>[3] = empty) {
  const s = createSavings(root, undefined, accounts, reader)
  opened.push(s)
  return s
}
const seen = (s: Stats) => s.view().savings?.month[0]?.read
function log(at: number, read: number) {
  mkdirSync(join(root, LOG_DIR), { recursive: true })
  const row = { k: 'req', t: localStamp(at), route: 'go', ep: 'go-1', res: 'ok', in: 100 + read, cr: read, out: 5 }
  appendFileSync(join(root, LOG_DIR, logFileOf(localDay(at))), JSON.stringify(row) + '\n')
}
function answer(s: Stats, read = 800) {
  s.settle('go', 'one', { state: 'ok', usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: read } }, false)
  log(Date.now(), read)
}
async function reopened() {
  const c = open()
  await c.ready
  return c
}

it.each(['empty', 'scanning', 'with history'])('a second DSH cannot import a live answer before the first minute flush (%s)', async mode => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const old = mode === 'with history' ? 250 : 0
  if (old) log(start - 500, old)
  const a = open(mode === 'empty' ? empty : async function* () { await gate })
  if (mode === 'empty') await a.ready
  vi.setSystemTime(start + 10)
  answer(a)
  vi.setSystemTime(start + 100)
  const b = await reopened()
  release()
  await a.ready
  expect(seen(a)).toBe(800 + old)
  expect(seen(b)).toBe(800 + old)
  b.dispose()
  a.dispose()
  expect(seen(await reopened())).toBe(800 + old)
})

it('does not conflate two independent identical requests while import is pending', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const a = open(async function* () { await gate })
  vi.setSystemTime(start + 10)
  answer(a)
  vi.setSystemTime(start + 50)
  const b = await reopened()
  answer(b)
  release()
  await a.ready
  a.dispose()
  b.dispose()
  expect(seen(await reopened())).toBe(1600)
})

it.each(['directory','other file'])('announces an occupied lock path (%s), preserves its content and retries without double import', async kind => {
  const path = file + '.lock'
  if (kind === 'directory') mkdirSync(path)
  else writeFileSync(path, 'foreign', { mode: 0o644 })
  const mode = statSync(path).mode
  log(start - 20, 50)
  const a = await reopened()
  expect(a.view().savings).toMatchObject({ unsaved: 'lock' })
  vi.setSystemTime(start + 30)
  answer(a)
  vi.advanceTimersByTime(60_000)
  expect(seen(a)).toBe(800)
  expect(existsSync(file)).toBe(false)
  expect(statSync(path).mode).toBe(mode)
  if (kind === 'other file') expect(readFileSync(path,'utf8')).toBe('foreign')
  rmSync(path,{recursive:true})
  await vi.advanceTimersByTimeAsync(60_000)
  await vi.waitFor(() => expect(seen(a)).toBe(850))
  expect(a.view().savings).not.toHaveProperty('unsaved')
  a.dispose()
  expect(seen(await reopened())).toBe(850)
})

it('holds the import off disk until a failed state replacement recovers, preserving the live delta', async () => {
  mkdirSync(file)
  log(start - 20, 50)
  const a = await reopened()
  expect(a.view().savings).toMatchObject({ unsaved: 'write', month: [] })
  vi.setSystemTime(start + 10)
  answer(a)
  expect(seen(a)).toBe(800)
  expect(statSync(file).isDirectory()).toBe(true)
  rmSync(file, { recursive: true })
  await vi.advanceTimersByTimeAsync(5000)
  await vi.waitFor(() => expect(seen(a)).toBe(850))
  expect(a.view().savings).not.toHaveProperty('unsaved')
  a.dispose()
  expect(seen(await reopened())).toBe(850)
})

it('dismisses an import warning as soon as another window durably completes the same import', async () => {
  log(start - 20, 50)
  const path = file + '.lock'
  mkdirSync(path)
  const a = await reopened()
  expect(a.view().savings?.unsaved).toBe('lock')
  rmSync(path, { recursive: true })
  expect(seen(await reopened())).toBe(50)
  expect(seen(a)).toBe(50)
  expect(a.view().savings).not.toHaveProperty('unsaved')
})

it.each(['logged', 'queued', 'same again'])('keeps the first live delta across a lock failure and a peer import (%s)', async mode => {
  const path = file + '.lock'
  mkdirSync(path)
  log(start - 20, 50)
  const a = await reopened()
  vi.setSystemTime(start + 10)
  if (mode === 'queued') {
    a.settle('go', 'one', { state: 'ok', usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 800 } }, false)
  } else answer(a)
  expect(seen(a)).toBe(800)
  expect(a.view().savings?.unsaved).toBe('lock')
  expect(readdirSync(root).filter(name => name.startsWith('savings-pending-'))).toHaveLength(1)
  rmSync(path, { recursive: true })
  vi.setSystemTime(start + 30)
  const b = await reopened()
  expect(seen(b)).toBe(50)
  expect(seen(a)).toBe(850)
  expect(a.view().savings?.unsaved).toBe('lock')
  if (mode === 'queued') log(start + 10, 800)
  if (mode === 'same again') answer(b)
  a.dispose()
  b.dispose()
  expect(readdirSync(root).filter(name => name.startsWith('savings-pending-'))).toEqual([])
  expect(seen(await reopened())).toBe(mode === 'same again' ? 1650 : 850)
})

it('keeps unrelated items and ignores a stale marker with no live writer', async () => {
  const stale = join(root, `savings-pending-${start - 100}-0-Abc123`)
  const fileLike = join(root, `savings-pending-${start - 100}-${process.pid}-Abc123`)
  mkdirSync(stale)
  writeFileSync(fileLike, 'unrelated')
  log(start - 50, 300)
  expect(seen(await reopened())).toBe(300)
  expect(existsSync(stale)).toBe(true)
  expect(readFileSync(fileLike, 'utf8')).toBe('unrelated')
})
