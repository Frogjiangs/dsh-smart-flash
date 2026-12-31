/** Flash 1214 · L3 调度核心：账号表、设置应用与 `Lines` 外观。
 * 队列/取席/定时器/席位生命周期在 lines-queue.ts，选路在 choose.ts，健康在 line-health.ts，共享状态在 lines-state.ts，视图在 panel-view.ts。 */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LIMIT_GUARD, type EndpointConfig, type EndpointPlan, type LimitMode } from '../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, isOfficialBalanceRoute, needsPlanKey, type BillingKind } from './channels.ts'
import { DEFAULT_WEIGHT } from './choose.ts'
import type { LiveMeter, LivePick, LiveRoute, LiveSharePolicy, LiveWaitDetail, SendAuthorization } from './contracts.ts'
import { readState } from './files.ts'
import { invalidateProof, invalidateProviders, isOld, meterSource, reach, read, recheckConsent, refresh, saidBack, seen, verify } from './line-health.ts'
import { tryGatewaySeat, type GatewaySeatRequest } from './lines-gateway-seat.ts'
import { acquire, closedErr, leave, serve } from './lines-queue.ts'
import { LinesState, WAIT, finite, meterReadDue, offIn, workMeterVerified } from './lines-state.ts'
import type { AccountBinding, AcquireOptions, Line, LinesDeps, LiveWait, Seat } from './lines-state.ts'
import {
  disableOfficialInsufficient, parseModes, parseShareSnap, reload, savePlan, setLimitMode, setMonthlyResetDay, setSharePolicy, setTotalLimit, sharePolicy,
  stopOfficial, syncOfficialDefault, syncPlan, type SharePolicyInput,
} from './owner-settings.ts'
import { view, waitDetail, waiting, type LinesView } from './panel-view.ts'
import { wrongPlanKeyMessage } from './plan-consent.ts'
import { restoreReplay, syncReplay } from './replay-epoch.ts'
import { detachDisposed, followPick, forgetSession, parsePicks, requireSubscription, sessBusy, sessOf, setPick, sweepDisposed } from './sessions.ts'
import { sharedOf } from './shared-settings.ts'
import { fileOf, flush, restoreSpent, save, type SavedLines } from './state-files.ts'
import type { Account } from './tool-usage.ts'

/** Its old name here, for the check that upgrades an older version's settings. */
export { OFFICIAL_BALANCE_ROUTE as OFFICIAL_ROUTE } from './channels.ts'
export { type LineFacts } from './line-health.ts'
export { SLEPT_MS, WAIT, offIn, type AcquireOptions, type LinesDeps, type Seat, type Target } from './lines-state.ts'
export { keepOfficial, validateSharePolicyInput } from './owner-settings.ts'
export { nearestStatus, statusOf } from './panel-view.ts'
export { WORK_SESSION_PREFIX, isBackgroundAuxiliary, isBackgroundSession, isChildSession } from './sessions.ts'

function ref(state: LinesState, ep: EndpointConfig): string | undefined { return ep.providerRef ?? state.d.registry.get(ep.route)?.defaultProvider }
/** Shorter than two gateway refresh ticks, so timer jitter cannot postpone a reading by a whole tick. */
const GATEWAY_READ_MS = 50_000, watch = <T>(set: Set<T>, fn: T): (() => void) => { set.add(fn); return () => { set.delete(fn) } }

function fileMtimeMs(file: string | undefined): number {
  if (!file) return 0
  try { const ms = statSync(file).mtimeMs; return finite(ms) && ms > 0 ? ms : 0 } catch { return 0 }
}

function rebuild(state: LinesState, saved?: SavedLines['lines'], officialOffNote?: string, savedAt = 0): void {
  const old = new Map(state.lines), rebound = new Set<string>(), now = Date.now()
  const prevEnabledGroups = new Set([...old.values()].filter(l => !state.paid(l) && state.on(l.ep)).map(l => l.ep.group))
  /** The owner changed a limit: written down, so that a restart does not bring back the one before. */
  let limitChanged = false, consentRevoked = false
  state.lines.clear()
  for (const ep of state.plan.endpoints) {
    const previous = old.get(ep.id)
    const was = previous && previous.ep.route === ep.route && ref(state, previous.ep) === ref(state, ep) ? previous : undefined
    if (previous && !was) {
      rebound.add(ep.id)
      state.left.add(`${ep.id} ${ref(state, previous.ep)}`)
    }
    const keep = saved?.[ep.id]
    const cap = state.cap(ep.route), gCap = state.configuredGroupCap(ep.group)
    const epCap = Math.min(cap, gCap, Math.max(1, Math.round(ep.limit)))
    const keptScore = finite(keep?.score) ? keep.score : undefined
    const keptSpeedAt = keptScore !== undefined ? (finite(keep?.scoreAt) ? keep.scoreAt : savedAt) : 0
    // 旧记录只保存暂停时间。先保留暂停，读到用量后再说明原因。
    const ch = state.d.registry.get(ep.route)
    const keptSpent = !was && state.d.check && !isOfficialBalanceRoute(ep.route)
      && (!ch || (ch.billing === 'subscription' || ch.catalog?.billingBoundary === 'requires-proof' || ch.catalog?.overageConsent !== undefined) && ch.quota !== 'none')
      ? restoreSpent(keep?.spent, now) : undefined
    const line: Line = was ?? {
      ep, acct: { restUntil: 0, strikes: 0 }, others: new Map(), slots: previous?.slots ?? { busy: 0, admitted: 0 }, open: previous?.open ?? new Set(),
      // INV-03a: auto limit starts at or below configured epCap (never climbs above configured/group ceiling).
      limit: Math.min(epCap, Math.max(1, finite(keep?.limit) ? Math.round(keep.limit) : ep.limit)),
      restUntil: 0, strikes: 0, samples: 0, speedAt: keptSpeedAt, okRun: 0, full: false, decAt: 0, readAt: 0,
      ...keptScore !== undefined ? { score: keptScore } : {},
      ...keep?.chatDenied === true && !isOfficialBalanceRoute(ep.route) && { chatDenied: true as const },
      ...keptSpent && { ...keptSpent, spent: { ...keptSpent.spent, unread: true as const } },
    }
    // Sync paid line reset initiated by owner-settings.ts when official balance is re-enabled after 402.
    if (was && state.paid(line) && line.meter === undefined && line.readAt === 0 && (line.acct.restUntil > 0 || line.acct.paused !== undefined)) {
      line.acct = { restUntil: 0, strikes: 0 }
    }
    if (was && was.ep.limit !== ep.limit) {
      limitChanged = true
      state.groupLearned.delete(ep.group)
    }
    if (was && (was.ep.limit !== ep.limit || line.limit > epCap)) line.limit = epCap
    if (was && was.ep.enabled !== ep.enabled && (ch?.catalog?.billingBoundary === 'requires-proof' || ch?.catalog?.overageConsent !== undefined)) {
      line.meter = undefined
      line.readAt = 0
      line.lifted = ++state.lifts
    }
    if (!state.d.store.unreadable && !state.d.store.incomplete && DEFAULT_REGISTRY.get(ep.route)?.catalog?.overageConsent) {
      if (!ep.enabled) {
        state.consent.cancelPending(ep.id)
        if (was?.ep.enabled || state.consent.has(ep.id)) { state.consent.take(ep.id, true); consentRevoked = true }
      } else if (was && !was.ep.enabled && state.consent.has(ep.id)) {
        state.consent.take(ep.id, true); consentRevoked = true
      }
    }
    line.ep = ep
    // DeepSeek official balance is always fixed; a user-fixed group/key keeps the account-level cap.
    const isFixed = isOfficialBalanceRoute(ep.route) || state.modes.groups[ep.group] === 'fixed' || state.modes.endpoints[ep.id] === 'fixed'
    const fixed = isFixed ? Math.max(1, Math.min(LIMIT_GUARD, gCap, Math.round(ep.limit))) : undefined
    if (fixed === undefined) {
      // 改回「自动」：以前数的那些不算数了。
      if (was?.fixed !== undefined) {
        Object.assign(line, { okRun: 0, full: false, probedAt: undefined, nextProbeAt: undefined, probeHoldMs: undefined })
        state.groupLearned.delete(ep.group)
      }
      delete line.fixed
    } else {
      // 开机时也照用户固定的数来：盘上存的可能是固定以前的旧上限，改回「自动」时会跌回去。
      const target = Math.min(cap, fixed)
      state.groupLearned.delete(ep.group)
      if (!was || was.fixed !== fixed) {
        if (was && line.limit !== target) limitChanged = true
        line.limit = target
      }
      line.fixed = fixed
    }
    state.lines.set(ep.id, line)
  }
  const activeGroups = [...new Set([...state.lines.values()].filter(l => !state.paid(l) && state.on(l.ep)).map(l => l.ep.group))]
  if (state.share.mode === 'balance') {
    const existing = activeGroups.map(g => state.share.counts[g]).filter((n): n is number => n !== undefined && n > 0)
    const floor = existing.length ? Math.min(...existing) : 0
    if (floor >= 2) {
      for (const g of activeGroups) {
        const cur = state.share.counts[g]
        if (cur === undefined || cur === 0) state.share.counts[g] = floor
        else if (cur < floor - 1) state.share.counts[g] = floor - 1
      }
    }
  } else if (state.share.mode === 'ratio' && old.size > 0) {
    // P2-07: initialize truly newly added/enabled positive-weight groups proportionally to existing min(count/weight), never on first boot.
    const weightOf = (g: string) => state.share.weights[g] ?? DEFAULT_WEIGHT
    const existingRatios = activeGroups
      .filter(g => prevEnabledGroups.has(g) && weightOf(g) > 0 && (state.share.counts[g] ?? 0) > 0)
      .map(g => state.share.counts[g]! / weightOf(g))
    if (existingRatios.length) {
      const minRatio = Math.min(...existingRatios)
      let initialized = false
      for (const g of activeGroups) {
        if (prevEnabledGroups.has(g) || weightOf(g) <= 0 || (state.share.counts[g] ?? 0) > 0) continue
        const init = Math.floor(minRatio * weightOf(g))
        if (init > 0) { state.share.counts[g] = init; initialized = true }
      }
      if (initialized) save(state, 'share')
    }
  }
  if (rebound.size || limitChanged || [...old.entries()].some(([id, l]) => l.spent !== undefined && !state.lines.has(id))) {
    // Do not pin a conversation or restore learned limits on a different account.
    for (const s of state.sessions.values()) {
      if (s.last && rebound.has(s.last)) s.last = undefined
      if (s.account && rebound.has(s.account.id)) s.account = undefined
    }
    save(state, 'lines')
  }
  const official = state.isOfficialEnabled()
  const note = officialOffNote ?? '官方余额已关闭，这个会话已改回「自动」'
  let moved = false
  const dropPick = (route: LivePick): boolean => {
    if (route === 'auto' || DEFAULT_REGISTRY.get(route)) return false
    const ch = state.d.registry.get(route), eps = state.plan.endpoints.filter(e => e.route === route)
    if (ch) return ch.billing !== 'subscription' || (!state.d.store.unreadable && !eps.length)
    return !state.d.store.unreadable && (!eps.length || state.d.registry.dropUnknown?.(eps.map(e => e.providerRef)) === true)
  }
  // The kept picks (disk & evicted in-memory picks) too: a conversation not opened since start must not return to official.
  for (const s of [...state.sessions.values(), ...state.picks.values(), ...state.memPicks.values()]) {
    if (!official && s.pick === OFFICIAL_BALANCE_ROUTE) Object.assign(s, { pick: 'auto', picked: { by: 'fallback', note } })
    else if (dropPick(s.pick)) Object.assign(s, { pick: 'auto', picked: { by: 'fallback' } })
    else if (official && s.picked?.by === 'fallback' && s.picked.note !== undefined) delete s.picked.note
    else continue
    moved = true
  }
  if (moved) save(state, 'picks')
  // A different window may have confirmed an account since this one last read the file.
  if (!state.d.store.unreadable && !state.d.store.incomplete) {
    // A removed endpoint's id can be reused. Stamp its new binding before the first quota check, not when taking a seat.
    if ([...state.lines].some(([id, line]) => old.get(id) !== line)) syncReplay(state)
    let removed = consentRevoked
    for (const [id, line] of old) if (state.lines.get(id) !== line && DEFAULT_REGISTRY.get(line.ep.route)?.catalog?.overageConsent) {
      // A store with no binding generations cannot invalidate a grant made after this window opened.
      state.consent.take(id, !!state.d.store.planStamp)
      removed = true
    }
    if (removed) save(state, 'consent')
  }
  recheckConsent(state)
  state.wake()
}

/** The plan in force: the stored one, the default official row, and an off endpoints.sqlite has not taken yet. */
function apply(state: LinesState, officialOffNote?: string, saved?: SavedLines['lines']): void {
  const plan = state.composePlan(state.storedPlan)
  state.plan = state.offPending ? offIn(plan) : plan
  rebuild(state, saved, officialOffNote)
}

export class Lines {
  /** What every file here works on. */
  readonly #state: LinesState
  readonly #planWatchers = new Set<() => void>()
  #usageCache?: { plan: EndpointPlan; replay: string; rows: readonly Account[] }

  constructor(deps: LinesDeps) {
    // State files live together: limit-modes.json sits beside lines.json unless told otherwise.
    const d = deps.modesFile !== undefined || deps.file === undefined ? deps : { ...deps, modesFile: join(dirname(deps.file), 'limit-modes.json') }
    // 开机时设置库读不到，手里只有替身计划：存下的记录留到它读得到、真账号重新出现时再用一次。
    const state: LinesState = new LinesState(d, () => { state.changed(); serve(state) }, note => {
      const boot = state.bootLines
      if (!d.store.unreadable) state.bootLines = undefined
      apply(state, note, boot)
      for (const receive of this.#planWatchers) receive()
    })
    this.#state = state
    const shareRead = readState(deps.sharePolicyFile), parsedShare = parseShareSnap(shareRead.ours)
    if (parsedShare) state.share = parsedShare
    else if (shareRead.unreadable || (shareRead.ours && !shareRead.newer)) state.unreadableSettings.add('share')
    const modes = readState(state.d.modesFile), parsedModes = parseModes(modes.ours)
    // Beside a newer version's limit-modes.json, the v1 file an older version reads is there from the start, as 0.2.27 kept
    // it: the modes in force. One there is kept.
    if (parsedModes) state.modes = parsedModes
    else if (modes.newer) state.unsaved.add('modes')
    else if (modes.unreadable || modes.ours) state.unreadableSettings.add('modes')
    sharedOf(state) // Rebuild can persist allocation counts before the first view or request.
    state.picks = new Map(parsePicks(readState(fileOf(state, 'picks')).ours))
    const { ours, newer } = readState(deps.file)
    const saved = ours as SavedLines | undefined
    if (d.store.unreadable) state.bootLines = saved?.lines
    restoreReplay(state, saved?.lines)
    rebuild(state, saved?.lines, undefined, fileMtimeMs(deps.file) || fileMtimeMs(deps.file && `${deps.file}.bak`))
    // An off an earlier run could not write (a 402, or the owner's), from either file: still off, and written now if the
    // disk takes it.
    const off = [saved, newer as SavedLines | undefined].find(s => s?.officialOff === true)
    if (off?.offBy === 'user') stopOfficial(state, 'user')
    else if (off) disableOfficialInsufficient(state, Date.now())
    flush(state)
  }

  /** The user's cap on all lines at once (limit-modes.json `totalLimit`), if any. */
  totalLimit(): number | undefined { return this.#state.modes.totalLimit }
  setTotalLimit(limit: number | null | undefined): void { setTotalLimit(this.#state, limit) }
  setMonthlyResetDay(groupId: string, day: number | null | undefined): void { setMonthlyResetDay(this.#state, groupId, day) }
  sharePolicy(): LiveSharePolicy { return sharePolicy(this.#state) }
  setSharePolicy(input: SharePolicyInput): LiveSharePolicy { return setSharePolicy(this.#state, input) }
  syncOfficialDefault(providerRef?: string): void { syncOfficialDefault(this.#state, providerRef) }
  isOfficialEnabled(): boolean { return this.#state.isOfficialEnabled() }
  /** An off (402, a reading, or the owner's) in force in memory but not on disk yet: the switch's off still writes it. */
  officialOffPending(): boolean { return this.#state.offPending !== false }
  /** The owner's off is not on disk yet (the store refused it): the panel says so until a write takes it. */
  officialOffUnsaved(): boolean { return this.#state.offPending === 'user' }
  /** That off is marked in lines.json, so a restart keeps it off; false when that file would not take the mark either. */
  officialOffKept(): boolean { return !this.#state.unsaved.has('lines') }
  enabledEndpoints(): readonly EndpointConfig[] { return this.#state.plan.endpoints.filter(ep => this.#state.on(ep)) }
  billingOf(route: LiveRoute): BillingKind { return this.#state.billing(route) }
  /** The plan in force, as the panel shows it (normalized, with the default official row). */
  endpointPlan(): EndpointPlan { return structuredClone(this.#state.plan) }
  /** Current endpoints with their account group's display name and binding identity, for usage attribution. */
  usageAccounts(): readonly Account[] {
    const { plan, replay: { last, seen } } = this.#state, replay = JSON.stringify([last, ...plan.endpoints.map(e => seen.get(e.id)?.ref)])
    if (this.#usageCache?.plan === plan && this.#usageCache.replay === replay) return this.#usageCache.rows
    const labels = new Map(plan.groups.map(g => [g.id, g.label]))
    const pools = this.#state.sharedLimits()
    const rows = plan.endpoints.map(ep => ({
      id: ep.id, label: labels.get(ep.group) ?? ep.label, ...this.#state.usageBinding(ep, pools.get(ep.group)?.id),
    }))
    return (this.#usageCache = { plan, replay, rows }).rows
  }
  save(plan: EndpointPlan, official?: boolean, fixedGroups?: readonly string[]): EndpointPlan { return savePlan(this.#state, plan, official, fixedGroups) }
  reload(): void { reload(this.#state) }
  syncPlan(): void { syncPlan(this.#state) }
  invalidateProviders(changedRef?: string): void { invalidateProviders(this.#state, changedRef) }
  /** Overrides can replace a key. Adapter removal alone must preserve the reading used to restore the default model. */
  invalidateQuotaProofs(source: 'adapters' | 'override' = 'override'): void {
    const state = this.#state
    let changed = false
    for (const line of state.lines.values()) {
      const cat = state.d.registry.get(line.ep.route)?.catalog
      if (cat?.billingBoundary !== 'requires-proof' && !cat?.overageConsent && !(source === 'override' && cat?.requireFreshWindows)) continue
      if (!line.meter && !line.reading) continue
      line.meter = undefined
      line.readAt = 0
      line.lifted = ++state.lifts
      changed = true
    }
    recheckConsent(state)
    if (changed) state.wake()
  }
  /** Invalidate a single endpoint's proof/meter and schedule a fresh read (e.g. silent key rotation). */
  invalidateProof(id: string, reread = true): void { invalidateProof(this.#state, id, reread) }
  /** True when desktop & warm sends must verify the live credential before invoking transport. */
  needsKeyCheck(route: LiveRoute): boolean {
    return needsPlanKey(DEFAULT_REGISTRY.get(route) ?? this.#state.d.registry.get(route))
  }
  /** The desktop adapter resolves credentials itself. Check again just before invoking it. */
  async verifyPlanKey(id: string, bind?: (check: SendAuthorization) => void): Promise<boolean> {
    const state = this.#state, line = state.lines.get(id)
    if (state.closed || !line || !line.ep.enabled) return false
    const ch = DEFAULT_REGISTRY.get(line.ep.route) ?? state.d.registry.get(line.ep.route), cat = ch?.catalog
    if (cat?.overageConsent) {
      if (await state.consent.check(id)) { save(state, 'consent'); state.wake() }
      if (state.closed || !state.consent.current(id)) return false
    }
    const proofBound = cat?.billingBoundary === 'requires-proof' || Boolean(ch?.strictMeter || cat?.strictMeter)
      || cat?.requireFreshWindows || cat?.requirePrepaid || Boolean(cat?.quotaCredential)
    const strictKind = Boolean(cat?.credentialKind && cat.credentialKind !== 'bearer' && cat.credentialKind !== 'bearer-ark')
    if (proofBound && (!line.meter || state.needsProof(line))) return false
    if ((bind || proofBound) && !state.d.credentialCheck) return false
    if ((bind || proofBound || strictKind) && state.d.credentialCheck) {
      const checked = await state.d.credentialCheck(line.ep).catch(() => undefined)
      if (state.closed || !state.current(line) || !line.ep.enabled) return false
      if (!checked?.valid) {
        line.acct.paused = 'auth'
        invalidateProof(state, id, false)
        return false
      }
      if (proofBound) {
        const expected = line.meter ? meterSource(line.meter)?.account : undefined
        if (!expected || !checked.account || checked.account !== expected) {
          invalidateProof(state, id, true)
          return false
        }
      }
      if (bind) {
        if (!checked.authorize) return false
        bind((headers, lease) => {
          if (!state.current(line) || !line.ep.enabled || state.needsProof(line)) return false
          if (proofBound && (!line.meter || meterSource(line.meter)?.account !== checked.account)) return false
          if (cat?.overageConsent && (!checked.stamp || !state.consent.matches(id, checked.stamp()))) return false
          return checked.authorize!(headers, lease)
        })
      }
    }
    return !state.closed
  }
  /** The gateway already has the exact credential for this send. */
  matchesPlanKey(id: string, stamp: string): boolean {
    if (this.#state.consent.matches(id, stamp)) return true
    void this.verifyPlanKey(id)
    return false
  }
  /** Gateway requires-proof credential check: verifies the exact key being sent matches the active proof's identity. */
  matchesProofKey(id: string, value: string, expectedAccount?: string): boolean {
    const state = this.#state, line = state.lines.get(id)
    if (state.closed || !line || !line.ep.enabled || !line.meter) return false
    const sourceAccount = meterSource(line.meter)?.account
    if (expectedAccount !== undefined && sourceAccount !== expectedAccount) {
      invalidateProof(state, id, true)
      return false
    }
    if (sourceAccount && state.d.identifyCredential?.(value) === sourceAccount) return true
    invalidateProof(state, id, true)
    return false
  }
  /** The user says whether this account bills nothing beyond its plan. A no counts at once, whatever the disk does. */
  async setOverageConsent(id: string, allow: boolean): Promise<void> {
    const state = this.#state, line = state.lines.get(id)
    if (!line || !state.d.registry.get(line.ep.route)?.catalog?.overageConsent) throw Error('找不到这个账号，可能在别处删了。')
    const { store } = state.d, stamp = store.planStamp?.(id)
    const epoch = stamp && stamp.revision === state.storedPlan.revision ? stamp.generation
      : store.planStamp && !allow ? state.consent.lastApproval(id) : undefined
    if ((store.planStamp && epoch === undefined) || (allow && !line.ep.enabled)) throw Error('这个账号刚被另一个窗口改过。')
    if (!allow) {
      state.consent.withdraw(id, epoch)
      save(state, 'consent')
      state.wake()
      return
    }
    const said = await state.consent.give(id, () => { save(state, 'consent'); return !state.unsaved.has('consent') }, epoch)
    if (said === 'unread') throw Error('没读到这个套餐的密钥。请检查密钥，再勾一次。')
    if (said === 'wrong-kind' || said === 'bad-chars' || said === 'catalog') throw Error(wrongPlanKeyMessage(state.d.registry.get(line.ep.route)?.catalog?.credentialKind, said === 'catalog' ? 'catalog' : said === 'bad-chars'))
    if (said === 'changed') throw Error('这个账号刚被另一个窗口改过。')
    if (said === 'unsaved') throw Error('磁盘写不进去。请稍后再试一次。')
    if (said !== 'given' || !state.current(line)) return
    if (DEFAULT_REGISTRY.get(line.ep.route)?.catalog?.meterMode === 'http') {
      // The reading shown before confirmation might have been made with a different key.
      line.meter = undefined
      line.readAt = 0
      line.lifted = ++state.lifts
      if (line.reading) await line.reading
      if (state.current(line) && state.consent.holds(id)) await read(state, line)
      // Dropping a retired management record can invalidate the first read and start its replacement.
      if (line.reading) await line.reading
    } else if (state.needsProof(line)) void read(state, line)
    state.wake()
  }
  /** False: a no is in force but not on the disk yet. It is tried again until it is. */
  overageConsentSaved(): boolean { return !this.#state.unsaved.has('consent') }
  trackBindings(read: (endpoints: readonly EndpointConfig[]) => readonly AccountBinding[]): void { this.#state.readBindings = read; syncReplay(this.#state) }
  accountsChanged(changedRef?: string): void {
    const state = this.#state, before = state.replay.last
    syncReplay(state, changedRef)
    for (const [id, row] of state.replay.seen) if (row.rekeyed > before) state.consent.cancelPending(id)
    recheckConsent(state)
  }
  setLimitMode(groupId: string, mode: LimitMode, fixedLimit?: number): void { setLimitMode(this.#state, groupId, mode, fixedLimit) }
  pick(id: string, value: LivePick, by?: 't3' | 'user'): void { setPick(this.#state, id, value, by) }
  followPick(id: string, parent: string): void { followPick(this.#state, id, parent) }
  requireSubscription(id: string): () => void { return requireSubscription(this.#state, id) }
  isSubscriptionOnly(id: string): boolean { return this.#state.isSubscriptionOnly(id) }
  hasPending(id: string): boolean { return sessBusy(this.#state, id) }
  forgetSession(id: string, defer?: boolean, onIdle?: () => void): boolean { return forgetSession(this.#state, id, defer, onIdle) }
  sweepSession(id: string): void { sweepDisposed(this.#state, id) }
  detachDisposed(id: string): void { detachDisposed(this.#state, id) }
  pickVersion(): number { return this.#state.version }
  isAuto(id: string, model?: string): boolean { return this.#state.pickOf(id, model) === 'auto' }

  acquire(sessionId: string, signal: AbortSignal, required?: string, purpose?: string, options?: AcquireOptions): Promise<Seat> {
    return acquire(this.#state, sessionId, signal, required, purpose, options)
  }
  gatewayRows(model?: string) {
    const state = this.#state
    if (state.closed) return []
    const pools = state.sharedLimits()
    return [...state.lines.values()].filter(l => l.ep.enabled && !l.ep.paidApproved && !state.paid(l)).map(line => {
      const own = state.as(line, model), { ep, meter, restUntil, spent, paused, recheck, silent, readAt } = own
      const pool = pools.get(ep.group)
      return { ep: { ...ep }, bindingRevision: state.bindingRevision, limit: state.limit(line), capacityGroup: pool?.id ?? ep.group, groupCap: pool?.limit ?? state.groupCap(ep.group),
        meter: meter && structuredClone(meter), source: meter && meterSource(meter), restUntil, spent: !!spent, back: saidBack(own), guess: own.guess === true, paused, recheck, silent, readAt,
        reading: !!line.reading || !line.readAt, due: !spent || spent.look <= Date.now(), look: spent?.look,
        sees: state.d.supportsImage?.(ep, model) === true,
        confirmed: !state.needsConsent(line), needsProof: state.needsProof(line), usable: state.usable(line, model),
        rekeyed: state.replay.seen.get(ep.id)?.rekeyed ?? 0, bindingEpoch: state.replay.last, accountRest: line.acct.restUntil }
    })
  }
  tryGatewaySeat(request: GatewaySeatRequest): Seat | undefined { return tryGatewaySeat(this.#state, request) }
  refreshGatewayMeter(id: string, model: string | undefined, signal: AbortSignal): Promise<void> {
    const s = this.#state, line = s.lines.get(id)
    if (!line || signal.aborted || s.paid(line) || !s.on(line.ep) || line.ep.paidApproved) return Promise.resolve()
    if (line.reading || (line.readAt && !meterReadDue(line.readAt, Date.now(), GATEWAY_READ_MS))) return line.reading ?? Promise.resolve()
    return read(s, line, model, signal)
  }
  seen(subscriptions?: boolean, only?: ReadonlySet<string>, model?: string): void { seen(this.#state, subscriptions, only, model) }
  reach(endpointId: string): Promise<boolean> { return reach(this.#state, endpointId) }
  verify(endpointId: string): Promise<LiveMeter> { return verify(this.#state, endpointId) }
  refresh(_signal?: AbortSignal): Promise<void> { this.syncPlan(); return refresh(this.#state) }

  onLinesChanged(receive: () => void): () => void { return watch(this.#state.linesWatchers, receive) }
  /** Unlike quota notifications, two successive saves must not coalesce a disable and a re-enable. */
  onPlanChanged(receive: () => void): () => void { return watch(this.#planWatchers, receive) }
  hasLinesWatchers(): boolean { return this.#state.linesWatchers.size > 0 }
  checkLinesChanged(): void { this.#state.changed() }

  onWait(receive: (id: string, wait: LiveWait | undefined) => void): () => void { return watch(this.#state.waitWatchers, receive) }
  waiting(id: string): LiveWait | undefined { return waiting(this.#state, id) }
  waitDetail(id: string): LiveWaitDetail | undefined { return waitDetail(this.#state, id) }
  /** Same account choice as the panel, without discovery, quota reads or session creation. */
  accountMeter(route: LiveRoute, endpointId: string): LiveMeter | undefined {
    const { lines } = this.#state
    const ep = lines.get(endpointId)?.ep
    if (!ep?.enabled || ep.route !== route) return
    let newest: LiveMeter | undefined
    for (const line of lines.values()) {
      const m = line.meter
      if (!line.ep.enabled || line.ep.group !== ep.group || line.ep.route !== route || !m || m.readFailed) continue
      if (!newest || m.checkedAt > newest.checkedAt) newest = m
    }
    return newest
  }
  /** Whether an enabled line for `(route, provider, baseURL)` currently holds a live, non-stale, unrekeyed eligible meter. */
  hasVerifiedMeter(route: LiveRoute, provider: string, baseURL: string, token?: string): boolean {
    const state = this.#state
    for (const line of state.lines.values()) {
      const m = line.meter
      if (!line.ep.enabled || line.ep.route !== route || !m || !workMeterVerified(m) || isOld(m, Date.now()) || state.needsProof(line)) continue
      if (token !== undefined && (!meterSource(m)?.account || state.d.identifyCredential?.(token) !== meterSource(m)?.account)) continue
      const src = meterSource(m)
      const rekeyed = state.replay.seen.get(line.ep.id)?.rekeyed ?? 0
      if (src && src.route === route && src.provider === provider && src.baseURL === baseURL && src.rekeyed === rekeyed) return true
    }
    return false
  }
  view(sessionId: string, model?: string, earlier?: Parameters<typeof view>[3]): LinesView { this.syncPlan(); return view(this.#state, sessionId, model, earlier) }

  dispose(): void {
    this.#planWatchers.clear()
    const s = this.#state
    if (s.closed) return
    s.closed = true
    s.end.abort()
    clearTimeout(s.timer); s.timer = undefined
    for (const l of s.lines.values()) {
      if (l.spentUntil !== undefined && l.spentUntil <= Date.now()) { l.spent = l.spentUntil = undefined; s.unsaved.add('lines') }
      // 这次量到的快慢，下次开机给新对话挑账号要用。
      if (l.samples) s.unsaved.add('lines')
    }
    flush(s, true)
    clearTimeout(s.retryTimer); s.retryTimer = undefined
    for (const w of [...s.queue]) leave(s, w, closedErr())
    for (const seat of [...s.seats]) seat.release({ state: 'cancelled' })
    for (const c of [s.activeUserHomes, s.takenBack, s.sessions, s.memPicks, s.groupLearned, s.groupDecAt, s.reported, s.linesWatchers, s.waitWatchers]) c.clear()
  }
  seatsOut(): number { return this.#state.seats.size }
  queued(): number { return this.#state.queue.length }
  sessionCount(): number { return this.#state.sessions.size }
}
