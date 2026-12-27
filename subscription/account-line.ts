/** DeepSeek account login line: constants, provider choice, wallet meter, and the Messages send gate.
 *
 * Smart Flash never reads credentials, never calls `deepseekAuth` and never logs what `getBalance` returns: it only
 * watches the local account state and asks DSH's own `deepseekAccount` service for the balance. Registration alone cannot
 * prove that the header hook still runs before fetch. Only use a checked build, with both hooks and synchronous abort. */
import type { Context } from '@deepseek-ai/cordis'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { ACCOUNT_PROVIDER } from './channels.ts'
import type { NoteDifference } from './differences.ts'
import { waitFor } from './wait-for.ts'

export { ACCOUNT_PROVIDER }
export const ACCOUNT_MODEL = 'deepseek-flash'
export const ACCOUNT_URL = 'https://api.deepseek.com/anthropic'
export const ACCOUNT_HOST = 'api.deepseek.com'
export const MESSAGES_PROVIDERS: ReadonlySet<string> = new Set([ACCOUNT_PROVIDER])
const VERIFIED_DSH_VERSIONS = new Set(['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1'])
export const GATE_HEADER = 'x-deepseek-harness-smart-flash-gate'
/** Registered as a request field so a refusal collides with the base body's `model` (DSH throws before fetch). */
export const GATE_FIELD = 'model'
export const GATE_REFUSED_VALUE = 'smart-flash-refused'
export const GATE_STOP: unique symbol = Symbol.for('smart-flash/messages-gate-stop') as never

export interface MessagesPrepareRequest {
  readonly hostname: string
  readonly body: Readonly<Record<string, unknown>>
  readonly sessionId?: string
  readonly purpose?: string
  readonly signal: AbortSignal
}
export interface MessagesHeaderRequest {
  readonly sessionId?: string
  readonly purpose?: string
  readonly signal?: AbortSignal
}
export interface MessagesGateHandlers {
  prepare(request: MessagesPrepareRequest): { value: string } | undefined
  header(request: MessagesHeaderRequest): undefined
  excludeLog(): boolean
}
export interface MessagesGateLike { arm(ctx: Context, handlers: MessagesGateHandlers): void; armed(): boolean; broken(why: string): void }
export type WalletMeter = { eligible: boolean; reason?: 'OFFICIAL_BALANCE_INSUFFICIENT'; quotaUnknown?: true; balanceCny?: number; balanceUsd?: number }
export interface AccountLine { ready(): boolean; signedIn(): boolean; balance(signal: AbortSignal): Promise<WalletMeter> }

/** Which provider carries the official-balance route (DESIGN §8). API Key wins when both are configured.
 * When `lockedProvider` is locked to an API-key provider (non-wallet), deleting that provider from `piRows`
 * returns `undefined` instead of silently falling back to `ACCOUNT_PROVIDER` (INV-04.4). Locked to the signed-in account,
 * it is that account or nothing: signing out never moves the payment to an API key. */
export function officialProvider(
  ref: string | undefined,
  piRows: Readonly<Record<string, unknown>> | undefined,
  accountReady: boolean,
  lockedProvider?: string,
): string | undefined {
  const r = ref ?? 'deepseek'
  if (lockedProvider === ACCOUNT_PROVIDER) return accountReady ? ACCOUNT_PROVIDER : undefined
  if (lockedProvider) {
    if (!piRows || !Object.hasOwn(piRows, lockedProvider)) return undefined
    const target = ref ?? lockedProvider
    if (target === ACCOUNT_PROVIDER) return undefined
    return Object.hasOwn(piRows, target) ? target : undefined
  }
  if (r === ACCOUNT_PROVIDER) return accountReady ? ACCOUNT_PROVIDER : undefined
  if (piRows && Object.hasOwn(piRows, r)) return r
  if ((r === 'deepseek' || r === 'deepseek-official') && accountReady) return ACCOUNT_PROVIDER
  return undefined
}

/** Self-check that Node's AbortSignal.any propagates an abort synchronously (DESIGN §3.4). */
export function abortPropagates(): boolean {
  const c = new AbortController()
  const chain = AbortSignal.any([AbortSignal.any([AbortSignal.any([c.signal, new AbortController().signal])]), new AbortController().signal])
  c.abort(new Error('probe'))
  return chain.aborted === true
}

/** Turn `deepseekAccount.getBalance`'s answer into a meter (DESIGN §5). Failed and missing readings throw, never zero. */
export function walletMeter(detail: unknown): WalletMeter {
  if (detail === null || detail === undefined) throw Error('ACCOUNT_SIGNED_OUT')
  if (typeof detail !== 'object') throw Error('BALANCE_UNREADABLE')
  const d = detail as Record<string, unknown>
  if (d.status !== 'ready') throw Error('BALANCE_UNREADABLE')
  const wallets: unknown[] = [
    ...(Array.isArray(d.value) ? d.value : []),
    ...(Array.isArray(d.bonusWallets) ? d.bonusWallets : []),
  ]
  let cny = 0
  let usd = 0
  let sawCny = false
  let sawUsd = false
  for (const wallet of wallets) {
    if (wallet === null || typeof wallet !== 'object') continue
    const w = wallet as Record<string, unknown>
    const currency = w.currency
    if (currency !== 'CNY' && currency !== 'USD') continue
    const n = Number(w.balance)
    if (!Number.isFinite(n)) continue
    if (currency === 'CNY') { cny += n; sawCny = true } else { usd += n; sawUsd = true }
  }
  if (!sawCny && !sawUsd) return { eligible: true, quotaUnknown: true }
  const balances: Pick<WalletMeter, 'balanceCny' | 'balanceUsd'> = {
    ...(sawCny ? { balanceCny: cny } : {}),
    ...(sawUsd ? { balanceUsd: usd } : {}),
  }
  if (cny > 0 || usd > 0) return { eligible: true, ...balances }
  return { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', ...balances }
}

/** Undo a host registration if it handed back an undo: sync or async, called at most once per arm, never throws. */
function release(undo: unknown): void {
  if (typeof undo !== 'function') return
  try { void Promise.resolve((undo as () => unknown)()).catch(() => {}) } catch { /* the host's scope cleans up too */ }
}

/** The Messages-line send gate: arm once the host checks pass; stay off otherwise (DESIGN §3.4). */
export class MessagesGate implements MessagesGateLike {
  #ext = false
  #log = false
  #broken = false
  #ctx?: Context
  readonly #noteDiff?: NoteDifference
  readonly #onChange?: () => void

  constructor(options?: { noteDiff?: NoteDifference; onChange?: () => void }) {
    this.#noteDiff = options?.noteDiff
    this.#onChange = options?.onChange
  }

  #note(kind: 'host_api_changed', line: string, expected: string, observed: string): void {
    try { this.#noteDiff?.(kind, line, expected, observed) } catch { /* a difference recorder never stops the gate */ }
  }

  arm(ctx: Context, h: MessagesGateHandlers): void {
    this.#ctx = ctx
    if (!VERIFIED_DSH_VERSIONS.has(APP_IDENTITY.version)) {
      this.#note('host_api_changed', 'deepseek-account', 'checked Messages send order', 'DSH ' + String(APP_IDENTITY.version).slice(0, 24))
      return
    }
    if (!abortPropagates()) {
      this.#note('host_api_changed', 'dsh', 'AbortSignal.any synchronous', 'late')
      return
    }
    ctx.inject(['deepseekLlmApiExtensions'], scope => {
      const reg = (scope as any).deepseekLlmApiExtensions
      if (typeof reg?.register !== 'function' || typeof reg?.registerHeader !== 'function') {
        this.#note('host_api_changed', 'deepseek-account', 'ctx.deepseekLlmApiExtensions.register', 'missing')
        return
      }
      let undo: unknown, undoHeader: unknown
      try {
        undo = reg.register(GATE_FIELD, { prepare: (r: MessagesPrepareRequest) => h.prepare(r) })
        undoHeader = reg.registerHeader(GATE_HEADER, { value: (r: MessagesHeaderRequest) => h.header(r) })
      } catch {
        release(undoHeader); release(undo)
        this.#note('host_api_changed', 'deepseek-account', 'ctx.deepseekLlmApiExtensions.register', 'refused')
        return
      }
      this.#ext = true
      this.#onChange?.()
      scope.effect(() => () => { this.#ext = false; release(undoHeader); release(undo); this.#onChange?.() }, 'smart-flash: messages gate')
    })
    ctx.inject(['sessionLogDeepSeek'], scope => {
      const svc = (scope as any).sessionLogDeepSeek
      if (typeof svc?.registerExclusion !== 'function') {
        this.#note('host_api_changed', 'deepseek-account', 'ctx.sessionLogDeepSeek.registerExclusion', 'missing')
        return
      }
      let undoLog: unknown
      try {
        undoLog = svc.registerExclusion(() => h.excludeLog())
      } catch {
        this.#note('host_api_changed', 'deepseek-account', 'ctx.sessionLogDeepSeek.registerExclusion', 'refused')
        return
      }
      this.#log = true
      this.#onChange?.()
      scope.effect(() => () => { this.#log = false; release(undoLog); this.#onChange?.() }, 'smart-flash: session-log exclusion')
    })
  }

  armed(): boolean {
    return !this.#broken && this.#ext && (this.#ctx?.get('sessionLogDeepSeek') === undefined || this.#log)
  }

  broken(why: string): void {
    if (this.#broken) return
    this.#broken = true
    this.#note('host_api_changed', 'deepseek-account', 'messages gate holds', String(why).slice(0, 48))
    this.#onChange?.()
  }
}

/** The account login line: local sign-in state, adapter presence and armed gate make it ready; balance reads are lazy. */
export function createAccountLine(ctx: Context, deps: { gate: MessagesGateLike; enabled: () => boolean; onChange?: () => void; noteDiff?: NoteDifference }): AccountLine {
  let signedIn = false
  const hasAdapter = (): boolean => {
    try { return ctx.llm.listProviders().some(p => p.id === ACCOUNT_PROVIDER) } catch { return false }
  }
  let adapter = hasAdapter()
  ctx.on('llm/adapters-updated', () => {
    const n = hasAdapter()
    if (n !== adapter) { adapter = n; deps.onChange?.() }
  })
  ctx.inject(['deepseekAccount'], scope => {
    const svc = (scope as any).deepseekAccount
    if (typeof svc?.watchState !== 'function') {
      deps.noteDiff?.('host_api_changed', 'deepseek-account', 'ctx.deepseekAccount.watchState', 'missing')
      return
    }
    const life = new AbortController()
    scope.effect(() => () => { life.abort(); if (signedIn) { signedIn = false; deps.onChange?.() } }, 'smart-flash: account state')
    // DSH's account state, read for as long as Smart Flash is loaded (0.3.5):
    // - F9: nothing that arrives after unload counts;
    // - F8: a stream that breaks (the credential store unreadable once) is read again, 1 s, 2 s … at most 60 s apart;
    // - F7: every 「signed in」 DSH sends is a fresh chance for the lines (DSH coalesces sign-out + sign-in into one), as a
    //   change of sign-in is. It never turns the official switch on: lines.invalidateProviders() leaves `enabled` alone.
    void (async () => {
      let wait = 1_000
      while (!life.signal.aborted) {
        try {
          for await (const u of svc.watchState(life.signal) as AsyncIterable<unknown>) {
            if (life.signal.aborted) return
            wait = 1_000
            const n = (u as { state?: { status?: unknown } } | null | undefined)?.state?.status === 'credential-stored'
            if (n !== signedIn || n) { signedIn = n; deps.onChange?.() }
          }
        } catch {
          if (life.signal.aborted) return
          if (signedIn) { signedIn = false; deps.onChange?.() }
        }
        await waitFor(undefined, { ms: wait, signal: life.signal })
        wait = Math.min(wait * 2, 60_000)
      }
    })()
  })
  return {
    ready: () => signedIn && adapter && deps.gate.armed(),
    signedIn: () => signedIn,
    async balance(signal: AbortSignal): Promise<WalletMeter> {
      if (!deps.enabled()) throw Error('OFFICIAL_OFF')
      const svc = ctx.get('deepseekAccount') as any
      if (typeof svc?.getBalance !== 'function') throw Error('ACCOUNT_SERVICE_MISSING')
      signal.throwIfAborted()
      const meta = { version: APP_IDENTITY.version, locale: 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }
      const answer = await waitFor<unknown>(Promise.resolve(svc.getBalance(meta)), { signal })
      signal.throwIfAborted() // a late answer is discarded
      return walletMeter(answer)
    },
  }
}
