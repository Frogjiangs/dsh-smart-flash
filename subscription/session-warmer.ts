/**
 * L5 全会话无污染缓存保温（默认开启、订阅专用、零写盘、零循环依赖）。
 * 内存登记主对话/子智能体/T3 订阅快照（LRU<=64），空闲满一个间隔轻触 1 token（各家间隔见 profiles/cache-life.ts，没测过的 4 分钟），最长连续空闲 3 小时止停。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmCallConfig, RequestMessage, TokenUsage } from '@deepseek-ai/dsh-llm'
import { customBaseURL, isOfficialBalanceRoute, needsPlanKey, type BillingKind, type ChannelRegistry } from './channels.ts'
import { LIVE_MODEL, type KeepWarmSkip, type LiveAcquireHandover, type LiveKeepWarm, type LiveLease, type LiveMeter, type LiveRoute, type SendAuthorization } from './contracts.ts'
import { isEphemeralAuxSessionId } from './dsh-compat.mjs'
import { projectLiveHistory, type LiveOrigin } from './history.ts'
import type { Lines } from './lines.ts'
import { ACCOUNT_PROVIDER, DEEPSEEK_PROVIDER } from './profiles/builtin.ts'
import { WARM_EVERY_MS } from './profiles/cache-life.ts'
import { nearlyUsed } from './profiles/gateway-policy.ts'
import { SESSION_HEADER, authorizeSend, normalizeBaseURL, sessionToken } from './send-gate.ts'
import { waitFor } from './wait-for.ts'

// A ping costs 1/50 of rereading the chat. Stop before the pings cost more than one reread.
export const DEFAULT_WARM_INTERVAL_MS = 240_000, DEFAULT_WARM_MAX_IDLE_MS = 10_800_000, DEFAULT_WARM_BG_MAX_IDLE_MS = 900_000
export const DEFAULT_WARM_MIN_TOKENS = 4_000, DEFAULT_WARM_MAX_SESSIONS = 64, DEFAULT_WARM_TIMEOUT_MS = 60_000
const MAX_OUTPUT_CHUNKS = 8, MAX_HARD_FAILURES = 3

export interface WarmTarget {
  readonly sessionId: string; readonly endpointId: string; readonly route: LiveRoute; readonly provider: string
  readonly model: string; readonly baseURL: string; readonly billing: BillingKind; readonly messages: readonly RequestMessage[]
  readonly replayEpoch?: string; readonly replayOrigins?: readonly LiveOrigin[]
  readonly inputTokens: number; readonly system?: string; readonly temperature?: number; readonly request?: GenerateOptions; readonly logicalModel?: string; readonly background?: boolean
}
export interface SessionWarmerOptions {
  readonly enabled?: boolean; readonly intervalMs?: number; readonly maxIdleMs?: number; readonly minTokens?: number
  readonly minPayloadChars?: number; readonly maxSessions?: number; readonly warmTimeoutMs?: number; readonly now?: () => number
}
export type SessionWarmerAcquire = (
  sessionId: string, signal: AbortSignal, required: string | undefined, purpose: 'cache-warm', opts: LiveAcquireHandover & { readonly background?: boolean },
) => Promise<LiveLease>
type WarmAccount = { id: string; provider: string; route: string; ref: string; url?: string }
type Accounts = ReadonlyMap<string, WarmAccount>
export interface SessionWarmerDeps {
  readonly ctx: Pick<Context, 'llm'> & Partial<Pick<Context, 'on'>>; readonly registry: ChannelRegistry; readonly acquire: SessionWarmerAcquire; readonly options?: SessionWarmerOptions
  readonly onChange?: () => void
  readonly sharedSwitch?: {
    readKeepWarmState(): { on: boolean | undefined; offEpoch: number }
    watchKeepWarm(changed: () => void): () => void
  }
  readonly accounts?: (fresh: boolean) => (WarmAccount & { enabled: boolean })[]
  readonly quotaOf?: (sessionId: string, endpointId: string, model?: string) => { spent?: boolean; meter?: LiveMeter }
}

// The host owns one Lines instance per plugin context. A session's menu may change after touch().
const warmLines = new WeakMap<SessionWarmerDeps['ctx'], Pick<Lines, 'view'>>()
export function attachWarmLines(ctx: SessionWarmerDeps['ctx'], lines: Pick<Lines, 'view'>): void {
  warmLines.set(ctx, lines)
}
type Entry = WarmTarget & { touchedAt: number; nextAt: number; failures: number; accounts?: Accounts }
type WireTicket = { authorize?: SendAuthorization; lease: LiveLease; logicalModel?: string; sessionId: string; signal: AbortSignal; calls: number; admitted: boolean; quota?: boolean }
type ActiveRun = { readonly sessionId: string; readonly stop: AbortController; yielded: boolean; destination?: WarmAccount }
function textChars(messages: readonly RequestMessage[], system?: string): number {
  let n = typeof system === 'string' ? system.length : 0
  for (const m of messages) {
    if (typeof (m.content as unknown) === 'string') { n += (m.content as unknown as string).length; continue }
    for (const b of m.content) n += b.type === 'text' || b.type === 'reasoning' ? b.text.length : b.type === 'tool-call' ? b.name.length + b.arguments.length : 0
  }
  return n
}

export class SessionWarmer {
  #configured: Accounts = new Map()
  #accounts: Accounts = new Map()
  #requests = new WeakMap<LiveLease, Accounts>()
  readonly #deps: SessionWarmerDeps; readonly #entries = new Map<string, Entry>(); readonly #paused = new Map<string, LiveLease | undefined>()
  readonly #skipped: Partial<Record<KeepWarmSkip, number>> = {}; readonly #wire = new AsyncLocalStorage<WireTicket>()
  readonly #usage = { samples: 0, cacheSamples: 0, input: 0, cacheRead: 0, output: 0 }
  readonly #offHeader?: () => unknown; readonly #now: () => number
  readonly #cfg: { intervalMs?: number; maxIdleMs: number; minTokens: number; minPayloadChars: number; maxSessions: number; warmTimeoutMs: number }
  #enabled: boolean; #running?: ActiveRun; #timer?: ReturnType<typeof setTimeout>; #disposed = false; #warms = 0; #lastWarmAt?: number; #lastHit?: number
  #offEpoch = 0
  #localOff = false

  constructor(deps: SessionWarmerDeps) {
    // 通知界面的回调出错，只丢那一次通知；排期、让路、关掉照样算数。
    this.#deps = { ...deps, onChange: () => { try { deps.onChange?.() } catch { /* 只丢这次通知 */ } } }
    const o = deps.options ?? {}, intervalMs = o.intervalMs === undefined ? undefined : Math.max(1_000, o.intervalMs)
    this.#enabled = o.enabled ?? true; this.#now = o.now ?? (() => Date.now())
    this.#localOff = !this.#enabled
    const shared = deps.sharedSwitch?.readKeepWarmState()
    if (shared) {
      this.#offEpoch = shared.offEpoch
      this.#enabled = this.#enabled && shared.on !== false && shared.offEpoch >= 0
    }
    this.#cfg = {
      ...(intervalMs === undefined ? {} : { intervalMs }), maxIdleMs: Math.max(intervalMs ?? DEFAULT_WARM_INTERVAL_MS, o.maxIdleMs ?? DEFAULT_WARM_MAX_IDLE_MS),
      minTokens: Math.max(0, o.minTokens ?? DEFAULT_WARM_MIN_TOKENS), minPayloadChars: Math.max(0, o.minPayloadChars ?? 0),
      maxSessions: Math.max(1, o.maxSessions ?? DEFAULT_WARM_MAX_SESSIONS), warmTimeoutMs: Math.max(1_000, o.warmTimeoutMs ?? DEFAULT_WARM_TIMEOUT_MS),
    }
    if (typeof deps.ctx.on === 'function') {
      this.#offHeader = deps.ctx.on('llm-pi-ai/request-headers', (req, _h, next) => {
        const t = this.#wire.getStore(); if (t === undefined) return next()
        const ch = this.#deps.registry.get(t.lease.route), url = ch?.custom ? customBaseURL(req.baseURL) : normalizeBaseURL(req.baseURL)
        const okUrl = url !== undefined && url === normalizeBaseURL(t.lease.baseURL) && ch?.billing === 'subscription' && ch.approvedBaseURLs.includes(url)
        if (++t.calls > 1 || req.provider !== t.lease.provider || req.model !== t.lease.model || String(req.sessionId) !== t.sessionId
          || !okUrl || !this.#isSub(t.lease.billing, t.lease.route, t.lease.provider)) throw new Error('session-warmer: refused warm send')
        const headers = next()
        if (!authorizeSend(t, headers, ch)) throw new Error('session-warmer: unverified credential')
        if (ch?.sessionHeader) headers.set(ch.sessionHeader, sessionToken(t.sessionId)); else headers.delete(SESSION_HEADER)
        if (this.#disposed || !this.#enabled || t.signal.aborted || this.#paused.has(t.sessionId) || !this.#admit(t)) throw new Error('session-warmer: yielded')
        t.admitted = true; return headers
      }, { prepend: true })
    }
  }

  #isSub(billing: BillingKind | undefined, route: LiveRoute, provider: string): boolean {
    const p = provider.trim().toLowerCase()
    return billing === 'subscription' && !isOfficialBalanceRoute(route) && this.#deps.registry.get(route)?.billing === 'subscription' && p !== DEEPSEEK_PROVIDER && p !== ACCOUNT_PROVIDER
  }
  #lowQuota(sessionId: string, endpointId: string, model = LIVE_MODEL): boolean {
    const { spent, meter } = this.#deps.quotaOf?.(sessionId, endpointId, model) ?? {}
    if (spent) return true
    // A missing menu model can hide a persisted quota or floor. Check the warmed model before taking a seat.
    const lines = warmLines.get(this.#deps.ctx)
    if (lines && (!meter?.eligible || meter.quotaUnknown || meter.readFailed)) {
      const status = lines.view(sessionId, model === LIVE_MODEL ? undefined : model).endpoints.find(e => e.id === endpointId)?.status?.kind
      if (status === 'quota' || status === 'floor') return true
    }
    return nearlyUsed(meter, this.#now())
  }
  #admit(ticket: WireTicket): boolean {
    // The selected account or its last reading may have changed during acquisition/preparation.
    if (this.#lowQuota(ticket.sessionId, ticket.lease.endpointId, ticket.logicalModel)) { ticket.quota = true; return false }
    return this.#syncSwitch() && !ticket.signal.aborted && ticket.lease.admit()
  }
  #skip(why: KeepWarmSkip): void { this.#skipped[why] = (this.#skipped[why] ?? 0) + 1; this.#deps.onChange?.() }
  #abortRun(yielded: boolean): void { if (!this.#running) return; if (yielded) this.#running.yielded = true; if (!this.#running.stop.signal.aborted) this.#running.stop.abort(new Error('session-warmer stopped')) }
  // Capture only names and references, never credentials. A replacement gets a new
  // object even when the provider and reference names both stay the same.
  accountsChanged(changedRef?: string): void {
    if (this.#configured.size) this.#refreshAccounts(changedRef)
  }
  #refreshAccounts(changedRef?: string, fresh = false): void {
    if (this.#disposed || !this.#deps.accounts) return
    // A preconfigured spare may be enabled later, but never inherit another key's history.
    const configured = new Map<string, WarmAccount>(), next = new Map<string, WarmAccount>()
    for (const { enabled, ...row } of this.#deps.accounts(fresh)) {
      const old = this.#configured.get(row.id)
      const binding = old && changedRef !== row.ref && isDeepStrictEqual(old, row) ? old : row
      configured.set(row.id, binding)
      if (enabled) next.set(row.id, binding)
    }
    this.#configured = configured
    this.#accounts = next
    const dest = this.#running?.destination
    if (dest && next.get(dest.id) !== dest) this.#abortRun(true)
    for (const [id, e] of this.#entries) {
      if (e.accounts?.get(e.endpointId) === next.get(e.endpointId)) continue
      this.#entries.delete(id)
      if (this.#running?.sessionId === id) this.#abortRun(true)
      this.#skip('line')
    }
    this.#arm()
  }
  begin(id: string, lease: LiveLease): void {
    if (!this.#syncSwitch()) { this.forget(id); return }
    this.pause(id)
    this.#refreshAccounts()
    this.#paused.set(id, lease)
    this.#requests.set(lease, this.#configured)
  }
  touch(info: WarmTarget, lease?: LiveLease): void {
    if (this.#disposed || !info.sessionId || isEphemeralAuxSessionId(info.sessionId)) return
    if (!this.#syncSwitch()) { this.forget(info.sessionId); return }
    const accounts = lease && this.#requests.get(lease)
    if (lease && !accounts) return
    if (this.#deps.accounts && !this.#matches(accounts, info)) { this.forget(info.sessionId); return }
    this.#paused.delete(info.sessionId); if (this.#running?.sessionId === info.sessionId) this.#abortRun(true)
    const chars = textChars(info.messages, info.system), tokens = info.inputTokens > 0 ? info.inputTokens : Math.ceil(chars / 3)
    if (!this.#isSub(info.billing, info.route, info.provider) || !info.messages.length || tokens < this.#cfg.minTokens || chars < this.#cfg.minPayloadChars) { this.forget(info.sessionId); return }
    const now = this.#now()
    this.#entries.delete(info.sessionId); this.#entries.set(info.sessionId, { ...info, accounts, touchedAt: now, nextAt: now + this.#every(info), failures: 0 })
    while (this.#entries.size > this.#cfg.maxSessions) { const old = this.#entries.keys().next().value; if (old === undefined) break; this.#entries.delete(old); if (this.#running?.sessionId === old) this.#abortRun(true) }
    this.#deps.onChange?.(); this.#arm()
  }
  #matches(accounts: Accounts | undefined, { endpointId, provider, route }: Pick<LiveLease, 'endpointId' | 'provider' | 'route'>): boolean {
    const account = accounts?.get(endpointId)
    return !!account && account.provider === provider && account.route === route && this.#accounts.get(endpointId) === account
  }
  yieldSeat(): void { this.#abortRun(true) }
  pause(sessionId: string): void {
    if (this.#disposed || !sessionId || this.#paused.has(sessionId)) return
    this.#paused.set(sessionId, undefined); if (this.#running?.sessionId === sessionId) this.#abortRun(true)
    if (this.#entries.has(sessionId)) this.#deps.onChange?.()
    this.#arm()
  }
  resume(sessionId: string): void {
    if (this.#disposed || !sessionId) return; if (this.#paused.delete(sessionId) && this.#entries.has(sessionId)) this.#deps.onChange?.()
    const e = this.#entries.get(sessionId); if (e && e.nextAt <= this.#now()) e.nextAt = this.#now() + this.#again(e); this.#arm()
  }
  forget(sessionId: string): void {
    // A reply already on its way when the chat was archived must not register it again.
    const pending = this.#paused.get(sessionId)
    if (pending) this.#requests.delete(pending)
    this.#paused.delete(sessionId)
    if (this.#entries.delete(sessionId)) this.#deps.onChange?.()
    if (this.#running?.sessionId === sessionId) this.#abortRun(true)
    this.#arm()
  }
  /** A peer can turn the switch off and back on between two reads. A chat queued before that
   * change must never piggyback on the new permission, even if this process slept through OFF. */
  #syncSwitch(): boolean {
    const shared = this.#deps.sharedSwitch
    if (this.#disposed || this.#localOff) return false
    if (!shared) return this.#enabled
    const { on, offEpoch } = shared.readKeepWarmState()
    const enabled = offEpoch >= 0 && on !== false
    if (offEpoch === this.#offEpoch && enabled === this.#enabled) return enabled
    if (!enabled || offEpoch !== this.#offEpoch) {
      this.#entries.clear()
      // A foreground lease leaves #paused before its success hook runs. Invalidate those leases too.
      this.#requests = new WeakMap()
      this.#abortRun(true)
    }
    this.#offEpoch = offEpoch
    this.#enabled = enabled
    this.#deps.onChange?.()
    this.#arm()
    return enabled
  }
  /** An unsaved local OFF wins over the old shared ON. Only the writer acknowledges its own pause. */
  savedOff(): void {
    this.#offEpoch = this.#deps.sharedSwitch?.readKeepWarmState().offEpoch ?? this.#offEpoch
    this.#localOff = false
  }
  setEnabled(on: boolean): LiveKeepWarm {
    this.#localOff = !on
    this.#enabled = on
    this.#deps.onChange?.()
    if (!on) {
      this.#requests = new WeakMap()
      this.#abortRun(true)
    }
    this.#arm()
    return this.status()
  }
  status(sessionId?: string): LiveKeepWarm {
    this.#syncSwitch()
    return {
      on: this.#enabled, measured: true, sessions: this.#entries.size, maxSessions: this.#cfg.maxSessions, minContextTokens: this.#cfg.minTokens,
      maxIdleMs: this.#cfg.maxIdleMs, warms: this.#warms, ...(this.#lastWarmAt !== undefined ? { lastWarmAt: this.#lastWarmAt } : {}),
      ...(this.#warms ? { usage: { ...this.#usage } } : {}),
      ...(this.#lastHit !== undefined ? { lastHit: this.#lastHit } : {}), ...(Object.keys(this.#skipped).length ? { skipped: { ...this.#skipped } } : {}),
      ...(sessionId !== undefined && this.#entries.has(sessionId) ? { here: true as const } : {}),
    }
  }
  dispose(): void {
    if (this.#disposed) return; this.#disposed = true; clearTimeout(this.#timer); this.#timer = undefined; this.#abortRun(true)
    this.#running = undefined; this.#entries.clear(); this.#paused.clear(); this.#deps.onChange?.(); try { this.#offHeader?.() } catch { /* ignore */ }
  }
  #every(e: Pick<WarmTarget, 'route'>): number { return this.#cfg.intervalMs ?? WARM_EVERY_MS[e.route] ?? DEFAULT_WARM_INTERVAL_MS }
  /** A ping that did not get through is tried again soon: a whole long interval more could outlast the cache. */
  #again(e: Pick<WarmTarget, 'route'>): number { return Math.min(this.#every(e), DEFAULT_WARM_INTERVAL_MS) }
  #idleCap(e: Entry): number { return e.background ? Math.min(this.#cfg.maxIdleMs, Math.max(this.#every(e), DEFAULT_WARM_BG_MAX_IDLE_MS)) : this.#cfg.maxIdleMs }
  #arm(): void {
    clearTimeout(this.#timer); this.#timer = undefined
    if (this.#disposed || !this.#enabled || this.#running !== undefined || !this.#entries.size) return
    let at = Infinity; for (const [id, e] of this.#entries) if (!this.#paused.has(id)) at = Math.min(at, e.nextAt, e.touchedAt + this.#idleCap(e))
    if (at === Infinity) return
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#tick().catch(() => { this.#running = undefined; this.#arm() }) }, Math.max(0, at - this.#now())); this.#timer.unref?.()
  }
  async #tick(): Promise<void> {
    if (this.#disposed || this.#running !== undefined || !this.#syncSwitch()) return
    while (!this.#disposed && this.#enabled) {
      const now = this.#now(); let due: Entry | undefined
      for (const [id, e] of this.#entries) {
        if (now - e.touchedAt >= this.#idleCap(e)) { this.#entries.delete(id); this.#skip('idle'); continue }
        if (!this.#paused.has(id) && now >= e.nextAt && (due === undefined || e.nextAt < due.nextAt)) due = e
      }
      if (due === undefined) break
      // 先排好下一次再动手：后面哪一步出错都轮到下一个会话，不会原地 0 毫秒重来。
      due.nextAt = now + this.#again(due)
      try { if (this.#lowQuota(due.sessionId, due.endpointId, due.logicalModel)) { this.#skip('quota'); continue } } catch { this.#skip('failed'); continue }
      await this.#warm(due)
    }
    this.#arm()
  }
  async #warm(entry: Entry): Promise<void> {
    const run: ActiveRun = this.#running = { sessionId: entry.sessionId, stop: new AbortController(), yielded: false }
    const unwatch = this.#deps.sharedSwitch?.watchKeepWarm(() => this.#syncSwitch())
    const timer = setTimeout(() => this.#abortRun(false), this.#cfg.warmTimeoutMs); timer.unref?.()
    let lease: LiveLease | undefined, ticket: WireTicket | undefined, settled = false
    const finish = (state: Parameters<LiveLease['finish']>[0]['state'], usage?: TokenUsage): void => { if (!settled && lease) { settled = true; try { lease.finish(usage ? { state, usage } : { state }) } catch {} } }
    const alive = (): boolean => !this.#disposed && this.#enabled && !run.stop.signal.aborted && !this.#paused.has(entry.sessionId) && this.#entries.get(entry.sessionId) === entry
    const fail = (): void => {
      this.#skip(ticket?.quota ? 'quota' : run.yielded ? 'yield' : 'failed')
      if (!ticket?.quota && !run.yielded && ++entry.failures >= MAX_HARD_FAILURES) this.#entries.delete(entry.sessionId)
      else entry.nextAt = this.#now() + this.#again(entry)
    }
    try {
      try {
        this.#refreshAccounts()
        if (!alive()) return
        const excludeEndpoints = [...this.#accounts].filter(([id, row]) => entry.accounts?.get(id) !== row).map(([id]) => id)
        const asking = this.#deps.acquire(entry.sessionId, run.stop.signal, undefined, 'cache-warm', {
          ...excludeEndpoints.length ? { excludeEndpoints } : {},
          background: true, subscriptionOnly: true, answered: { endpointId: entry.endpointId, provider: entry.provider, model: entry.model },
          ...(entry.logicalModel && entry.logicalModel !== LIVE_MODEL ? { model: entry.logicalModel } : {}),
        })
        // 宿主卡住、连取消也不理时不陪着等，别的会话还排着；迟到的席位原样还回去（同 step.ts 的 acquire）。
        const got = await waitFor(asking, { signal: run.stop.signal })
        if (typeof got === 'symbol') { void asking.then(late => late.finish({ state: 'unsent' })).catch(() => {}); fail(); return }
        lease = got
      } catch { this.#skip(run.yielded ? 'yield' : 'room'); entry.nextAt = this.#now() + this.#again(entry); return }
      // An independent provider can be replaced while the host is still acquiring a slot.
      this.#refreshAccounts(undefined, true)
      if (!alive()) { finish('unsent'); fail(); return }
      // 自己那条线变了，这份缓存再等也续不上：不留着一次次白问。别的线不合适，只算这一次。
      const same = lease.endpointId === entry.endpointId
      const unfit = (gone: boolean): void => { finish('unsent'); if (gone) this.#entries.delete(entry.sessionId); this.#skip('line') }
      if (entry.accounts && !this.#matches(entry.accounts, lease)) { unfit(same); return }
      run.destination = entry.accounts?.get(lease.endpointId)
      if (!this.#isSub(lease.billing, lease.route, lease.provider)) { finish('unsent'); this.#skip('failed'); this.#entries.delete(entry.sessionId); return }
      // A reconfigured row is not the account that received the original chat.
      const now = lease
      // 前文里有哪个账号的思考下一轮不会再带了（它换过密钥、停用或移除），续着这份缓存就没用。
      const stale = entry.replayOrigins?.some(o => o.provider === now.provider ? now.canReplaySame?.(o) === false : !now.canReplayFrom?.(o))
      if (now.route !== entry.route || now.model !== entry.model || normalizeBaseURL(now.baseURL) !== normalizeBaseURL(entry.baseURL)
        || (same ? now.provider !== entry.provider : !now.canReplayFrom?.(entry)) || stale) {
        unfit(same || (stale === true && entry.replayOrigins!.some(o => entry.accounts?.get(o.endpointId) !== this.#accounts.get(o.endpointId)))); return
      }
      const history = same ? undefined : projectLiveHistory(entry.messages, lease, { keepImages: true, warmOrigin: entry })
      if (history?.stripped) { unfit(false); return }
      const effort = entry.request?.reasoningEffort
      const cfg: LlmCallConfig = { provider: lease.provider, model: lease.model, maxTokens: 1, ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}), ...(effort !== undefined ? { reasoningEffort: effort } : {}) }
      const prep = await waitFor(this.#deps.ctx.llm.prepareCall(cfg, run.stop.signal, c => ({ ...c, maxTokens: 1, ...(effort !== undefined ? { reasoningEffort: effort } : {}) })), { signal: run.stop.signal })
      if (typeof prep === 'symbol' || !alive() || prep.config.provider !== lease.provider || prep.config.model !== lease.model || prep.config.maxTokens !== 1) { finish('unsent'); fail(); return }
      if (needsPlanKey(this.#deps.registry.get(lease.route)) && !lease.verifyPlanKey) { unfit(true); return }
      let authorize: SendAuthorization | undefined
      if (lease.verifyPlanKey && (!this.#offHeader || await waitFor(lease.verifyPlanKey(check => { authorize = check }), { signal: run.stop.signal }) !== true)) { unfit(true); return }
      if (!this.#syncSwitch() || !alive()) { finish('unsent'); fail(); return }
      ticket = { lease, authorize, logicalModel: entry.logicalModel, sessionId: entry.sessionId, signal: run.stop.signal, calls: 0, admitted: false }
      if (this.#offHeader === undefined) { if (!this.#admit(ticket)) { finish('unsent'); this.#skip(ticket.quota ? 'quota' : 'room'); entry.nextAt = this.#now() + this.#again(entry); return } ticket.admitted = true }
      const rest: Partial<GenerateOptions> = entry.request ? { ...entry.request } : {}
      for (const k of ['provider', 'model', 'maxTokens', 'stop', 'signal', 'sessionId', 'messages', 'reasoningEffort', 'temperature', 'purpose'] as const) delete rest[k]
      // 标明不是对话本身：DSH 和别的插件按这个把它和用户的消息分开。
      const req: GenerateOptions = { ...rest, ...prep.config, purpose: 'cache-warm' as unknown as NonNullable<GenerateOptions['purpose']>, sessionId: entry.sessionId as GenerateOptions['sessionId'], messages: (history?.messages ?? entry.messages) as RequestMessage[], ...(entry.system !== undefined ? { system: entry.system } : {}), signal: run.stop.signal }
      const it = this.#wire.run(ticket, () => prep.stream(req)[Symbol.asyncIterator]())
      let ok = false, out = 0, usage: TokenUsage | undefined
      try {
        while (true) {
          const step = await waitFor(this.#wire.run(ticket, () => it.next()), { signal: run.stop.signal })
          if (typeof step === 'symbol' || step.done === true) break
          const c = step.value
          if (c.type === 'usage') usage = c.usage; else if (c.type === 'finish') { ok = c.reason.kind !== 'error' && c.reason.kind !== 'aborted'; break }
          else if ((c.type === 'text-delta' || c.type === 'reasoning-delta' || c.type === 'tool-call-delta') && ++out >= MAX_OUTPUT_CHUNKS) { ok = true; break }
        }
      } finally { const close = this.#wire.run(ticket, async () => { await it.return?.() }).catch(() => {}); if (!run.stop.signal.aborted) await waitFor(close, { signal: run.stop.signal }) }
      ok &&= ticket.admitted; finish(ok ? 'ok' : ticket.admitted ? (run.stop.signal.aborted ? 'cancelled' : 'refused') : 'unsent', usage)
      if (ok) {
        const now = this.#now()
        entry.failures = 0; entry.nextAt = now + this.#every(entry); this.#warms++; this.#lastWarmAt = now
        this.#lastHit = undefined
        if (usage) {
          const { inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens } = usage
          const input = inputTokens + cacheReadTokens + cacheWriteTokens
          if (input > 0 && [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
            this.#usage.samples++; this.#usage.input += input; this.#usage.cacheRead += cacheReadTokens; this.#usage.output += outputTokens
            if (usage.cacheReadTokens !== undefined) { this.#usage.cacheSamples++; this.#lastHit = cacheReadTokens / input }
          }
        }
        this.#deps.onChange?.()
      } else fail()
    } catch { finish('unsent'); fail() } finally { unwatch?.(); clearTimeout(timer); if (!settled) finish('unsent'); if (this.#running === run) this.#running = undefined }
  }
}
