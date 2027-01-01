/** R4: 50,000-step O(1) incremental paid ledger index, Hash.copy() digest parity,
 * same-inode O(K) tail-sync, random compact temp suffix, and fail-closed reload. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsSpy = { fullReads: [] as string[], renames: [] as Array<{ from: string; to: string }> }
vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>()
  const readFileSyncWrapped: typeof real.readFileSync = ((...args: Parameters<typeof real.readFileSync>) => {
    const p = args[0]
    if (typeof p === 'string' && p.endsWith('paid-steps.jsonl')) fsSpy.fullReads.push(p)
    return real.readFileSync(...args)
  }) as typeof real.readFileSync
  const renameSyncWrapped: typeof real.renameSync = (from, to) => {
    fsSpy.renames.push({ from: String(from), to: String(to) })
    return real.renameSync(from, to)
  }
  return {
    ...real,
    readFileSync: readFileSyncWrapped,
    renameSync: renameSyncWrapped,
    default: { ...real, readFileSync: readFileSyncWrapped, renameSync: renameSyncWrapped },
  }
})

const {
  PAID_STEPS_FILE,
  cancelPaidStep,
  openPaidStepsFile,
  paidStepState,
  probePaidStep,
  reservePaidStep,
} = await import('../../../subscription/paid-steps.ts')

vi.setConfig({ testTimeout: 60_000 })

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sf-r4-perf-'))
  file = join(dir, PAID_STEPS_FILE)
  fsSpy.fullReads.length = 0
  fsSpy.renames.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

/** Reference 0.9.15/0.9.16 replay and SHA-256 fingerprint for byte-level parity verification. */
function reference0916(journalFile: string) {
  const raw = existsSync(journalFile) ? readFileSync(journalFile, 'utf8').replace(/^\uFEFF/, '') : ''
  const marks = new Map<string, number | undefined>()
  let ops = 0
  for (const line of raw.split(/[\n\0]+/)) {
    if (!line) continue
    const rec = JSON.parse(line) as { op: string; s: string; k: string; at?: number }
    const key = `${rec.s}\u0000${rec.k}`
    if (rec.op === 'add') marks.set(key, rec.at)
    else if (rec.op === 'delete' || rec.op === 'del') marks.delete(key)
    ops++
  }
  const hash = createHash('sha256')
  for (const key of marks.keys()) hash.update(JSON.stringify(key) + '\n')
  return { ops, active: marks.size, digest: hash.digest('hex'), marks }
}

function readSqliteCheckpoint(journalFile: string) {
  const db = new DatabaseSync(journalFile + '.lock', { readOnly: true })
  try {
    const userVersion = db.prepare('PRAGMA user_version').get()?.user_version
    const schema = db.prepare('SELECT type, name FROM sqlite_master').all()
    const row = db.prepare('SELECT * FROM paid_checkpoint WHERE id=1').get() as
      | { id: number; ops: number; active: number; digest: string }
      | undefined
    return { userVersion, schema, row }
  } finally {
    db.close()
  }
}

function seedJournal(targetDir: string, count: number, baseAt = Date.now() - 86_400_000 * 30, bom = false) {
  const journalFile = join(targetDir, PAID_STEPS_FILE)
  const hash = createHash('sha256')
  const lines: string[] = []
  for (let i = 0; i < count; i++) {
    const s = `sess-${i % 200}`
    const k = `step-${i}`
    lines.push(JSON.stringify({ op: 'add', s, k, at: baseAt + i }))
    hash.update(JSON.stringify(`${s}\u0000${k}`) + '\n')
  }
  writeFileSync(journalFile, (bom ? '\uFEFF' : '') + (lines.length ? lines.join('\n') + '\n' : ''))
  const db = new DatabaseSync(journalFile + '.lock')
  try {
    db.exec('CREATE TABLE IF NOT EXISTS paid_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), ops INTEGER NOT NULL, active INTEGER NOT NULL, digest TEXT NOT NULL)')
    db.prepare('INSERT OR REPLACE INTO paid_checkpoint(id,ops,active,digest) VALUES(1,?,?,?)').run(count, count, hash.digest('hex'))
  } finally {
    db.close()
  }
  return journalFile
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

describe('R4: paid ledger 50k O(1) performance & zero full-file reads on warm path', () => {
  it('avoids full-file readFileSync on warm add/probe/state/cancel/tail-sync at 50,000 steps and removes O(N) slope', () => {
    const measure = (n: number) => {
      const d = mkdtempSync(join(tmpdir(), `sf-r4-${n}-`))
      try {
        seedJournal(d, n)
        const ledger = openPaidStepsFile(d)
        const peer = openPaidStepsFile(d)
        // One cold load per handle
        expect(paidStepState(ledger, 'sess-0', 'step-0')).toBe('marked')
        expect(paidStepState(peer, 'sess-0', 'step-0')).toBe('marked')
        fsSpy.fullReads.length = 0

        const addMs: number[] = []
        const probeMs: number[] = []
        const emptyMs: number[] = []
        const cancelMs: number[] = []
        const syncMs: number[] = []

        for (let i = 0; i < 8; i++) {
          const step = `hot-${i}`
          const tp = performance.now()
          expect(probePaidStep(ledger, 'hot-sess', step)).toBe('clear')
          probeMs.push(performance.now() - tp)

          const te = performance.now()
          expect(ledger.has('nonexistent-session', '')).toBe(false)
          expect(ledger.has('sess-0', '')).toBe(true)
          emptyMs.push(performance.now() - te)

          const ta = performance.now()
          expect(reservePaidStep(ledger, 'hot-sess', step)).toBe(true)
          addMs.push(performance.now() - ta)

          const ts = performance.now()
          expect(paidStepState(peer, 'hot-sess', step)).toBe('marked')
          syncMs.push(performance.now() - ts)

          const tc = performance.now()
          cancelPaidStep(ledger, 'hot-sess', step)
          cancelMs.push(performance.now() - tc)

          expect(paidStepState(peer, 'hot-sess', step)).toBe('clear')
        }
        return {
          fullReadsDuringHot: fsSpy.fullReads.length,
          addMed: median(addMs),
          probeMed: median(probeMs),
          emptyMed: median(emptyMs),
          cancelMed: median(cancelMs),
          syncMed: median(syncMs),
        }
      } finally {
        rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
      }
    }

    const r1k = measure(1_000)
    const r10k = measure(10_000)
    const r50k = measure(50_000)

    // Zero full-file readFileSync calls during all warm operations (including peer tail-sync & immediate undo cancel).
    expect(r1k.fullReadsDuringHot).toBe(0)
    expect(r10k.fullReadsDuringHot).toBe(0)
    expect(r50k.fullReadsDuringHot).toBe(0)

    // 50k warm latency must stay O(1) — no linear blowup relative to 1k (tolerates Windows/CI fsync jitter on writes).
    expect(r50k.probeMed).toBeLessThan(Math.max(15, r1k.probeMed * 3))
    expect(r50k.emptyMed).toBeLessThan(2)
    expect(r50k.syncMed).toBeLessThan(Math.max(20, r1k.syncMed * 3))
    expect(r50k.addMed).toBeLessThan(Math.max(25, r1k.addMed * 2.5))
    expect(r50k.cancelMed).toBeLessThan(Math.max(25, r1k.cancelMed * 2.5))
  })
})

describe('R4: 0.9.15/0.9.16 byte-level compatibility, digest parity, and non-eviction', () => {
  it('maintains bit-exact SHA-256 checkpoint parity across adds, tail deletes, historical deletes, peer sync, and compaction', () => {
    const a = openPaidStepsFile(dir)
    const b = openPaidStepsFile(dir)
    const assertParity = () => {
      const ref = reference0916(file)
      const sql = readSqliteCheckpoint(file)
      expect(sql.userVersion).toBe(0)
      expect(sql.schema).toEqual([{ type: 'table', name: 'paid_checkpoint' }])
      expect(sql.row).toEqual({ id: 1, ops: ref.ops, active: ref.active, digest: ref.digest })
      expect(Object.keys(sql.row!)).toHaveLength(4)
      const rawLock = readFileSync(file + '.lock')
      expect(rawLock.includes('parity-sess')).toBe(false)
      expect(rawLock.includes('hist-step')).toBe(false)
    }

    // 1. Sequential adds
    for (let i = 0; i < 15; i++) {
      expect(reservePaidStep(a, 'parity-sess', `hist-step-${i}`)).toBe(true)
    }
    assertParity()

    // 2. Peer tail-sync + immediate add & immediate undo delete (hits undoAdd O(1) path)
    expect(paidStepState(b, 'parity-sess', 'hist-step-14')).toBe('marked')
    expect(reservePaidStep(b, 'parity-sess', 'tail-ephemeral')).toBe(true)
    assertParity()
    cancelPaidStep(b, 'parity-sess', 'tail-ephemeral')
    assertParity()

    // 3. Peer sync sees cancelled ephemeral step
    expect(paidStepState(a, 'parity-sess', 'tail-ephemeral')).toBe('clear')

    // 4. Historical non-tail delete (forces digest rebuild) + subsequent add
    cancelPaidStep(a, 'parity-sess', 'hist-step-3')
    assertParity()
    expect(paidStepState(b, 'parity-sess', 'hist-step-3')).toBe('clear')
    expect(paidStepState(b, 'parity-sess', 'hist-step-4')).toBe('marked')
    expect(reservePaidStep(b, 'parity-sess', 'after-hist-del')).toBe(true)
    assertParity()

    // 5. Empty-step sessionCounts stays accurate after all deletes
    const solo = openPaidStepsFile(dir)
    expect(reservePaidStep(solo, 'solo-session', 'only-one')).toBe(true)
    expect(solo.has('solo-session', '')).toBe(true)
    expect(a.has('solo-session', '')).toBe(true)
    cancelPaidStep(solo, 'solo-session', 'only-one')
    expect(solo.has('solo-session', '')).toBe(false)
    expect(a.has('solo-session', '')).toBe(false)
    assertParity()
  })

  it('never evicts 1-year-old marks across 50,000 entries during 4,096-threshold compaction and uses a 12-hex random temp suffix', () => {
    const oneYearAgo = Date.now() - 365 * 86_400_000
    seedJournal(dir, 50_000, oneYearAgo)

    // Append 2,048 add+del pairs (4,096 extra ops) as legacy rows to cross COMPACT_EVERY on the next write.
    const churn: string[] = []
    for (let i = 0; i < 2_048; i++) {
      churn.push(JSON.stringify({ op: 'add', s: 'churn', k: `c-${i}`, at: oneYearAgo + i }))
      churn.push(JSON.stringify({ op: 'del', s: 'churn', k: `c-${i}`, at: oneYearAgo + i }))
    }
    appendFileSync(file, churn.join('\n') + '\n')

    const ledger = openPaidStepsFile(dir)
    fsSpy.renames.length = 0
    expect(reservePaidStep(ledger, 'fresh-sess', 'trigger-compact')).toBe(true)

    // Verify compactJournal used a 12-hex random suffix: <file>.tmp.<pid>.<stamp>.<12hex>
    const compactRename = fsSpy.renames.find(r => r.to === file)
    expect(compactRename).toBeDefined()
    expect(compactRename!.from).toMatch(/paid-steps\.jsonl\.tmp\.\d+\.\d+\.[0-9a-f]{12}$/)

    // Compaction collapsed the churn lines while preserving EVERY old mark (1st and 50,000th) + the new mark.
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(50_001)

    const fresh = openPaidStepsFile(dir)
    expect(paidStepState(fresh, 'sess-0', 'step-0')).toBe('marked')
    expect(paidStepState(fresh, `sess-${49_999 % 200}`, 'step-49999')).toBe('marked')
    expect(paidStepState(fresh, 'fresh-sess', 'trigger-compact')).toBe('marked')
    expect(paidStepState(fresh, 'churn', 'c-0')).toBe('clear')
    expect(() => reservePaidStep(fresh, 'sess-0', 'step-0')).toThrow()
    expect(() => reservePaidStep(fresh, `sess-${49_999 % 200}`, 'step-49999')).toThrow()

    const ref = reference0916(file)
    expect(readSqliteCheckpoint(file).row).toEqual({ id: 1, ops: 50_001, active: 50_001, digest: ref.digest })
  })

  it('supports UTF-8 BOM journals across cold load, warm write, and peer tail-sync', () => {
    seedJournal(dir, 20, Date.now() - 10_000, true)
    const a = openPaidStepsFile(dir)
    const b = openPaidStepsFile(dir)
    expect(paidStepState(a, 'sess-0', 'step-0')).toBe('marked')
    expect(paidStepState(b, 'sess-0', 'step-0')).toBe('marked')
    fsSpy.fullReads.length = 0
    expect(reservePaidStep(a, 'bom-sess', 'bom-step')).toBe(true)
    expect(paidStepState(b, 'bom-sess', 'bom-step')).toBe('marked')
    expect(fsSpy.fullReads.length).toBe(0)
    const ref = reference0916(file)
    expect(readSqliteCheckpoint(file).row?.digest).toBe(ref.digest)
  })
})

describe('R4: warm-cache tampering, legacy append, cross-process sync, and commit failure recovery', () => {
  it('syncs cross-process writes in O(K) via tail-sync on a 10,000-step journal', () => {
    seedJournal(dir, 10_000)
    const parent = openPaidStepsFile(dir)
    expect(paidStepState(parent, 'sess-0', 'step-0')).toBe('marked')
    fsSpy.fullReads.length = 0

    const code = "import { openPaidStepsFile } from './subscription/paid-steps.ts'; " +
      "openPaidStepsFile(process.argv[1]).add('child-proc', 'child-step-1')"
    execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, dir], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    })

    expect(paidStepState(parent, 'child-proc', 'child-step-1')).toBe('marked')
    expect(parent.has('child-proc', '')).toBe(true)
    expect(fsSpy.fullReads.length).toBe(0)
    expect(() => reservePaidStep(parent, 'child-proc', 'child-step-1')).toThrow()
  })

  it('degrades from warm cache to fail-closed unknown on truncation, same-length replacement, and future ops', () => {
    const ledger = openPaidStepsFile(dir)
    ledger.add('warm', 's1')
    ledger.add('warm', 's2')
    const full = readFileSync(file)

    // 1. External truncation
    writeFileSync(file, full.subarray(0, full.length - 8))
    expect(paidStepState(ledger, 'warm', 's1')).toBe('unknown')
    expect(() => ledger.add('warm', 's3')).toThrow()

    // Restore and verify recovery
    writeFileSync(file, full)
    expect(paidStepState(ledger, 'warm', 's2')).toBe('marked')
    expect(paidStepState(ledger, 'warm', 's3')).toBe('clear')

    // 2. External same-length replacement (new inode via rename + write)
    renameSync(file, file + '.orig')
    writeFileSync(file, full.toString('utf8').replace('"s2"', '"x2"'))
    expect(paidStepState(ledger, 'warm', 's2')).toBe('unknown')
    expect(() => ledger.add('warm', 's3')).toThrow()

    // Restore
    renameSync(file + '.orig', file)
    expect(paidStepState(ledger, 'warm', 's2')).toBe('marked')

    // 3. External legacy uncheckpointed append (0.9.10 writer)
    appendFileSync(file, '{"op":"add","s":"legacy","k":"l1"}\n')
    expect(paidStepState(ledger, 'legacy', 'l1')).toBe('marked')
    expect(paidStepState(ledger, 'warm', 's3')).toBe('clear')

    // 4. External unknown future op (even with forged higher checkpoint ops) -> fail-closed unknown
    const beforeFuture = readFileSync(file)
    appendFileSync(file, '{"op":"future_v2","s":"warm","k":"f1"}\n')
    const db = new DatabaseSync(file + '.lock')
    try {
      db.prepare('UPDATE paid_checkpoint SET ops = ops + 10 WHERE id=1').run()
    } finally {
      db.close()
    }
    const withFuture = readFileSync(file)
    expect(paidStepState(ledger, 'warm', 's3')).toBe('unknown')
    expect(() => ledger.add('warm', 's3')).toThrow()
    expect(readFileSync(file)).toEqual(withFuture)
    expect(beforeFuture.length).toBeLessThan(withFuture.length)
  })

  it('invalidates warm cache and reconciles cleanly if SQLite checkpoint commit throws after JSONL append', () => {
    const ledger = openPaidStepsFile(dir)
    ledger.add('commit-err', 'first')
    expect(paidStepState(ledger, 'commit-err', 'first')).toBe('marked')

    // Force the next SQLite COMMIT inside commitCheckpointDigest to throw.
    const origExec = DatabaseSync.prototype.exec
    let tripped = false
    DatabaseSync.prototype.exec = function (sql: string) {
      if (!tripped && sql === 'COMMIT') {
        tripped = true
        throw Object.assign(new Error('synthetic disk full on COMMIT'), { errcode: 13 })
      }
      return origExec.call(this, sql)
    }
    try {
      expect(() => ledger.add('commit-err', 'second')).toThrow()
    } finally {
      DatabaseSync.prototype.exec = origExec
    }
    expect(tripped).toBe(true)

    // JSONL now contains 'second' (appended before COMMIT threw) while SQLite checkpoint stayed at ops=1.
    // Because warm cache was invalidated, the next read reloads from disk and observes 'second' as marked!
    expect(paidStepState(ledger, 'commit-err', 'second')).toBe('marked')
    expect(paidStepState(openPaidStepsFile(dir), 'commit-err', 'second')).toBe('marked')
    // And a fresh step can still be committed cleanly without losing 'first' or 'second'.
    expect(reservePaidStep(ledger, 'commit-err', 'third')).toBe(true)
    const verify = openPaidStepsFile(dir)
    expect(paidStepState(verify, 'commit-err', 'first')).toBe('marked')
    expect(paidStepState(verify, 'commit-err', 'second')).toBe('marked')
    expect(paidStepState(verify, 'commit-err', 'third')).toBe('marked')
  })
})
