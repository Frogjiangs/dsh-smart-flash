/** The existing SQLite writer lock holds two counts and a digest of active marks.
 * A shortened journal does not prove that a provider declined a request.
 * Keep session and step identifiers in the original JSONL only. */
import { createHash, type Hash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { verifyPrivateSqliteFiles } from './posix-perms.mjs'

export type Marks = Map<string, number | undefined>
export interface Checkpoint { ops: number; active: number; digest: string }

export function createMarkHasher(): Hash {
  return createHash('sha256')
}

export function feedMark(hasher: Hash, key: string): void {
  hasher.update(JSON.stringify(key) + '\n')
}

export function finishMarkHasher(hasher: Hash): string {
  return hasher.copy().digest('hex')
}

export function buildMarkHasher(marks: Marks, omitKey?: string): Hash {
  const hash = createMarkHasher()
  for (const key of marks.keys()) if (key !== omitKey) feedMark(hash, key)
  return hash
}

function fingerprint(marks: Marks, count: number): string {
  const hash = createMarkHasher()
  // Legacy compaction can omit timestamps. Only the session and step govern admission.
  for (const key of marks.keys()) {
    if (count-- <= 0) break
    feedMark(hash, key)
  }
  return hash.digest('hex')
}

export function sameCheckpoint(a?: Checkpoint, b?: Checkpoint): boolean {
  return a?.ops === b?.ops && a?.active === b?.active && a?.digest === b?.digest
}

export function matchesCheckpoint(check: Checkpoint, marks: Marks): boolean {
  return marks.size >= check.active && fingerprint(marks, check.active) === check.digest
}

export function readCheckpoint(db: DatabaseSync): Checkpoint | undefined {
  const schema = db.prepare('SELECT type, name FROM sqlite_master LIMIT 2').all()
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 0 ||
      (schema.length > 0 && (schema.length !== 1 || schema[0]?.type !== 'table' || schema[0].name !== 'paid_checkpoint'))) {
    throw Error('Unsupported payment checkpoint')
  }
  if (!schema.length) return // Older locks were empty SQLite files.
  const row = db.prepare('SELECT * FROM paid_checkpoint WHERE id=1').get()
  if (!row || Object.keys(row).length !== 4 || typeof row.ops !== 'number' || !Number.isSafeInteger(row.ops) || typeof row.active !== 'number'
      || !Number.isSafeInteger(row.active) || row.active < 0 || row.ops < row.active
      || typeof row.digest !== 'string' || !/^[0-9a-f]{64}$/.test(row.digest)) throw Error('Unreadable payment checkpoint')
  return { ops: row.ops, active: row.active, digest: row.digest }
}

const SQLITE_READONLY_ROLLBACK = 776

export type CheckpointAccess = 'read' | 'probe' | 'reserve'

function readAndClose(db: DatabaseSync, access: CheckpointAccess): Checkpoint | undefined {
  try {
    db.exec(access === 'read' ? 'PRAGMA busy_timeout=20' : 'PRAGMA busy_timeout=0')
    // A concurrent reader can allow a SELECT but prevent a durable payment.
    // The probe writes nothing. Closing the connection drops the lock before admission.
    if (access === 'reserve') db.exec('BEGIN EXCLUSIVE')
    return readCheckpoint(db)
  } finally { db.close() }
}

export function checkpointBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode
  return typeof code === 'number' && (code & 255) === 5 // SQLITE_BUSY and its extended codes
}

type LockIdentity = { dev: bigint; ino: bigint }
export interface PendingRead { lock?: LockIdentity & { empty: boolean } }

/** A read on a fresh installation creates neither a file nor an empty database. */
export function inspectCheckpoint(file: string, access: CheckpointAccess = 'read', pending?: PendingRead): Checkpoint | undefined {
  const path = file + '.lock'
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  // An earlier attempt saw a live SQLite writer. A missing, emptied or replaced
  // lock while we wait cannot turn that observation into an unused installation.
  const lock = pending?.lock
  if (lock && (!stat || !stat.size && !lock.empty || stat.dev !== lock.dev || stat.ino !== lock.ino)) throw Error('Payment lock changed')
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('Invalid payment lock')
  // Before the first payment a peer can own an exclusive transaction on a zero-byte lock.
  if (!stat.size && access === 'read' && !lock) return
  try { return openCheckpoint(path, stat, access) }
  catch (error) {
    if (pending && checkpointBusy(error)) pending.lock = { dev: stat.dev, ino: stat.ino, empty: !stat.size }
    throw error
  }
}

function openCheckpoint(path: string, stat: LockIdentity, access: CheckpointAccess): Checkpoint | undefined {
  const sqlite = process.getBuiltinModule('node:sqlite')
  if (!sqlite) throw Error('Cannot check the payment lock')
  const writable = (recover = false) => {
    const current = lstatSync(path, { bigint: true })
    const rollback = lstatSync(path + '-journal', { throwIfNoEntry: false })
    if (!current.isFile() || current.nlink !== 1n || current.dev !== stat.dev || current.ino !== stat.ino ||
        (recover && !rollback) || (rollback && (!rollback.isFile() || rollback.nlink !== 1))) throw Error('Invalid payment recovery files')
    verifyPrivateSqliteFiles(path)
    return readAndClose(new sqlite.DatabaseSync(pathToFileURL(path).href + '?mode=rw'), access)
  }
  if (access === 'reserve') return writable()
  try {
    return readAndClose(new sqlite.DatabaseSync(path, { readOnly: true }), access)
  } catch (error) {
    if ((error as { errcode?: unknown } | null)?.errcode !== SQLITE_READONLY_ROLLBACK) throw error
    // A writer exited mid-commit. Let SQLite roll back the original lock database,
    // without creating a replacement or touching the JSONL payment history.
    return writable(true)
  }
}

/** Only the durable JSONL append and a committed checkpoint together allow a paid send. */
export function commitCheckpointDigest(db: DatabaseSync, ops: number, active: number, digest: string): Checkpoint {
  db.exec('CREATE TABLE IF NOT EXISTS paid_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), ops INTEGER NOT NULL, active INTEGER NOT NULL, digest TEXT NOT NULL)')
  db.prepare('INSERT OR REPLACE INTO paid_checkpoint(id,ops,active,digest) VALUES(1,?,?,?)').run(ops, active, digest)
  db.exec('COMMIT')
  return { ops, active, digest }
}

export function commitCheckpoint(db: DatabaseSync, ops: number, marks: Marks): Checkpoint {
  const active = marks.size, digest = fingerprint(marks, active)
  return commitCheckpointDigest(db, ops, active, digest)
}
