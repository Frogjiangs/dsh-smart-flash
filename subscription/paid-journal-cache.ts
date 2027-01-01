/** Incremental in-memory index, O(1) sessionCounts, Hash.copy() digest tracking, and same-inode O(K)
 * tail-sync for paid-steps.jsonl. Preserves 100% byte-level compatibility with 0.9.15/0.9.16 JSONL
 * and single-table 4-column paid_checkpoint (user_version=0). */
import { randomBytes, type Hash } from 'node:crypto'
import {
  closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, statSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import { dirname } from 'node:path'
import { withJournalLock, writeDurableFile } from './files.ts'
import {
  buildMarkHasher, commitCheckpoint, createMarkHasher, feedMark, finishMarkHasher, inspectCheckpoint,
  matchesCheckpoint, readCheckpoint, sameCheckpoint, type Checkpoint, type Marks,
} from './paid-checkpoint.ts'
import { ensurePrivateFile } from './posix-perms.mjs'

let lastCompactStamp = 0

export const MAX_TAIL_SYNC_BYTES = 512 * 1024

export interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly ctimeNs: bigint
  readonly mtimeNs: bigint
}

export interface UndoAddSnapshot {
  readonly key: string
  readonly prevHasher: Hash
}

export interface LedgerCache {
  marks: Marks
  sessionCounts: Map<string, number>
  ops: number
  maxAt: number
  dirty: boolean
  offset: number
  bomBytes: number
  fileId: FileIdentity | undefined
  checkpoint: Checkpoint | undefined
  seen: string
  hasher: Hash
  undoAdd?: UndoAddSnapshot
}

export interface ParsedJournal {
  marks: Marks
  sessionCounts: Map<string, number>
  ops: number
  maxAt: number
  dirty: boolean
  hasher: Hash
}

export const stepRecordId = (sessionId: string, step: string): string => `${sessionId}\u0000${step}`

export function incSession(counts: Map<string, number>, sessionId: string): void {
  counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
}

export function decSession(counts: Map<string, number>, sessionId: string): void {
  const next = (counts.get(sessionId) ?? 0) - 1
  if (next > 0) counts.set(sessionId, next)
  else counts.delete(sessionId)
}

export function markedIn(marks: Marks, sessionCounts: ReadonlyMap<string, number>, sessionId: string, step: string): boolean {
  if (step !== '') return marks.has(stepRecordId(sessionId, step))
  return (sessionCounts.get(sessionId) ?? 0) > 0
}

export function toFileIdentity(stat: BigIntStats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, ctimeNs: stat.ctimeNs, mtimeNs: stat.mtimeNs }
}

export function sameFileIdentity(stat: BigIntStats | undefined, cached: FileIdentity | undefined): boolean {
  if (!stat && !cached) return true
  if (!stat || !cached) return false
  return stat.dev === cached.dev && stat.ino === cached.ino && stat.size === cached.size
    && stat.ctimeNs === cached.ctimeNs && stat.mtimeNs === cached.mtimeNs
}

function statPart(stat: BigIntStats | undefined): string {
  return stat ? [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') : ''
}

export function fileStamp(file: string): string {
  return statPart(statSync(file, { bigint: true, throwIfNoEntry: false }))
}

export function journalStamp(file: string): string {
  return fileStamp(file) + ',' + fileStamp(file + '.lock')
}

export function journalStampFromStat(stat: BigIntStats | undefined, lockFile: string): string {
  return statPart(stat) + ',' + fileStamp(lockFile)
}

export function readJournalText(file: string): string {
  try { return readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return ''
    throw err
  }
}

export function readJournalBuffer(file: string): { buf: Buffer; exists: boolean } {
  try { return { buf: readFileSync(file), exists: true } } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { buf: Buffer.alloc(0), exists: false }
    throw err
  }
}

interface ValidRow {
  op: 'add' | 'delete'
  s: string
  k: string
  at: number | undefined
}

function parseRow(parsed: unknown): ValidRow | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as { op?: unknown; s?: unknown; k?: unknown; at?: unknown }
  if (typeof rec.s !== 'string' || typeof rec.k !== 'string' || rec.s.includes('\0') || rec.k.includes('\0')
    || (rec.at !== undefined && !Number.isSafeInteger(rec.at))
    || Object.keys(rec).some(key => key !== 'op' && key !== 's' && key !== 'k' && key !== 'at')) return undefined
  if (rec.op === 'add') return { op: 'add', s: rec.s, k: rec.k, at: rec.at as number | undefined }
  if (rec.op === 'delete' || rec.op === 'del') return { op: 'delete', s: rec.s, k: rec.k, at: rec.at as number | undefined }
  return undefined
}

export function parseJournal(raw: string, check?: Checkpoint): ParsedJournal | undefined {
  const marks: Marks = new Map()
  const sessionCounts = new Map<string, number>()
  let ops = 0
  let maxAt = 0
  let dirty = raw.includes('\0') || (raw.length > 0 && !raw.endsWith('\n'))
  let witnessed = !check?.active
  let hasher = createMarkHasher()
  let hasherValid = true

  function apply(parsed: unknown): boolean {
    const row = parseRow(parsed)
    if (!row) return false
    const key = stepRecordId(row.s, row.k)
    if (row.at !== undefined && row.at > maxAt) maxAt = row.at
    if (row.op === 'add') {
      const existed = marks.has(key)
      marks.set(key, row.at)
      if (!existed) {
        incSession(sessionCounts, row.s)
        if (hasherValid) feedMark(hasher, key)
      }
    } else if (marks.delete(key)) {
      decSession(sessionCounts, row.s)
      hasherValid = false
    }
    ops++
    // Older writers can append legitimate cancellations without updating our checkpoint.
    if (check && ops === check.ops && marks.size === check.active) {
      witnessed = hasherValid ? finishMarkHasher(hasher) === check.digest : matchesCheckpoint(check, marks)
    }
    return true
  }

  // Parse a whole line first. A valid future object (including one containing an add)
  // must never be mistaken for a torn legacy frame and compacted away.
  for (const line of raw.split(/[\n\0]+/)) {
    if (!line) continue
    try {
      if (!apply(JSON.parse(line))) return undefined
    } catch {
      dirty = true
      // Older builds glued complete adds to torn rows. Never infer a cancellation.
      for (const part of line.split(/(?=\{"op":"add",)/)) {
        try { if (!apply(JSON.parse(part))) return undefined } catch { /* incomplete fragment */ }
      }
    }
  }
  // A legacy compactor can also replace the whole log with the active adds in order.
  if (!witnessed && check) {
    const ok = hasherValid && marks.size === check.active
      ? finishMarkHasher(hasher) === check.digest
      : matchesCheckpoint(check, marks)
    if (!ok) return undefined
  }
  if (!hasherValid) hasher = buildMarkHasher(marks)
  return { marks, sessionCounts, ops, maxAt, dirty, hasher }
}

export function buildCacheFromBuffer(
  buf: Buffer,
  fileStat: BigIntStats | undefined,
  check: Checkpoint | undefined,
  seen: string,
): LedgerCache | undefined {
  if (fileStat && (!fileStat.isFile() || Number(fileStat.size) !== buf.length)) return undefined
  const bomBytes = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0
  const raw = buf.toString('utf8', bomBytes)
  const parsed = parseJournal(raw, check)
  if (!parsed) return undefined
  return {
    marks: parsed.marks,
    sessionCounts: parsed.sessionCounts,
    ops: parsed.ops,
    maxAt: parsed.maxAt,
    dirty: parsed.dirty,
    offset: buf.length,
    bomBytes,
    fileId: fileStat ? toFileIdentity(fileStat) : undefined,
    checkpoint: check,
    seen,
    hasher: parsed.hasher,
  }
}

export interface TailSyncPlan {
  commit(seen: string): void
}

/** Attempt an O(K) same-inode tail-sync without mutating `cache`. Returns a commit handle only
 * after verifying ops, active count, and full SHA-256 digest against SQLite `proof`. */
export function prepareTailSync(
  journal: string,
  cache: LedgerCache,
  stat: BigIntStats | undefined,
  proof: Checkpoint | undefined,
): TailSyncPlan | undefined {
  if (cache.dirty || !cache.fileId || !stat || !stat.isFile()) return undefined
  if (stat.dev !== cache.fileId.dev || stat.ino !== cache.fileId.ino) return undefined
  if (stat.size <= BigInt(cache.offset)) return undefined
  const delta = Number(stat.size) - cache.offset
  if (!Number.isSafeInteger(delta) || delta <= 0 || delta > MAX_TAIL_SYNC_BYTES) return undefined
  // Monotonic checkpoint advance guard: legacy uncheckpointed appends & tampering degrade to full reload.
  if (!proof || !cache.checkpoint || proof.ops <= cache.checkpoint.ops) return undefined

  let buf: Buffer
  let fd: number
  try { fd = openSync(journal, 'r') } catch { return undefined }
  try {
    const fdStat = fstatSync(fd, { bigint: true })
    if (fdStat.dev !== stat.dev || fdStat.ino !== stat.ino || fdStat.size !== stat.size) return undefined
    buf = Buffer.allocUnsafe(delta)
    let got = 0
    while (got < delta) {
      const n = readSync(fd, buf, got, delta - got, cache.offset + got)
      if (n <= 0) return undefined
      got += n
    }
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }

  if (buf.includes(0)) return undefined
  const text = buf.toString('utf8')
  if (text.length === 0 || !text.endsWith('\n') || text.includes('\r')) return undefined

  let nextOps = cache.ops
  let nextMaxAt = cache.maxAt
  let nextActive = cache.marks.size
  const added = new Map<string, { s: string; at: number | undefined }>()
  const updatedAt = new Map<string, number | undefined>()
  const deletedExisting = new Map<string, string>()
  let tentativeHasher = cache.hasher.copy()
  let nextUndo: UndoAddSnapshot | undefined = cache.undoAdd

  for (const line of text.split('\n')) {
    if (!line) continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { return undefined }
    const row = parseRow(parsed)
    if (!row) return undefined
    if (row.at !== undefined && row.at > nextMaxAt) nextMaxAt = row.at
    const key = stepRecordId(row.s, row.k)
    const inBase = cache.marks.has(key) && !deletedExisting.has(key)
    const inAdded = added.has(key)
    if (row.op === 'add') {
      if (inBase) {
        updatedAt.set(key, row.at)
      } else if (inAdded) {
        added.set(key, { s: row.s, at: row.at })
      } else {
        const prevHasher = tentativeHasher.copy()
        feedMark(tentativeHasher, key)
        nextUndo = { key, prevHasher }
        added.set(key, { s: row.s, at: row.at })
        nextActive++
      }
      nextOps++
    } else {
      if (inAdded) {
        if (nextUndo?.key !== key) return undefined
        tentativeHasher = nextUndo.prevHasher.copy()
        nextUndo = undefined
        added.delete(key)
        nextActive--
      } else if (inBase) {
        if (nextUndo?.key !== key || added.size > 0) return undefined
        tentativeHasher = nextUndo.prevHasher.copy()
        nextUndo = undefined
        deletedExisting.set(key, row.s)
        updatedAt.delete(key)
        nextActive--
      }
      nextOps++
    }
  }

  if (nextOps !== proof.ops || nextActive !== proof.active || finishMarkHasher(tentativeHasher) !== proof.digest) {
    return undefined
  }

  const nextFileId = toFileIdentity(stat)
  const nextOffset = Number(stat.size)
  return {
    commit(seen: string) {
      for (const [key, s] of deletedExisting) {
        cache.marks.delete(key)
        decSession(cache.sessionCounts, s)
      }
      for (const [key, at] of updatedAt) cache.marks.set(key, at)
      for (const [key, entry] of added) {
        cache.marks.set(key, entry.at)
        incSession(cache.sessionCounts, entry.s)
      }
      cache.ops = nextOps
      cache.maxAt = nextMaxAt
      cache.offset = nextOffset
      cache.fileId = nextFileId
      cache.checkpoint = proof
      cache.hasher = tentativeHasher
      cache.undoAdd = nextUndo
      cache.seen = seen
    },
  }
}

export function appendDurable(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  ensurePrivateFile(file)
  const append = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW
  const fd = openSync(file, process.platform === 'win32' ? 'a' : append, 0o600)
  try {
    writeFileSync(fd, line, 'utf8')
    try { fdatasyncSync(fd) } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // A real I/O failure is not evidence the bytes can still be flushed.
      if (code !== 'ENOSYS' && code !== 'ENOTSUP' && code !== 'EINVAL' && code !== 'EOPNOTSUPP') throw err
      fsyncSync(fd)
    }
  } finally {
    closeSync(fd)
  }
}

/** Whether the journal now is just these marks; if not, the old one stands as it was. */
export function compactJournal(file: string, marks: ReadonlyMap<string, number | undefined>): 'done' | 'busy' | 'failed' {
  const lines: string[] = []
  for (const [mark, at] of marks) {
    const sep = mark.indexOf('\u0000')
    if (sep < 0) continue
    lines.push(JSON.stringify({ op: 'add', s: mark.slice(0, sep), k: mark.slice(sep + 1), at }))
  }
  const payload = lines.length ? `${lines.join('\n')}\n` : ''
  for (let attempt = 0; attempt < 3; attempt++) {
    lastCompactStamp = Math.max(Date.now(), lastCompactStamp + 1)
    const tmp = `${file}.tmp.${process.pid}.${lastCompactStamp}.${randomBytes(6).toString('hex')}`
    let created = false
    try {
      writeDurableFile(tmp, payload)
      created = true
      // The append is already durable. Retry cleanup on a later write, never sleep on a locked journal.
      renameSync(tmp, file)
      return 'done'
    } catch (err) {
      if (created) try { unlinkSync(tmp) } catch { /* the synced append is still in the original journal */ }
      const code = (err as NodeJS.ErrnoException)?.code
      if (!created && code === 'EEXIST' && attempt < 2) continue
      return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? 'busy' : 'failed'
    }
  }
  return 'failed'
}

export function loadFullCache(
  journal: string,
  fileStat: BigIntStats | undefined,
  check: Checkpoint | undefined,
  seen: string,
): LedgerCache | undefined {
  const { buf, exists } = readJournalBuffer(journal)
  const stat = exists ? (fileStat ?? statSync(journal, { bigint: true, throwIfNoEntry: false })) : undefined
  if (exists && (!stat || Number(stat.size) !== buf.length)) return undefined
  return buildCacheFromBuffer(buf, stat, check, seen)
}

export interface LegacyLedgerLike {
  has(sessionId: string, step: string): boolean
  add(sessionId: string, step: string, noWait?: boolean): void
  delete?(sessionId: string, step: string): void
}

export interface InheritedRecord<L extends LegacyLedgerLike = LegacyLedgerLike> {
  file: string
  disk: L
  verified?: { stamp: string; check: Checkpoint }
}

/** Old writers may compact from startup memory. Never let an incomplete cache replace the file. */
export function knowsPayments(ledger: LegacyLedgerLike, marks: Marks): boolean {
  for (const mark of marks.keys()) {
    const split = mark.indexOf('\0')
    if (!ledger.has(mark.slice(0, split), mark.slice(split + 1))) return false
  }
  return true
}

function prepareLegacyJournal(file: string, fallback?: Checkpoint, noWait = false) {
  try {
    const check = inspectCheckpoint(file, noWait ? 'probe' : 'read') ?? fallback
    const raw = readJournalText(file)
    return { raw, check, state: parseJournal(raw, check) }
  } catch { return undefined }
}

/** The inherited writer can take its own lock or simply append from memory.
 * Prove the final add is new relative to the entire journal before it. */
export function reserveInherited(
  previous: InheritedRecord,
  ledger: LegacyLedgerLike,
  isClear: boolean,
  session: string,
  step: string,
  noWait: boolean,
): { readonly ok: true; readonly at?: number } | { readonly ok: false } {
  if (!isClear) return { ok: false }
  const { file, verified } = previous
  const prior = prepareLegacyJournal(file, undefined, noWait)
  if (!prior?.state || markedIn(prior.state.marks, prior.state.sessionCounts, session, step)) return { ok: false }
  const { marks, ops } = prior.state
  let proof = prior.check
  // Only the check of old in-memory entries can be reused. The requested step, current
  // file bytes and SQLite proof are checked on every claim, including after a hot reload.
  const known = verified && verified.stamp === fileStamp(file) && sameCheckpoint(verified.check, proof)
    && verified.check.ops === ops && verified.check.active === marks.size
  if (!known && !knowsPayments(ledger, marks)) return { ok: false }
  if (!withJournalLock(file, db => {
    if (!sameCheckpoint(readCheckpoint(db), proof) || readJournalText(file) !== prior.raw) return false
    // Keep any legacy charges witnessed before a cached writer can compact them.
    if (marks.size && (!proof || ops !== proof.ops || proof.active !== marks.size || !matchesCheckpoint(proof, marks)))
      proof = commitCheckpoint(db, ops, marks)
    return true
  }, noWait, noWait ? 'claim' : 'exclusive')) throw Error('Payment checkpoint busy')

  ledger.add(session, step)
  let addedAt: number | undefined
  const ok = withJournalLock(file, db => {
    const raw = readJournalText(file), key = stepRecordId(session, step)
    if (!raw.endsWith('\n')) return false
    const start = raw.lastIndexOf('\n', raw.length - 2) + 1
    const change = parseJournal(raw.slice(start))
    if (!change || change.dirty || change.ops !== 1 || !change.marks.has(key)) return false
    // A concurrent reservation can survive only in the checkpoint after compaction.
    // The prefix must independently cover that checkpoint and still permit this step.
    const state = parseJournal(raw.slice(0, start), readCheckpoint(db) ?? proof)
    if (!state || markedIn(state.marks, state.sessionCounts, session, step)) return false
    addedAt = change.marks.get(key)
    state.marks.set(key, addedAt)
    const verifiedPrefix = prior.raw.length === start && raw.startsWith(prior.raw)
    const observed = fileStamp(file)
    const check = commitCheckpoint(db, state.ops + 1, state.marks)
    if (verifiedPrefix) previous.verified = { stamp: observed, check }
    else delete previous.verified
    return true
  }, noWait, 'exclusive')
  return ok ? { ok: true, at: addedAt } : { ok: false }
}

export function cleanInheritedCancel(previous: InheritedRecord, ledger: LegacyLedgerLike, sessionId: string, step: string): void {
  withJournalLock(previous.file, db => {
    const check = readCheckpoint(db)
    if (!check) return false
    const state = parseJournal(readJournalText(previous.file), check)
    if (!state || markedIn(state.marks, state.sessionCounts, sessionId, step)) return false
    if (!knowsPayments(ledger, state.marks)) return false
    ledger.delete?.(sessionId, step)
    return true
  }, false, 'exclusive')
}
