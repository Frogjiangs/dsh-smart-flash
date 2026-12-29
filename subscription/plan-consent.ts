/** Some plans can also bill: MiniMax takes from a paid credit pack once the plan is used up, Tencent's enterprise plan
 * goes on by the token. No usage page says which it is, so the user says it, account by account, and nothing is sent
 * before. The word covers one account with one key at one provider. It is kept in plan-consent.json, as digests only. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { asObject, renameWithRetry, writeDurableFile, type FileRetryOptions } from './files.ts'
import { digest } from './gateway-state.ts'
import { ensurePrivateFile } from './posix-perms.mjs'

/** The gateway checks the very credential it will send against the same stamp as the desktop. */
export const planKey = (target: { route: string; ref: string; baseURL: string }, ref: string, value: string) =>
  JSON.stringify([target.route, target.ref, target.baseURL, ref, value])

// Preserve confirmations made before the first switch, including on upgrade.
const wordFor = (id: string, stamp: string, epoch: number) => digest(epoch ? [id, stamp, epoch] : [id, stamp])
type Words = Map<string, string>
const HEX = /^[a-f0-9]{64}$/
const RETRY_READ_MS = 1_000

/** Missing or damaged means empty. An unsupported file grants nothing and must not be replaced. */
function readWords(file: string): Words | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return new Map()
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return undefined
  const text = readFileSync(file, 'utf8')
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(text)) } catch { return new Map() }
  if (row?.version !== undefined && row.version !== 1) return undefined
  const words = Object.entries(asObject(row?.consent) ?? {})
  return row?.version === 1 && words.every(([id, value]) => HEX.test(id) && typeof value === 'string' && HEX.test(value))
    ? new Map(words as [string, string][]) : new Map()
}

/** False: the disk did not take it. No `.bak`: a copy could bring back what the user took away. */
function writeWords(file: string, words: Words, opts?: FileRetryOptions): boolean {
  const data = JSON.stringify({ version: 1, consent: Object.fromEntries(words) }), temp = join(dirname(file), `plan-consent-${randomUUID()}.tmp`)
  try {
    if (!words.size && !lstatSync(file, { throwIfNoEntry: false })) return true
    writeDurableFile(temp, data, opts)
    try { renameWithRetry(temp, file, opts) } catch (error) { try { unlinkSync(temp) } catch {} throw error }
    ensurePrivateFile(file)
    return true
  } catch {
    // Another program may keep the file from being replaced, or the disk may be full. What it permits beyond `words`
    // must go now. A write cut short leaves a damaged file, and that permits nothing.
    try {
      const previous = readWords(file)
      if (!previous || ![...previous].some(([id, value]) => words.get(id) !== value)) return false
    } catch { return false }
    try { writeFileSync(file, data, { flush: true }); return true } catch {}
    try { unlinkSync(file) } catch {}
    return false
  }
}

export class PlanConsent {
  readonly #file: string | undefined
  readonly #stamp: (id: string, epoch: number) => Promise<string | undefined>
  readonly #epoch: (id: string) => number | undefined
  #words: Words | undefined
  #readAt = 0
  // Retry withdrawals only. Replaying a snapshot can restore an account withdrawn in another window.
  readonly #removed = new Map<string, string | undefined>()
  #adding?: { id: string; epoch: number; key: string; word: string; before?: string; changed: boolean }
  /** Accounts whose key was seen in this run to be the one the word was given for. */
  readonly #checked = new Map<string, number>()
  /** Any key or provider may have changed: what was being looked at then is looked at again. */
  #round = 0
  /** The user's latest word on an account, while a key is still being read for an earlier one. */
  readonly #asked = new Map<string, symbol>()

  /** `stamp`: account, provider, address and key in one text. Undefined while the key cannot be read, or is no plan's key. */
  constructor(file: string | undefined, stamp: (id: string) => Promise<string | undefined>, epoch?: (id: string) => number) {
    this.#file = file
    this.#epoch = id => { try { return epoch ? epoch(id) : 0 } catch { return undefined } }
    this.#stamp = async (id, generation) => { try { const s = await stamp(id); return s && wordFor(id, s, generation) } catch { return undefined } }
    if (file === undefined) this.#words = new Map()
  }

  #disk(): Words | undefined {
    const words = readWords(this.#file!)
    if (!words) { this.#words?.clear(); this.#checked.clear() }
    return words
  }
  #read(): Words | undefined {
    if (this.#words || Date.now() - this.#readAt < RETRY_READ_MS) return this.#words
    this.#readAt = Date.now()
    try { return this.#words = this.#disk() } catch { return undefined }
  }
  /** The user said so for this account, and nothing seen since speaks against it. */
  has(id: string): boolean { return this.#read()?.has(digest(id)) === true }
  /** …and its key was seen to be the same. Only then may anything be sent. */
  holds(id: string): boolean { return this.#checked.has(id) && this.#checked.get(id) === this.#epoch(id) && this.has(id) }
  /** A window may have withdrawn permission after we acquired a seat. A read error must also stop this send. */
  current(id: string): boolean { return this.holds(id) && this.#stillSaved(id) }
  #stillSaved(id: string): boolean {
    if (!this.#file) return true
    const key = digest(id)
    try {
      const disk = this.#disk()
      if (disk && disk.get(key) === this.#words!.get(key)) return true
    } catch { return false }
    this.#words!.delete(key)
    this.#checked.delete(id)
    return false
  }
  matches(id: string, stamp: string): boolean {
    const epoch = this.#epoch(id)
    return epoch !== undefined && this.#read()?.get(digest(id)) === wordFor(id, stamp, epoch) && this.#stillSaved(id)
  }
  cancelPending(id: string): void { this.#asked.delete(id) }
  /** Look at every key again before the next request. Nobody loses a word by it, unless another window already withdrew it on disk. */
  recheck(): void {
    this.#round++
    this.#checked.clear()
    if (this.#file && this.#words && !this.#adding) {
      try {
        const disk = this.#disk()
        if (!disk) return
        for (const [key, word] of this.#words) if (disk.get(key) !== word) this.#words.delete(key)
      } catch { /* Fail closed in current() without wiping in-memory state on transient read error. */ }
    }
  }

  /** Looks at the key. True: the word no longer stands, because the key or the provider is another one. */
  async check(id: string): Promise<boolean> {
    for (;;) {
      const key = digest(id), word = this.#read()?.get(key), round = this.#round
      if (word === undefined) return false
      if (this.#file && !this.#adding) {
        try {
          if (this.#disk()?.get(key) !== word) {
            this.#words!.delete(key)
            this.#checked.delete(id)
            return false
          }
        } catch {
          this.#checked.delete(id)
          return false
        }
      }
      const epoch = this.#epoch(id)
      if (epoch === undefined) { this.#checked.delete(id); return false }
      const now = await this.#stamp(id, epoch)
      if (round !== this.#round || this.#words?.get(key) !== word) continue
      if (now === word && epoch === this.#epoch(id)) this.#checked.set(id, epoch)
      else this.#checked.delete(id)
      if (now === undefined || now === word) return false
      this.#removed.set(key, word)
      this.#words!.delete(key)
      return true
    }
  }
  /** The user's yes. It counts once `save` has it on the disk. */
  async give(id: string, save: () => boolean): Promise<'given' | 'taken' | 'changed' | 'unread' | 'unsaved'> {
    const mine = Symbol(), key = digest(id)
    const epoch = this.#epoch(id)
    if (epoch === undefined) return 'unsaved'
    let before: string | undefined
    if (this.#file) try {
      const disk = this.#disk()
      if (!disk) return 'unsaved'
      before = disk.get(key)
    } catch { return 'unsaved' }
    this.#asked.set(id, mine)
    let round = this.#round
    const word = await this.#stamp(id, epoch)
    while (round !== this.#round) {
      round = this.#round
      if (await this.#stamp(id, epoch) !== word) return 'changed'
    }
    if (this.#asked.get(id) !== mine) return 'taken'
    if (epoch !== this.#epoch(id)) return 'changed'
    if (word === undefined) return 'unread'
    const words = this.#read()
    if (!words) return 'unsaved'
    const adding = this.#adding = { id, epoch, key, word, before, changed: false }
    try { if (!save()) return 'unsaved' } finally { this.#adding = undefined }
    if (adding.changed) return 'changed'
    words.set(key, word)
    this.#removed.delete(key)
    this.#checked.set(id, epoch)
    return 'given'
  }
  /** The user's no. */
  take(id: string, switched = false): void {
    this.#asked.delete(id)
    this.#checked.delete(id)
    // A file that cannot be read now could bring the word back later. Then nobody stays confirmed.
    this.#words = this.#read() ?? new Map()
    const key = digest(id)
    // Explicit withdrawal always clears the current word. A delayed switch retry must not erase a later grant.
    if (!switched) this.#removed.set(key, undefined)
    else if (!this.#removed.has(key)) this.#removed.set(key, this.#words.get(key))
    this.#words.delete(key)
  }
  /** Accounts that are gone. True when one of them had been confirmed. */
  keepOnly(ids: Iterable<string>): boolean {
    const words = this.#read(), kept = new Set([...ids].map(digest))
    let gone = false
    for (const id of this.#asked.keys()) if (!kept.has(digest(id))) this.#asked.delete(id)
    for (const [id, word] of words ?? []) if (!kept.has(id)) {
      this.#removed.set(id, word)
      gone = words!.delete(id)
    }
    return gone
  }
  write(opts?: FileRetryOptions): boolean {
    if (!this.#file || (!this.#adding && !this.#removed.size)) return true
    // Re-read under the consent lock. Keep withdrawals pending until we can identify the file.
    let disk: Words | undefined
    try { disk = this.#disk() } catch { return false }
    if (!disk) return false
    // The key lookup awaited above can outlast a later withdrawal in a different window.
    const adding = this.#adding
    if (adding && (disk.get(adding.key) !== adding.before || this.#epoch(adding.id) !== adding.epoch)) adding.changed = true
    for (const [key, was] of this.#removed) if (!was || disk.get(key) === was) disk.delete(key)
    if (adding && !adding.changed) disk.set(adding.key, adding.word)
    else if (!this.#removed.size) return true
    if (!writeWords(this.#file, disk, opts)) return false
    this.#removed.clear()
    return true
  }
}
