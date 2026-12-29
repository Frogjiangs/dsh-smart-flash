export const MAX_BUSY_TIMEOUT_MS = 250
export const DEFAULT_BUSY_TIMEOUT_MS = 100
export const DEFAULT_SHUTDOWN_BUDGET_MS = 800

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS pool_meta (
    id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL,
    revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    global_cap INTEGER CHECK(global_cap IS NULL OR global_cap>=0),
    switch_epoch INTEGER
  ) STRICT;
  INSERT OR IGNORE INTO pool_meta(id, epoch, revision, updated_at) VALUES (1, 0, 0, 0);
  CREATE TABLE IF NOT EXISTS endpoint_caps (
    endpoint_id TEXT PRIMARY KEY, cap INTEGER NOT NULL CHECK(cap>=0),
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY, cap INTEGER NOT NULL CHECK(cap>=0),
    cooldown_until INTEGER NOT NULL, quota_rev INTEGER NOT NULL,
    sampled_at INTEGER NOT NULL DEFAULT 0, endpoint_id TEXT,
    windows_json TEXT, updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS leases (
    lease_id TEXT PRIMARY KEY, attempt_id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL,
    request_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
    account_id TEXT NOT NULL REFERENCES accounts(account_id), host TEXT NOT NULL,
    epoch INTEGER NOT NULL, state TEXT NOT NULL
      CHECK(state IN ('held','armed','active','uncertain','finished')),
    deadline INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, quota_rev INTEGER NOT NULL DEFAULT 0,
    UNIQUE(scope, request_id, attempt_no)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS occupied ON leases(account_id, state) WHERE state!='finished';
  CREATE INDEX IF NOT EXISTS pending ON leases(state, deadline) WHERE state!='finished';
  CREATE INDEX IF NOT EXISTS finished_age ON leases(heartbeat_at) WHERE state='finished';
  CREATE TABLE IF NOT EXISTS paid_steps (
    owner_scope TEXT NOT NULL, session_id TEXT NOT NULL, step_key TEXT NOT NULL,
    mark_id TEXT, status TEXT NOT NULL CHECK(status IN ('paid','notTaken')),
    updated_at INTEGER NOT NULL, PRIMARY KEY(owner_scope, session_id, step_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS step_mark_history (
    mark_id TEXT PRIMARY KEY, owner_scope TEXT NOT NULL,
    session_id TEXT NOT NULL, step_key TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lease_settlements (
    lease_id TEXT PRIMARY KEY REFERENCES leases(lease_id), account_id TEXT NOT NULL,
    outcome TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_units INTEGER NOT NULL DEFAULT 0,
    usage_json TEXT, settled_at INTEGER NOT NULL
  ) STRICT;`

const REQUIRED_TABLES = [
  'pool_meta', 'endpoint_caps', 'accounts', 'leases',
  'paid_steps', 'step_mark_history', 'lease_settlements',
]

const MIGRATIONS = [
  ['pool_meta', 'global_cap', 'ALTER TABLE pool_meta ADD COLUMN global_cap INTEGER CHECK(global_cap IS NULL OR global_cap>=0)'],
  // The epoch of the last start by a version that knows the saved gateway switch. Older versions leave it behind.
  ['pool_meta', 'switch_epoch', 'ALTER TABLE pool_meta ADD COLUMN switch_epoch INTEGER'],
  ['accounts', 'sampled_at', 'ALTER TABLE accounts ADD COLUMN sampled_at INTEGER NOT NULL DEFAULT 0'],
  ['accounts', 'endpoint_id', 'ALTER TABLE accounts ADD COLUMN endpoint_id TEXT'],
  ['accounts', 'windows_json', 'ALTER TABLE accounts ADD COLUMN windows_json TEXT'],
  ['leases', 'quota_rev', 'ALTER TABLE leases ADD COLUMN quota_rev INTEGER NOT NULL DEFAULT 0'],
  ['paid_steps', 'mark_id', 'ALTER TABLE paid_steps ADD COLUMN mark_id TEXT'],
]

export function clampBusyTimeout(requested, budgetMs = DEFAULT_SHUTDOWN_BUDGET_MS) {
  const cap = Number.isFinite(budgetMs) ? Math.max(0, Math.min(MAX_BUSY_TIMEOUT_MS, Math.trunc(budgetMs))) : MAX_BUSY_TIMEOUT_MS
  const value = requested === undefined ? DEFAULT_BUSY_TIMEOUT_MS : Number(requested)
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid busyTimeoutMs')
  return Math.min(cap, Math.trunc(value))
}

export function isBusyError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'SQLITE_BUSY' || error.errcode === 5 || error.errcode === 6) return true
  return error.code === 'ERR_SQLITE_ERROR' && /database is locked|database table is locked|busy/i.test(String(error.message))
}

export function busyError(cause) {
  return Object.assign(new Error('SQLITE_BUSY', { cause }), { code: 'SQLITE_BUSY', reason: 'SQLITE_BUSY' })
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name))
}

function hasCurrentSchema(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
  if (REQUIRED_TABLES.some(name => !tables.has(name))) return false
  if (!columnsOf(db, 'paid_steps').has('status')) return false
  for (const [table, column] of MIGRATIONS) {
    if (!columnsOf(db, table).has(column)) return false
  }
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='finished_age'").get()
}

// All supported pools, including the original step_marks schema, use SQLite's default version.
function requireSupportedVersion(db) {
  if (db.prepare('PRAGMA user_version').get().user_version !== 0) throw Error('STORE_ERROR')
}

export function ensureSchema(db, memory) {
  requireSupportedVersion(db)
  if (!memory) {
    const mode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
    if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL')
  }
  db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  if (hasCurrentSchema(db)) return
  db.exec('BEGIN IMMEDIATE')
  try {
    requireSupportedVersion(db)
    // The original coordinator used step_marks.state and no per-attempt ID.
    if (columnsOf(db, 'step_marks').size && !columnsOf(db, 'paid_steps').size) {
      db.exec('ALTER TABLE step_marks RENAME TO paid_steps')
    }
    db.exec(SCHEMA_SQL)
    if (columnsOf(db, 'paid_steps').has('state')) {
      db.exec('ALTER TABLE paid_steps RENAME COLUMN state TO status')
    }
    for (const [table, column, sql] of MIGRATIONS) {
      if (columnsOf(db, table).has(column)) continue
      db.exec(sql)
      if (column === 'sampled_at') db.exec('UPDATE accounts SET sampled_at=updated_at')
    }
    db.exec(`INSERT OR IGNORE INTO step_mark_history(mark_id, owner_scope, session_id, step_key, created_at)
      SELECT mark_id, owner_scope, session_id, step_key, updated_at FROM paid_steps WHERE mark_id IS NOT NULL`)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw isBusyError(error) ? busyError(error) : error
  }
}
