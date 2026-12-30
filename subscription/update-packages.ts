/** DSH can need the source of both versions during a rollback, even if the network has just gone down.
 * Give it durable, versioned files. Never take its plugin directory out of place, even for a lock check. */
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPackage } from '../scripts/tar-mode-fix.mjs'
import { renameWithRetry, writeDurableFile } from './files.ts'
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

/** One folder for each installed copy. Profiles share the state folder. */
export const recoveryFolder = (root: string, installed: string) => join(root, 'recovery', hash(realpathSync(installed)).slice(0, 12))
export const stagedFile = (dir: string, version: string) => join(dir, name + '-' + version + '.tgz')
/** Beside the packages: the version and checksum of both, for a copy that starts after DSH ended halfway. No paths. */
export const NOTE = 'staged.json'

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

/** The panel cannot give directions if the host was interrupted while removing the plugin. */
function leaveGuide(dir: string, old: Local) {
  const file = basename(old.file)
  const text = [
    'Smart Flash ' + old.version + ' · ' + file,
    '',
    '更新中断后，如果 ⚡ 消失或提示 no adapter registered，请先完全退出 DSH，再重开。',
    '若仍未恢复，请先保存同目录里的 ' + file + '。修复前不要安装或更新其他插件。',
    '如果面板能打开并显示“用原包修复”，可在对话结束后点击。请等修复完成再退出。',
    '没有按钮时，在 DSH「插件」卸载异常版本并保留数据。在「添加插件」粘贴原包的完整路径，启用后退出并重开 DSH。',
    '请保留原包，核对账号和付款选择后再继续。',
    '',
    'After an interrupted update, if ⚡ disappears or DSH says “no adapter registered”, quit all DSH windows and reopen DSH.',
    'If the problem remains, keep ' + file + ' in this folder. Repair Smart Flash before changing other plugins.',
    'If the panel offers “Repair with ' + old.version + '”, finish active requests and click it. Keep DSH open until the repair finishes.',
    'Otherwise, in Plugins, uninstall the failed copy and keep its data. Paste the full path of the original file into Add plugin.',
    'Enable it, quit DSH and reopen it. Leave the file in place. Check your accounts and payment settings before continuing.',
  ].join('\n')
  try { writeFileSync(join(dir, 'RESTORE-' + old.version + '.txt'), text + '\n', { flag: 'wx', mode: 0o600, flush: true }) }
  catch { /* Keep any existing instructions untouched. The archives do not depend on this note. */ }
}

/** Without it an update works as before. Only the repair in the panel is not offered, and an older record matches nothing. */
function note(dir: string, { old, next }: Packages) {
  const tmp = join(dir, NOTE + '.' + randomUUID() + '.tmp'), part = ({ version, sha }: Local) => ({ version, sha })
  try {
    const path = join(dir, NOTE), existing = lstatSync(path, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isFile()) return
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      if (saved?.version !== 1 || !saved.old?.sha || !saved.next?.sha) return
    }
    writeDurableFile(tmp, JSON.stringify({ version: 1, old: part(old), next: part(next) }))
    renameWithRetry(tmp, path)
  } catch { try { unlinkSync(tmp) } catch { /* never written */ } }
}

export async function stagePackages(root: string, installed: string, version: string, target: string,
  bytes: Buffer, get: Get): Promise<Packages> {
  checked(bytes, target)
  const dir = recoveryFolder(root, installed)
  for (const folder of [dirname(dir), dir]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!lstatSync(folder).isDirectory()) throw Error('RECOVERY_UNAVAILABLE')
  }
  const info = await get(RELEASES + '/download/v' + version + '/release.json', 20_000)
  const pin = info.ok ? await info.json() as { version?: unknown; sha256?: unknown } : undefined
  if (pin?.version !== version || typeof pin.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.sha256)) throw Error('UNVERIFIED_BACKUP')
  const old = { file: stagedFile(dir, version), sha: pin.sha256, version }, next = { file: stagedFile(dir, target), sha: hash(bytes), version: target }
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
  leaveGuide(dir, old)
  note(dir, { old, next })
  return { old, next }
}
