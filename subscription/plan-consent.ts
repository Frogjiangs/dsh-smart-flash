/** Some plans can also bill: MiniMax takes from a paid credit pack once the plan is used up, Tencent's enterprise plan
 * goes on by the token. No usage page says which it is, so the user says it, account by account, and nothing is sent
 * before. The word covers one account with one key at one provider. It is kept in plan-consent.json, as digests only. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CATALOG_UNREADABLE_REASON } from './failures.ts'
import { asObject, renameWithRetry, withJournalLock, writeDurableFile, type FileRetryOptions } from './files.ts'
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
const WRONG_KIND = Symbol('wrong-kind'), BAD_CHARS = Symbol('bad-chars'), CATALOG_UNREADABLE = Symbol('catalog-unreadable')

// Keep host error messages free of `sk-` stubs so client secret-redaction never drops them;
// the client UI enriches these exact messages with the required key prefix.
const PLAN_KEY_WRONG_KIND: Readonly<Record<string, string>> = {
  'bearer-sk-ss-v1': '这把不是订阅密钥（不能用按量或管理密钥）。请到 DSH「设置 → 模型」换成订阅专用密钥后再勾。',
  'bearer-sk-tp': '这把不是腾讯云套餐专用密钥（不能用按量密钥）。请到 DSH「设置 → 模型」更换后再勾。',
  'bearer-sk-sp': '这把不是百炼套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。',
  'bearer-sk-cp': '这把不是 MiniMax 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。',
  'bearer-sk-kimi': '这把不是 Kimi Code 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。',
  'bearer-tp': '这把不是小米个人版套餐专用密钥（需要 tp- 开头）。请到 DSH「设置 → 模型」更换后再勾。',
}
export const wrongPlanKeyMessage = (kind?: string, mode: boolean | 'catalog' = false): string =>
  mode === 'catalog' ? CATALOG_UNREADABLE_REASON + '。'
    : mode ? '这把密钥里有空格、换行或其他不能用的字符。请到 DSH「设置 → 模型」重新粘贴后再勾。'
      : (kind && Object.hasOwn(PLAN_KEY_WRONG_KIND, kind) ? PLAN_KEY_WRONG_KIND[kind]!
        : '这把密钥类型不对（不能用管理密钥或按量专用密钥）。请到 DSH「设置 → 模型」核对并更换后再勾。')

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
  readonly #stamp: (id: string, epoch: number, existing?: string) => Promise<string | typeof WRONG_KIND | typeof BAD_CHARS | typeof CATALOG_UNREADABLE | undefined>
  readonly #manualOnly: (id: string) => boolean
  readonly #epoch: (id: string) => number | undefined
  #words: Words | undefined
  #readAt = 0
  // Retry withdrawals only. Replaying a snapshot can restore an account withdrawn in another window.
  readonly #removed = new Map<string, string | undefined>()
  readonly #withdrawals = new Map<string, { id: string; epoch: number; marker: string; previous: string | undefined }>()
  /** Last verified identity, for taking a grant back while SQLite is unreadable. Never used to grant access. */
  readonly #approved = new Map<string, { epoch: number; word: string }>()
  #adding?: { id: string; epoch: number; key: string; word: string; before?: string; changed: boolean }
  /** Accounts whose key was seen in this run to be the one the word was given for. */
  readonly #checked = new Map<string, number>()
  /** Any key or provider may have changed: what was being looked at then is looked at again. */
  #round = 0
  /** The user's latest word on an account, while a key is still being read for an earlier one. */
  readonly #asked = new Map<string, symbol>()

  /** `stamp`: account, provider, address and key in one text. Undefined while the key cannot be read, or is no plan's key. */
  constructor(file: string | undefined, stamp: (id: string, checking: boolean) => Promise<string | undefined>,
    epoch?: (id: string) => number, manualOnly: (id: string) => boolean = () => false) {
    this.#manualOnly = manualOnly
    this.#file = file
    this.#epoch = id => { try { return epoch ? epoch(id) : 0 } catch { return undefined } }
    this.#stamp = async (id, generation, existing) => {
      try {
        const s = await stamp(id, existing !== undefined)
        return s && this.#word(id, s, generation, existing)
      } catch (err) {
        if (existing !== undefined) return undefined
        const code = (err as { code?: unknown } | null)?.code
        if (code === 'INVALID_CREDENTIAL_CHARS') return BAD_CHARS
        if (code === 'INVALID_CREDENTIAL_KIND') return WRONG_KIND
        return err instanceof Error && err.message === 'CATALOG_UNREADABLE' ? CATALOG_UNREADABLE : undefined
      }
    }
    if (file === undefined) this.#words = new Map()
  }

  /** Prior approval already covered the manually selected models. A new, narrower grant must not authorize
   * the retired automatic model on downgrade. The file format and other providers' grants stay unchanged. */
  #word(id: string, stamp: string, epoch: number, existing?: string): string {
    const word = wordFor(id, stamp, epoch)
    return this.#manualOnly(id) && word !== existing ? digest([word, 'manual-models-only']) : word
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
  has(id: string): boolean {
    const key = digest(id), words = this.#read()
    if (!words?.has(key) || this.#withdrawals.has(key)) return false
    const checked = this.#checked.get(id)
    if (checked === undefined) return true // The account exists, but its key still has to be checked.
    const epoch = this.#epoch(id)
    if (epoch === undefined) return false
    if (epoch === checked && !this.#marked(id, epoch)) return true
    this.#checked.delete(id)
    words.delete(key)
    return false
  }
  /** …and its key was seen to be the same. Only then may anything be sent. */
  holds(id: string): boolean { return this.#checked.has(id) && this.has(id) }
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
    if (epoch === undefined || this.#marked(id, epoch)) return false
    const existing = this.#read()?.get(digest(id))
    return existing === this.#word(id, stamp, epoch, existing) && this.#stillSaved(id)
  }
  cancelPending(id: string): void { this.#asked.delete(id) }
  lastApproval(id: string): number | undefined {
    const prior = this.#approved.get(id)
    return prior && prior.word === this.#words?.get(digest(id)) ? prior.epoch : undefined
  }
  #verified(id: string, epoch: number, word: string) {
    this.#checked.set(id, epoch)
    this.#approved.set(id, { epoch, word })
  }
  /** Check the plan revision after reading the file. Otherwise a settings notice can import a new
   * account's word into an old row just before that row is removed. */
  recheck(ids: Iterable<string> = [], current: () => boolean = () => true): boolean {
    this.#round++
    this.#checked.clear()
    let disk: Words | undefined
    if (this.#file && !this.#adding) {
      try { disk = this.#disk() } catch { /* current() blocks sends while the file is unreadable. */ }
    }
    if (!current()) return false
    this.committed()
    if (!disk) return true
    this.#words ??= disk
    for (const [key, previous] of this.#removed) if (previous && previous !== disk.get(key)) this.#removed.delete(key)
    for (const [key, word] of this.#words) if (disk.get(key) !== word) this.#words.delete(key)
    for (const id of ids) {
      const key = digest(id), word = disk.get(key)
      if (word && !this.#removed.has(key) && !this.#withdrawals.has(key)) this.#words.set(key, word)
    }
    return true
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
      const now = await this.#stamp(id, epoch, word)
      if (round !== this.#round || this.#words?.get(key) !== word) continue
      if (now === word && epoch === this.#epoch(id)) this.#verified(id, epoch, word)
      else this.#checked.delete(id)
      if (now === undefined || now === WRONG_KIND || now === BAD_CHARS || now === CATALOG_UNREADABLE || now === word) return false
      this.#removed.set(key, word)
      this.#words!.delete(key)
      return true
    }
  }
  /** The user's yes. It counts once `save` has it on the disk. */
  async give(id: string, save: () => boolean, expected?: number): Promise<'given' | 'taken' | 'changed' | 'unread' | 'wrong-kind' | 'bad-chars' | 'catalog' | 'unsaved'> {
    const mine = Symbol(), key = digest(id)
    if (this.#withdrawals.has(key)) this.committed()
    const epoch = this.#epoch(id)
    if (epoch === undefined) return 'unsaved'
    if ((expected !== undefined && expected !== epoch) || this.#marked(id, epoch) || this.#withdrawals.has(key)) return 'changed'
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
    if (epoch !== this.#epoch(id) || this.#marked(id, epoch)) return 'changed'
    if (word === undefined) return 'unread'
    if (word === WRONG_KIND) return 'wrong-kind'
    if (word === BAD_CHARS) return 'bad-chars'
    if (word === CATALOG_UNREADABLE) return 'catalog'
    const words = this.#read()
    if (!words) return 'unsaved'
    const adding = this.#adding = { id, epoch, key, word, before, changed: false }
    try { if (!save()) return 'unsaved' } finally { this.#adding = undefined }
    if (adding.changed) return 'changed'
    words.set(key, word)
    this.#removed.delete(key)
    this.#verified(id, epoch, word)
    return 'given'
  }
  // Publish a withdrawal before waiting for the database. No account name, credential or word is stored here.
  // The marker belongs to one generation only. An old process cannot withdraw a replacement account.
  #marker(id: string, epoch: number) {
    return join(dirname(this.#file!), 'consent-off-' + digest([id, epoch]) + '.pending')
  }
  #marked(id: string, epoch: number): boolean {
    if (!this.#file) return false
    try { return !!lstatSync(this.#marker(id, epoch), { throwIfNoEntry: false }) } catch { return true }
  }
  withdraw(id: string, epoch?: number): void {
    const key = digest(id), prior = this.#approved.get(id)
    let previous = prior && prior.epoch === epoch ? prior.word : undefined
    this.take(id)
    const file = this.#file
    if (!file || epoch === undefined) return
    // A cold window can withdraw before it has read the key. A retry can remove only the exact
    // digest seen before the generation advanced. Reading it never authorizes a send.
    if (!previous) try {
      const word = this.#disk()?.get(key)
      if (word && this.#epoch(id) === epoch) previous = word
    } catch { /* The marker and generation still revoke the old permission. */ }
    const marker = this.#marker(id, epoch)
    this.#withdrawals.set(key, { id, epoch, marker, previous })
    try { writeFileSync(marker, '', { flag: 'wx', mode: 0o600, flush: true }) } catch { /* Try SQLite even if this file is not writable. */ }
    // 0.9.2 does not read pending markers. Remove just this grant before waiting for the account database:
    // a rollback may start before this process can advance the generation. Keep the marker until it does.
    withJournalLock(file, () => {
      const disk = this.#disk(), now = this.#epoch(id)
      if (!disk || (now !== epoch && !(now === undefined && previous && disk.get(key) === previous))) return false
      return !disk.delete(key) || writeWords(file, disk)
    })
  }
  /** Finish an interrupted withdrawal on restart, even if the old word is still on disk. */
  recover(id: string): boolean {
    if (!this.#file || this.#withdrawals.has(digest(id))) return false
    const epoch = this.#epoch(id)
    if (epoch === undefined) return false
    try { if (!lstatSync(this.#marker(id, epoch), { throwIfNoEntry: false })) return false } catch { return false }
    this.withdraw(id, epoch)
    return true
  }
  pending(id: string): boolean {
    const withdrawal = this.#withdrawals.get(digest(id))
    if (!withdrawal) return false
    const epoch = this.#epoch(id)
    return epoch === undefined || epoch === withdrawal.epoch
  }
  /** Called under the SQLite writer lock. A retry must skip any newer generation. */
  withdrawn(): string[] {
    const ids: string[] = []
    for (const w of this.#withdrawals.values()) {
      const epoch = this.#epoch(w.id)
      if (epoch === undefined) throw Error('Cannot verify the account generation')
      if (epoch === w.epoch) ids.push(w.id)
    }
    return ids
  }
  committed(): void {
    for (const [key, w] of this.#withdrawals) {
      const current = this.#epoch(w.id)
      if (current === undefined || current === w.epoch) continue
      if (this.#removed.has(key)) {
        if (w.previous) this.#removed.set(key, w.previous)
        else this.#removed.delete(key)
      }
      try { unlinkSync(w.marker) } catch { /* An old generation cannot grant permission. */ }
      this.#withdrawals.delete(key)
    }
  }
  /** The user's no. */
  take(id: string, switched = false): void {
    this.#asked.delete(id)
    this.#checked.delete(id)
    this.#approved.delete(id)
    // A file that cannot be read now could bring the word back later. Then nobody stays confirmed.
    this.#words = this.#read() ?? new Map()
    const key = digest(id)
    // Explicit withdrawal always clears the current word. A delayed switch retry must not erase a later grant.
    if (!switched) this.#removed.set(key, undefined)
    else if (!this.#removed.has(key) && this.#words.has(key)) this.#removed.set(key, this.#words.get(key))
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
    const file = this.#file
    if (!file || (!this.#adding && !this.#removed.size)) return true
    return withJournalLock(file, () => this.#writeLocked(file, opts), opts?.maxWaitMs !== undefined)
  }
  #writeLocked(file: string, opts?: FileRetryOptions): boolean {
    // Re-read under the consent lock. Keep withdrawals pending until we can identify the file.
    let disk: Words | undefined
    try { disk = this.#disk() } catch { return false }
    if (!disk) return false
    // The key lookup awaited above can outlast a later withdrawal in a different window.
    const adding = this.#adding
    if (adding && (disk.get(adding.key) !== adding.before || this.#epoch(adding.id) !== adding.epoch
      || this.#marked(adding.id, adding.epoch))) adding.changed = true
    const size = disk.size
    for (const [key, was] of this.#removed) {
      const pending = this.#withdrawals.get(key)
      if (pending && this.#epoch(pending.id) !== pending.epoch) {
        // The database may have invalidated this exact grant while the file was busy. Never delete a later one.
        if (pending.previous && disk.get(key) === pending.previous) disk.delete(key)
        continue
      }
      if (!was || disk.get(key) === was) disk.delete(key)
    }
    if (adding && !adding.changed) disk.set(adding.key, adding.word)
    else if (disk.size === size) { this.#removed.clear(); return true }
    if (!writeWords(file, disk, opts)) return false
    this.#removed.clear()
    return true
  }
}
