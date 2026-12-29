import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { asObject, renameWithRetry, writeDurableFile } from './files.ts'
import { ensurePrivateDirectory, ensurePrivateFile } from './posix-perms.mjs'

export type Consent = Record<string, string>
export type GatewayState = { enabled: boolean; consent?: Consent }
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function checkedPath(dir: string) {
  const directory = lstatSync(dir, { throwIfNoEntry: false })
  if (!directory) return
  if (!directory.isDirectory()) throw Error('STORE_ERROR')
  ensurePrivateDirectory(dir)
  const path = join(dir, 'state.json')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1) throw Error('STORE_ERROR')
    ensurePrivateFile(path)
  }
  return { path, stat }
}

/** A different format cannot be treated as a temporary read failure or repaired by a v1 writer. */
export class UnsupportedGatewayState extends Error {}

function readRecord(file: NonNullable<ReturnType<typeof checkedPath>>) {
  if (!file.stat) return
  if (file.stat.size > 1024 * 1024) throw new UnsupportedGatewayState('STORE_ERROR')
  const text = readFileSync(file.path, 'utf8')
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(text)) } catch { return }
  if (row?.version !== undefined && row.version !== 1) throw new UnsupportedGatewayState('STORE_ERROR')
  return row
}

export function readGatewayState(dir: string): GatewayState {
  const file = checkedPath(dir)
  if (!file?.stat) return { enabled: false }
  const row = readRecord(file)
  const consent = asObject(row?.consent)
  const valid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
  if (!row || row.version !== 1 || typeof row.enabled !== 'boolean'
    || Object.keys(row).some(k => !['version', 'enabled', 'consent'].includes(k))
    || (row.consent !== undefined && (!row.enabled || !consent || !Object.keys(consent).length
      || Object.entries(consent).some(([id, value]) => !valid(id) || !valid(value))))) {
    throw Error('STORE_ERROR')
  }
  return { enabled: row.enabled, consent: consent as Consent | undefined }
}

/** `less`: this takes a permission away. */
function writeGatewayState(dir: string, { enabled, consent }: GatewayState, less: boolean) {
  const file = checkedPath(dir)
  if (!enabled && !file?.stat) return
  if (!file) throw Error('STORE_ERROR')
  readRecord(file)
  const temp = join(dir, randomUUID() + '.tmp'), data = JSON.stringify({ version: 1, enabled, consent })
  try {
    writeDurableFile(temp, data)
    try { renameWithRetry(temp, file.path) }
    catch (error) { try { unlinkSync(temp) } catch {} throw error }
  } catch (error) {
    if (!less || !file.stat) throw error
    const previous = checkedPath(dir)
    if (!previous?.stat) throw error
    readRecord(previous)
    // Another program may hold the old file so that it cannot be replaced, or the disk may be full. What it still
    // permits must go now. A write cut short leaves a file that never opens the gateway, and no file means off.
    try { return writeFileSync(file.path, data, { flush: true }) } catch {}
    unlinkSync(file.path)
    if (enabled) throw error
  }
}

/** The owner's own copy of the switch. What takes a permission away is kept and tried again until the disk has it. */
export function openGatewayState(dir: string, onSaved: () => void) {
  let owed: GatewayState | undefined, timer: ReturnType<typeof setTimeout> | undefined, delay = 0
  const settle = () => { clearTimeout(timer); owed = undefined }
  /** Does a restart still bring back what the user took away? A file that cannot be read now may be readable then. */
  function undone(want: GatewayState) {
    try {
      const now = readGatewayState(dir)
      return want.enabled ? Object.entries(now.consent ?? {}).some(([id, value]) => want.consent?.[id] !== value) : now.enabled
    } catch (error) { return error instanceof UnsupportedGatewayState || (error as NodeJS.ErrnoException)?.code !== undefined }
  }
  // Another DSH may already have turned the gateway off or withdrawn more accounts, especially on retry.
  function withdraw(want: GatewayState) {
    if (!want.enabled) return writeGatewayState(dir, want, true)
    const saved = readGatewayState(dir)
    if (!saved.enabled || !saved.consent) return
    const remaining = Object.entries(saved.consent).filter(([id, value]) => want.consent?.[id] === value)
    if (remaining.length < Object.keys(saved.consent).length) {
      writeGatewayState(dir, { enabled: true, consent: remaining.length ? Object.fromEntries(remaining) : undefined }, true)
    }
  }
  function retry() {
    if (!owed) return
    try { withdraw(owed) } catch {
      timer = setTimeout(retry, delay = Math.min(30_000, delay * 2 || 1000))
      timer.unref()
      return
    }
    settle()
    onSaved()
  }
  return {
    get unsaved() { return owed && (owed.enabled ? 'consent' as const : 'off' as const) },
    get reopens() { try { return readGatewayState(dir).enabled } catch { return owed !== undefined } },
    save(want: GatewayState, reduce = !want.enabled) {
      const revokes = reduce || owed !== undefined
      settle()
      try {
        if (reduce) withdraw(want)
        else writeGatewayState(dir, want, revokes)
      } catch (error) {
        if (revokes && undone(want)) { owed = want; delay = 0; timer = setTimeout(retry, 1000); timer.unref() }
        throw error
      }
    },
    /** The last try. A later instance owns the file from here on. */
    close() {
      const last = owed
      settle()
      if (last) try { withdraw(last) } catch {}
    },
  }
}
