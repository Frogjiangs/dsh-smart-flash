import * as fs from 'node:fs'
import { posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

export const POSIX_DIR_MODE = 0o700
export const POSIX_FILE_MODE = 0o600

const HAS_SEP = /[\\/]/
const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** Retry EPERM/EACCES only on Windows (sharing/AV locks); keep EBUSY cross-platform. */
export function shouldRetryFileError(code, platform = process.platform) {
  if (!code) return false
  return platform === 'win32' ? WIN_RETRY_CODES.has(code) : code === 'EBUSY'
}

function modeError(path, code = 'EACCES') {
  return Object.assign(new Error(`Cannot establish private storage at ${path}`), { path, code })
}

function checkEntry(path, entry, mode, opts) {
  if (entry.isSymbolicLink?.()) throw modeError(path, 'ELOOP')
  const valid = mode === POSIX_DIR_MODE ? entry.isDirectory?.() : entry.isFile?.()
  const uid = opts.uid ?? process.geteuid?.()
  if (valid === false || (uid !== undefined && entry.uid !== undefined && entry.uid !== uid)) throw modeError(path)
}

function protectDescriptor(fd, path, mode, opts) {
  const stat = opts.fstatSync ?? fs.fstatSync
  const entry = stat(fd)
  checkEntry(path, entry, mode, opts)
  const target = entry.mode & mode & POSIX_DIR_MODE
  if ((entry.mode & 0o7777) === target) return false
  const chmod = opts.fchmodSync ?? fs.fchmodSync
  chmod(fd, target)
  if ((stat(fd).mode & 0o7777) !== target) throw modeError(path)
  return true
}

// The parent must be trusted. Keep the same descriptor from validation through verification.
function protectEntry(path, mode, opts) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (mode === POSIX_DIR_MODE ? O_DIRECTORY : 0)
  const open = opts.openSync ?? fs.openSync
  const close = opts.closeSync ?? fs.closeSync
  const fd = open(path, flags)
  try { return protectDescriptor(fd, path, mode, opts) }
  finally { close(fd) }
}

/** Validate existing state before writing. Missing files will be created exclusively. */
export function ensurePrivateFile(path) {
  if (process.platform === 'win32') return
  const entry = fs.lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return
  checkEntry(path, entry, POSIX_FILE_MODE, {})
  if (entry.mode & 0o7177) protectEntry(path, POSIX_FILE_MODE, {})
}

/** Best effort for existing entries. Never add an owner permission. */
export function tightenPosixMode(filePath, mode = POSIX_FILE_MODE, opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32' || !filePath) return false
  try {
    if (!opts.statSync || opts.fstatSync) return protectEntry(filePath, mode, opts)
    // Compatibility for callers supplying the original path-only adapter.
    const entry = opts.statSync(filePath)
    checkEntry(filePath, entry, mode, opts)
    if (!(entry.mode & 0o077)) return false
    opts.chmodSync(filePath, entry.mode & mode & POSIX_DIR_MODE)
    return true
  } catch {
    return false
  }
}

/** Use only for an application-owned directory, never an arbitrary database parent. */
export function ensurePrivateDirectory(dir, opts = {}) {
  const mkdir = opts.mkdirSync ?? fs.mkdirSync
  mkdir(dir, { recursive: true, mode: POSIX_DIR_MODE })
  if ((opts.platform ?? process.platform) !== 'win32') protectEntry(dir, POSIX_DIR_MODE, opts)
}

const skipDatabase = path => !path || path === ':memory:' || path.startsWith('file:')

function checkSqliteFiles(dbPath, opts, repair) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const path = dbPath + suffix
    if (suffix && opts.existsSync && !opts.existsSync(path)) continue
    const entry = opts.statSync ? opts.statSync(path) : fs.lstatSync(path, { throwIfNoEntry: !suffix })
    if (!entry) continue
    checkEntry(path, entry, POSIX_FILE_MODE, opts)
    if (!suffix && !(entry.mode & 0o200)) return // Preserve read-only legacy databases.
    const extraBits = entry.isFile?.() ? 0o7177 : 0o077
    if (!(entry.mode & extraBits)) continue
    if (!repair) throw modeError(path)
    protectEntry(path, POSIX_FILE_MODE, opts)
  }
}

/** Metadata only. Closing an extra descriptor can release SQLite's live POSIX locks. */
export function verifyPrivateSqliteFiles(dbPath, opts = {}) {
  if (!skipDatabase(dbPath) && (opts.platform ?? process.platform) !== 'win32') checkSqliteFiles(dbPath, opts, false)
}

/** Quiescent setup only, before opening SQLite. Never truncate or chmod a shared parent. */
export function ensurePrivateSqliteFile(dbPath, opts = {}) {
  if (opts.readOnly || skipDatabase(dbPath)) return { created: false, skipped: true }
  const windows = (opts.platform ?? process.platform) === 'win32'
  const dir = (windows ? win32 : posix).dirname(dbPath)
  const mkdir = opts.mkdirSync ?? fs.mkdirSync
  const exists = opts.existsSync ?? fs.existsSync
  const open = opts.openSync ?? fs.openSync
  const close = opts.closeSync ?? fs.closeSync
  mkdir(dir, { recursive: true, mode: POSIX_DIR_MODE })
  let fd
  if (!exists(dbPath)) {
    try { fd = open(dbPath, 'ax', POSIX_FILE_MODE) }
    catch (err) { if (err?.code !== 'EEXIST') throw err }
  }
  if (fd !== undefined) {
    try {
      if (!windows && (!opts.openSync || opts.fstatSync)) protectDescriptor(fd, dbPath, POSIX_FILE_MODE, opts)
    } finally { close(fd) }
  }
  if (!windows) checkSqliteFiles(dbPath, opts, true)
  return { created: fd !== undefined, skipped: false }
}

/** SQLite accepts relative file: names as well as absolute file URLs. Never mkdir a URI. */
export function sqliteFilePath(path) {
  if (!path.startsWith('file:')) return path
  const url = new URL(path)
  const name = path.slice(5).split(/[?#]/, 1)[0]
  if (name === ':memory:' || url.searchParams.get('mode') === 'memory') return ':memory:'
  return name.startsWith('/') ? fileURLToPath(url) : decodeURIComponent(name)
}

/** Keep SQLite's mode=rw (no creation), read-only and in-memory semantics intact. */
export function prepareWritableSqlite(path) {
  const file = sqliteFilePath(path)
  if (!file || file === ':memory:') return file
  if (path.startsWith('file:')) {
    const params = new URL(path).searchParams
    const mode = params.get('mode')
    if (mode === 'ro' || params.get('immutable') === '1') throw modeError(file, 'EROFS')
    if (mode === 'rw' && !fs.existsSync(file)) throw modeError(file, 'ENOENT')
  }
  if (process.platform !== 'win32') {
    ensurePrivateSqliteFile(file)
    if (!(fs.lstatSync(file).mode & 0o200)) throw modeError(file, 'EROFS')
  }
  return file
}

export function isDiskPaidScope(scope, platform = process.platform, opts = {}) {
  if (!scope || !HAS_SEP.test(scope)) return false
  const pathMod = platform === 'win32' ? win32 : posix
  if (pathMod.isAbsolute(scope)) return true
  const exists = opts.existsSync ?? fs.existsSync
  try { return Boolean(exists(scope)) } catch { return false }
}

/** Canonicalize ONLY disk scopes (resolve + ancestor realpathSync.native + lowercase on win32);
 * keep non-disk logical scopes exact (`mem:<raw>`) so `s` and `${s}/` remain distinct (paid-atk R4). */
export function canonicalizePaidScope(scope, platform = process.platform, opts = {}) {
  if (!isDiskPaidScope(scope, platform, opts)) {
    return { key: `mem:${scope}`, disk: false }
  }
  const pathMod = platform === 'win32' ? win32 : posix
  const realpathNative = opts.realpathNative ?? fs.realpathSync.native
  const abs = pathMod.resolve(scope)
  let cur = abs
  const tail = []
  let canonical = abs
  while (true) {
    try {
      const real = realpathNative(cur)
      canonical = tail.length ? pathMod.join(real, ...tail.reverse()) : real
      break
    } catch (err) {
      const code = err?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') break
      const parent = pathMod.dirname(cur)
      if (parent === cur) break
      tail.push(pathMod.basename(cur))
      cur = parent
    }
  }
  const dir = platform === 'win32' ? canonical.toLowerCase() : canonical
  return { key: `disk:${dir}`, disk: true, dir }
}
