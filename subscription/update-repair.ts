/** An update can end after DSH has saved the new source and before it has replaced a file. The earlier copy still runs then,
 * and the next change to any plugin would bring in the new one. What staging verified is enough to put that right offline. */
import { lstatSync, readFileSync, realpathSync, unwatchFile, watchFile } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { asObject, readState } from './files.ts'
import { readPackage } from '../scripts/tar-mode-fix.mjs'
import { NOTE, checkStaged, recoveryFolder, stagedFile, type Packages } from './update-packages.ts'
import type { UpdateManager, UpdateView } from './update-contract.ts'

export interface Repair {
  /** Where the earlier package is, once its bytes have matched. */
  recovery?: UpdateView['recovery']
  /** Only when every check has passed. */
  packages?: Packages
}

/** The record holds versions and checksums. Where the files are follows from the installed copy, never from the record. */
function staged(root: string, installed: string): Packages | undefined {
  const dir = recoveryFolder(root, installed)
  for (const folder of [dirname(dir), dir]) if (!lstatSync(folder).isDirectory()) return
  const note = join(dir, NOTE)
  if (!lstatSync(note).isFile()) return
  const record = asObject(JSON.parse(readFileSync(note, 'utf8')))
  if (record?.version !== 1) return
  const read = (value: unknown) => {
    const { version, sha } = asObject(value) ?? {}
    return typeof version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) && typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha)
      ? { file: stagedFile(dir, version), sha, version } : undefined
  }
  const old = read(record?.old), next = read(record?.next)
  return old && next && old.version !== next.version ? { old, next } : undefined
}

/** DSH lists a local source as an absolute path. A folder above it may have a second name, the file itself may not be a link. */
function names(source: string | undefined, file: string) {
  if (!source?.startsWith('file:')) return false
  const path = resolve(source.slice('file:'.length)), fold = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s
  return fold(path) === fold(resolve(file)) || (fold(basename(path)) === fold(basename(file)) &&
    lstatSync(path).isFile() && realpathSync(dirname(path)) === realpathSync(dirname(file)))
}

/** The copy that runs is all there, and is the one in the package: each file, none of them through a link. */
function whole(bytes: Buffer, installed: string, version: string) {
  const { manifest, files } = readPackage(bytes)
  if (manifest.name !== 'dsh-smart-flash' || manifest.version !== version ||
    ['lib/index.js', 'lib/client.js', 'cordis.patch.yml'].some(file => !files.get('package/' + file)?.size)) return false
  const at = realpathSync(installed), folders = new Set<string>()
  for (const [name, { body }] of files) {
    const parts = name.split('/').slice(1)
    for (let i = 1; i < parts.length; i++) {
      const folder = join(at, ...parts.slice(0, i))
      if (!folders.has(folder) && !lstatSync(folder).isDirectory()) return false
      folders.add(folder)
    }
    const file = join(at, ...parts)
    if (!lstatSync(file).isFile() || !body.equals(readFileSync(file))) return false
  }
  return true
}

type Listed = Awaited<ReturnType<UpdateManager['listBundles']>>[number] | undefined
/** What DSH has installed and saved for this plugin. No answer confirms nothing. */
export async function listed(manager: UpdateManager): Promise<Listed> {
  const name = 'dsh-smart-flash'
  try { return (await manager.listBundles({ names: [name] })).find(b => b.name === name) } catch { return undefined }
}

/** `ours`: DSH's own listing. Reads only. Whatever cannot be confirmed is left out. */
export function checkRepair(root: string, installed: string | undefined, version: string, ours: Listed): Repair {
  if (!installed) return {}
  let recovery: Repair['recovery']
  try {
    const packages = staged(root, installed)
    if (packages?.old.version !== version || checkStaged(packages.old)) return {}
    recovery = { folder: basename(dirname(packages.old.file)), version }
    if (ours?.version === version && names(ours.source, packages.next.file) && !checkStaged(packages.next) && whole(readFileSync(packages.old.file), installed, version)) return { recovery, packages }
  } catch { /* Missing or unreadable is not confirmed. */ }
  return recovery ? { recovery } : {}
}

/** DSH may repair the saved source without reloading any code. Only a window offering the same
 * repair needs to listen. A completion record prompts a fresh listing; it cannot prove success. */
export function observeRepair(file: string, signal: AbortSignal, wake: () => void) {
  let expected: Packages | undefined
  const completion = () => {
    if (!expected || signal.aborted) return
    const r = readState(file, { backup: false, maxWaitMs: 0 }).ours
    const available = expected.next.version
    if (r && !r.pending && r.installed === expected.old.version && r.failed === available &&
        r.repaired === available && r.available === available) return { available, manual: r.manual !== false }
  }
  const changed = () => { if (completion()) wake() }
  const follow = (packages?: Packages) => {
    const watching = !!expected
    expected = signal.aborted ? undefined : packages
    if (watching === !!expected) return
    if (!expected) return unwatchFile(file, changed)
    try { watchFile(file, { persistent: false, interval: 1000 }, changed) }
    catch { expected = undefined }
  }
  signal.addEventListener('abort', () => follow(), { once: true })
  return { follow, confirmed(source?: string) {
    const record = completion()
    try { if (record && expected && names(source, expected.old.file)) return record }
    catch { /* The old package no longer resolves. */ }
  } }
}

/** The same with updates switched off. While a repair runs it reads `installing`, or the default model would move back too early. */
export function repairView(mode: UpdateView['mode'], fix: Repair, running: boolean, problem: UpdateView['repairProblem']): UpdateView {
  const view = { mode, ...fix.recovery && { recovery: fix.recovery } }
  return running ? { ...view, notice: 'installing' } : { ...view, notice: 'repair', canRepair: !!fix.packages, ...problem && { repairProblem: problem } }
}
