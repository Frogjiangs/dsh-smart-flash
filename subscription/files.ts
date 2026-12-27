/** The small JSON files in the state directory: every one is read and written here (0.4.24's names and bytes).
 * Writes go through a temp file + `fsyncSync` + atomic `.bak` backup of prior valid JSON + 5× Windows retry backoff
 * on `renameSync`, never truncating in place; reads automatically fall back to `${path}.bak` if the primary file is
 * missing or corrupt. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const WIN_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])
const BACKOFF_MS = [2, 5, 10, 20, 40] as const
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : undefined

function sleepSync(ms: number): void {
  if (ms <= 0 || SLEEP_BUF === undefined) return
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms) } catch { /* ignore if wait unavailable */ }
}

/** Retry only operations safe to repeat (never an append). */
function withFileRetry<T>(run: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return run()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      const delay = BACKOFF_MS[attempt]
      if (delay === undefined || !code || !WIN_RETRY_CODES.has(code)) throw err
      sleepSync(delay)
    }
  }
}

/** Only for disposable temp files. A failed flush must stop publication. */
export function writeDurableFile(target: string, data: string): void {
  withFileRetry(() => {
    const fd = openSync(target, 'w', 0o600)
    try {
      writeFileSync(fd, data, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  })
}

export function renameWithRetry(from: string, to: string): void {
  withFileRetry(() => renameSync(from, to))
}

export const asObject = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

/** Only missing or invalid JSON can be replaced without taking a new backup. */
function parseJsonFile(path: string): { raw: string; value: unknown } | undefined {
  try {
    const raw = withFileRetry(() => readFileSync(path, 'utf8'))
    return { raw, value: JSON.parse(raw) }
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return
    throw err
  }
}

/** Read JSON from `path`; if missing or corrupt (e.g. truncated after power loss), automatically fall back to `${path}.bak`. */
export function readJsonFile(path: string): unknown {
  try {
    const primary = parseJsonFile(path)
    if (primary) return primary.value
  } catch { /* try the last good copy */ }
  try { return parseJsonFile(`${path}.bak`)?.value } catch { return undefined }
}

let seq = 0
function replaceFile(file: string, data: string, beforeRename?: () => void): void {
  const tmp = `${file}.tmp.${process.pid}.${++seq}`
  try {
    writeDurableFile(tmp, data)
    beforeRename?.()
    renameWithRetry(tmp, file)
  } catch (err) {
    try { withFileRetry(() => unlinkSync(tmp)) } catch { /* best effort */ }
    throw err
  }
}

/** Commit the previous valid bytes to .bak before publishing the new file. */
export function writeJsonFile(file: string, value: unknown, indent?: number): boolean {
  try {
    const payload = JSON.stringify(value, null, indent)
    if (payload === undefined) return false
    withFileRetry(() => mkdirSync(dirname(file), { recursive: true, mode: 0o700 }))
    replaceFile(file, payload, () => {
      const prev = parseJsonFile(file)
      if (prev) replaceFile(`${file}.bak`, prev.raw)
    })
    return true
  } catch {
    return false
  }
}

/** Files with a `version`: one a newer version wrote (above 1) is read, never written over; ours goes beside it. */
const isNewer = (raw: unknown): boolean => {
  const v = asObject(raw)?.version
  return typeof v === 'number' && Number.isFinite(v) && v > 1
}
const beside = (file: string): string => file.replace(/\.json$/i, '') + '.v1.json'

/** `ours`: what this version left there, wherever it is; `newer`: the newer version's, if that is what the file holds. */
export function readState(file: string | undefined): { ours?: Record<string, unknown>; newer?: Record<string, unknown> } {
  const raw = file === undefined ? undefined : readJsonFile(file)
  return isNewer(raw) ? { ours: asObject(readJsonFile(beside(file!))), newer: asObject(raw) } : { ours: asObject(raw) }
}
export function writeState(file: string, value: unknown, indent?: number): boolean {
  try {
    const prior = parseJsonFile(file) ?? parseJsonFile(`${file}.bak`)
    return writeJsonFile(isNewer(prior?.value) ? beside(file) : file, value, indent)
  } catch { return false } // A locked primary may belong to a newer version. Retry later.
}
