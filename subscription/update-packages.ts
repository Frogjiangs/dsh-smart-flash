/** DSH can need the source of both versions during a rollback, even if the network has just gone down.
 * Give it durable, versioned files. Never take its plugin directory out of place, even for a lock check. */
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPackage } from '../scripts/tar-mode-fix.mjs'
import { RELEASES, archive } from './update-contract.ts'

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const name = 'dsh-smart-flash'
type Get = (url: string, ms: number) => Promise<Response>
type Local = { file: string; sha: string; version: string }
export type Packages = { old: Local; next: Local }

export function packageDirectory(url: string) {
  // Source checkouts have no installed bundle. The shipped ESM entry is lib/index.js, also under DSH hot reload.
  return url.startsWith('file:') && new URL(url).pathname.endsWith('/lib/index.js')
    ? fileURLToPath(new URL('../', url)) : undefined
}

export function sourceConflict(source: string | undefined, version: string) {
  if (!source || !(source.startsWith(RELEASES + '/download/v') || source.startsWith('file:'))) return false
  const saved = /[\\/]dsh-smart-flash-(\d+\.\d+\.\d+)\.tgz$/.exec(source)?.[1]
  return !!saved && saved !== version
}

export function readyToReplace(directory: string) {
  if (process.platform !== 'win32') return true
  try {
    // Windows checks open descendants even for a same-name rename. A junction itself does not check them.
    const path = realpathSync(directory)
    renameSync(path, path)
    return true
  } catch { return false }
}

export const localSpec = (p: Local) => 'file:' + p.file.replaceAll('\\', '/')
export const intact = (p: Local) => !checkStaged(p)

export class RecoveryConflict extends Error {
  readonly folder: string
  readonly version: string
  constructor(p: Local) {
    super('UNEXPECTED_ARCHIVE')
    this.folder = basename(dirname(p.file))
    this.version = p.version
  }
}

// A missing file can be fetched again. Never silently replace a different package at the same path.
export function checkStaged(p: Local) {
  try {
    if (lstatSync(p.file).isFile()) return hash(readFileSync(p.file)) === p.sha ? undefined : new RecoveryConflict(p)
  } catch { /* Unreadable is not evidence that the contents differ. */ }
  return 'backup' as const
}

function checked(bytes: Buffer, version: string, installed?: string) {
  const { manifest, files } = readPackage(bytes)
  if (manifest.name !== name || manifest.version !== version) throw Error('WRONG_PACKAGE')
  for (const part of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml']) {
    const entry = files.get('package/' + part)
    if (!entry?.size || (installed && !entry.body.equals(readFileSync(join(installed, part))))) throw Error('BUNDLE_MISMATCH')
  }
}

function save(dest: Local, bytes: Buffer) {
  const problem = checkStaged(dest)
  if (!problem) return
  if (problem instanceof RecoveryConflict) throw problem
  if (lstatSync(dest.file, { throwIfNoEntry: false })) throw Error('RECOVERY_UNAVAILABLE')
  const tmp = dest.file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true })
    if (hash(readFileSync(tmp)) !== dest.sha) throw Error('BACKUP_INCOMPLETE')
    // Another process may have created the destination during the flush. A rename could replace it.
    try { linkSync(tmp, dest.file) }
    catch (error) {
      const found = checkStaged(dest)
      if (!found) return
      if (found instanceof RecoveryConflict) throw found
      if (lstatSync(dest.file, { throwIfNoEntry: false })) throw error
      // A volume without hard links still supports exclusive creation. Verify it again before handover.
      writeFileSync(dest.file, bytes, { flag: 'wx', mode: 0o600, flush: true })
    }
  } finally { try { unlinkSync(tmp) } catch { /* published or no temporary file */ } }
}

export async function stagePackages(root: string, installed: string, version: string, target: string,
  bytes: Buffer, get: Get): Promise<Packages> {
  checked(bytes, target)
  const base = join(root, 'recovery'), dir = join(base, hash(realpathSync(installed)).slice(0, 12))
  for (const folder of [base, dir]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!lstatSync(folder).isDirectory()) throw Error('RECOVERY_UNAVAILABLE')
  }
  const file = (v: string) => join(dir, name + '-' + v + '.tgz')
  const info = await get(RELEASES + '/download/v' + version + '/release.json', 20_000)
  const pin = info.ok ? await info.json() as { version?: unknown; sha256?: unknown } : undefined
  if (pin?.version !== version || typeof pin.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.sha256)) throw Error('UNVERIFIED_BACKUP')
  const old = { file: file(version), sha: pin.sha256, version }, next = { file: file(target), sha: hash(bytes), version: target }
  const problem = checkStaged(old)
  if (problem instanceof RecoveryConflict) throw problem
  let backup: Buffer
  if (!problem) backup = readFileSync(old.file)
  else {
    const res = await get(archive(version), 300_000)
    if (!res.ok) throw Error('BACKUP_UNAVAILABLE')
    backup = Buffer.from(await res.arrayBuffer())
  }
  if (hash(backup) !== old.sha) throw Error('UNVERIFIED_BACKUP')
  checked(backup, version, installed)
  save(old, backup)
  save(next, bytes)
  return { old, next }
}
