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

type Words = Map<string, string>
const HEX = /^[a-f0-9]{64}$/
const RETRY_READ_MS = 1_000

/** What the file permits: nothing when it is missing or damaged. Throws when it is there and cannot be read now. */
function readWords(file: string): Words {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return new Map()
  const text = readFileSync(file, 'utf8')
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(text)) } catch { return new Map() }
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
    try { if (![...readWords(file)].some(([id, value]) => words.get(id) !== value)) return false } catch { return false }
    try { writeFileSync(file, data, { flush: true }); return true } catch {}
    try { unlinkSync(file) } catch {}
    return false
  }
}

export class PlanConsent {
  readonly #file: string | undefined
  readonly #stamp: (id: string) => Promise<string | undefined>
  #words: Words | undefined
  #readAt = 0
  // Retry withdrawals only. Replaying a snapshot can restore an account withdrawn in another window.
  readonly #removed = new Map<string, string | undefined>()
  #adding?: { key: string; word: string; before?: string; changed: boolean }
  /** Accounts whose key was seen in this run to be the one the word was given for. */
  readonly #checked = new Set<string>()
  /** Any key or provider may have changed: what was being looked at then is looked at again. */
  #round = 0
  /** The user's latest word on an account, while a key is still being read for an earlier one. */
  readonly #asked = new Map<string, symbol>()

  /** `stamp`: account, provider, address and key in one text. Undefined while the key cannot be read, or is no plan's key. */
  constructor(file: string | undefined, stamp: (id: string) => Promise<string | undefined>) {
    this.#file = file
    this.#stamp = async id => { try { const s = await stamp(id); return s && digest([id, s]) } catch { return undefined } }
    if (file === undefined) this.#words = new Map()
  }

  #read(): Words | undefined {
    if (this.#words || Date.now() - this.#readAt < RETRY_READ_MS) return this.#words
    this.#readAt = Date.now()
    try { return this.#words = readWords(this.#file!) } catch { return undefined }
  }
  /** The user said so for this account, and nothing seen since speaks against it. */
  has(id: string): boolean { return this.#read()?.has(digest(id)) === true }
  /** …and its key was seen to be the same. Only then may anything be sent. */
  holds(id: string): boolean { return this.#checked.has(id) && this.has(id) }
  /** A window may have withdrawn permission after we acquired a seat. A read error must also stop this send. */
  current(id: string): boolean {
    if (!this.holds(id)) return false
    if (!this.#file) return true
    const key = digest(id)
    try {
      if (readWords(this.#file).get(key) === this.#words!.get(key)) return true
    } catch { return false }
    this.#words!.delete(key)
    this.#checked.delete(id)
    return false
  }
  matches(id: string, stamp: string): boolean {
    return this.#read()?.get(digest(id)) === digest([id, stamp])
  }
  cancelPending(id: string): void { this.#asked.delete(id) }
  /** Look at every key again before the next request. Nobody loses a word by it. */
  recheck(): void { this.#round++; this.#checked.clear() }

  /** Looks at the key. True: the word no longer stands, because the key or the provider is another one. */
  async check(id: string): Promise<boolean> {
    for (;;) {
      const word = this.#read()?.get(digest(id)), round = this.#round
      if (word === undefined) return false
      const now = await this.#stamp(id)
      if (round !== this.#round || this.#words?.get(digest(id)) !== word) continue
      if (now === word) this.#checked.add(id)
      else this.#checked.delete(id)
      if (now === undefined || now === word) return false
      this.#removed.set(digest(id), word)
      this.#words!.delete(digest(id))
      return true
    }
  }
  /** The user's yes. It counts once `save` has it on the disk. */
  async give(id: string, save: () => boolean): Promise<'given' | 'taken' | 'changed' | 'unread' | 'unsaved'> {
    const mine = Symbol(), key = digest(id)
    let before: string | undefined
    try { before = this.#file ? readWords(this.#file).get(key) : undefined } catch { return 'unsaved' }
    this.#asked.set(id, mine)
    let round = this.#round
    const word = await this.#stamp(id)
    while (round !== this.#round) {
      round = this.#round
      if (await this.#stamp(id) !== word) return 'changed'
    }
    if (this.#asked.get(id) !== mine) return 'taken'
    if (word === undefined) return 'unread'
    const words = this.#read()
    if (!words) return 'unsaved'
    const adding = this.#adding = { key, word, before, changed: false }
    try { if (!save()) return 'unsaved' } finally { this.#adding = undefined }
    if (adding.changed) return 'changed'
    words.set(key, word)
    this.#removed.delete(key)
    this.#checked.add(id)
    return 'given'
  }
  /** The user's no. */
  take(id: string): void {
    this.#asked.delete(id)
    this.#checked.delete(id)
    // A file that cannot be read now could bring the word back later. Then nobody stays confirmed.
    this.#words = this.#read() ?? new Map()
    this.#removed.set(digest(id), undefined)
    this.#words.delete(digest(id))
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
    let disk: Words
    try { disk = readWords(this.#file) } catch {
      if (this.#adding) return false
      // The previous file may grant an account we just withdrew. Replace it even if we cannot read it.
      disk = new Map()
    }
    // The key lookup awaited above can outlast a later withdrawal in a different window.
    const adding = this.#adding
    if (adding && disk.get(adding.key) !== adding.before) adding.changed = true
    for (const [key, was] of this.#removed) if (!was || disk.get(key) === was) disk.delete(key)
    if (adding && !adding.changed) disk.set(adding.key, adding.word)
    else if (!this.#removed.size) return true
    if (!writeWords(this.#file, disk, opts)) return false
    this.#removed.clear()
    return true
  }
}
