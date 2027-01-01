/** What the files of the lines share, one object per plugin, handed over as the first argument: each line as it stands, what
 * each conversation remembers, who waits, what the owner set. And the questions all of them ask, which change nothing. */
import { dirname, join } from 'node:path'
import { addressIssueOf } from './address-issues.ts'
import { belowMinimum } from './compaction.ts'
import { bindingId, sharedCapacity, sharedFacts, type SeatBinding } from './account-references.ts'
import { LIMIT_GUARD, type EndpointConfig, type EndpointPlan } from '../src/endpoints.ts'
import { DEFAULT_REGISTRY, DEFAULT_ROUTE_SAFETY, isAllowedChannel, isOfficialBalanceRoute, modelKey, type BillingKind } from './channels.ts'
import { choose, type Decision, type LineNow, type Rule, type Who } from './choose.ts'
import type { LivePick, LiveRoute } from './contracts.ts'
import {
  ACTIVE_HOME_MS, WAIT, adjustBackoff, freshWindows, isOld, liveProof, silent, workFacts, workMeterVerified,
  type AccountBinding, type AccountHealth, type KeyHealth, type Choice, type Line, type LinesDeps, type LiveWait, type ModesSnapshot,
  type OfficialOffBy, type Own, type PicksSnapshot, type Result, type SavedLines, type Sess, type SharePolicySnapshot,
  type StateFile, type Target, type Waiter, type Want,
} from './lines-types.ts'
import { consentMeterAllows } from './profiles/consent-meter.ts'
import { PlanConsent } from './plan-consent.ts'
import { hasSharedAccountCache } from './profiles/builtin.ts'
import { sessionTag } from './run-log.ts'

export {
  ACTIVE_HOME_MS, CACHE_WINDOW, CLOSED, SLEPT_MS, WAIT, finite, lostAt, meterReadDue, offIn, officialOnIn, owns, silent,
  withinWorkRoutes, workFacts, workMeterVerified,
  type AccountBinding, type AccountHealth, type AcquireOptions, type Choice, type Line, type LinesDeps, type LiveWait,
  type ModesSnapshot, type OfficialOffBy, type Own, type PicksSnapshot, type Receipt, type Result, type SavedLines, type Seat, type Sess,
  type SharePolicySnapshot, type StateFile, type Target, type Waiter, type Want,
} from './lines-types.ts'

export type GatewayOccupant = { readonly committed: boolean; preempt(): void }
type NextSetting = () => Record<string, unknown> | undefined
export type SharedSettings = { modes: ModesSnapshot; share: SharePolicySnapshot; picks: PicksSnapshot; newModes: NextSetting; newShare: NextSetting; newPicks: NextSetting }
type ActiveSeat = SeatBinding & { route: string; sessionId: string; warmEndpoint?: string; release: (r: Result) => void
  /** The line, when someone at the desktop waits for this answer. */
  desk?: string
  title?: AbortController
  external?: { id: string; occupant: GatewayOccupant } }
/** Taking a seat does not wake the queue. Releasing one already calls wake() after learning. */
class ActiveSeats extends Set<ActiveSeat> {
  readonly #changed: () => void
  constructor(changed: () => void) { super(); this.#changed = changed }
  override add(seat: ActiveSeat): this {
    super.add(seat)
    this.#changed()
    return this
  }
}

export class LinesState {
  readonly d: LinesDeps
  storedPlan: EndpointPlan
  plan: EndpointPlan
  officialOverlay: { groups: EndpointPlan['groups']; endpoints: EndpointPlan['endpoints'] } = { groups: [], endpoints: [] }
  readonly lines = new Map<string, Line>()
  readonly sessions = new Map<string, Sess>()
  /** picks.json: by session tag, what the owner picked, latest last. It outlives the session and this process. */
  picks = new Map<string, Choice>()
  clearedPicks = new Map<string, number>()
  /** Lightweight choice records for idle hand-picked sessions evicted past HARD_SESSIONS when not in `picks` (P2-19). */
  readonly memPicks = new Map<string, Choice & { follow?: string }>()
  /** Learned effective concurrency cap for multi-key groups tightened under account-level 429/degradation (P2-12). */
  readonly groupLearned = new Map<string, number>()
  readonly groupDecAt = new Map<string, number>()
  readonly consent: PlanConsent
  /** Monotonic suffix for tombstoned busy-disposed sessions detached on rapid recreate (CORE-09). */
  disposeSeq = 0
  /** Each row bound to another provider in this run, with the provider it left: what a history says about the two is from
   * before, and stays so when the row is bound back. */
  readonly left = new Set<string>()
  /** 换密钥前后的思考怎么分（replay-epoch.ts）：每个账号上次看到的绑定和它换密钥的时刻（0：没换过），以及其中最近的一次。 */
  readonly replay = { last: 0, seen: new Map<string, { ref?: string; key?: KeyHealth; sig?: string; rekeyed: number }>() }
  readBindings?: (endpoints: readonly EndpointConfig[]) => readonly AccountBinding[]
  readonly queue: Waiter[] = []
  readonly seats = new ActiveSeats(() => this.changed())
  /** Lines where an outside tool had to give its seat to the desktop, each with the moments the desktop has let go of a seat since. */
  readonly takenBack = new Map<string, number[]>()
  /** Total in-flight seats that have passed `admit()` across all lines (atomic TOCTOU ledger). */
  #admittedTotal = 0
  get admittedTotal(): number { return this.#admittedTotal }
  set admittedTotal(n: number) {
    if (n > this.#admittedTotal) this.changed()
    this.#admittedTotal = n
  }
  #reportedQueueSize = 0
  /** Active foreground user home endpoints within the last 5 min (`endpointId -> lastActiveMs`). */
  readonly activeUserHomes = new Map<string, number>()
  readonly linesWatchers = new Set<() => void>()
  readonly waitWatchers = new Set<(id: string, wait: LiveWait | undefined) => void>()
  readonly reported = new Map<string, string>()
  lifts = 0
  version = 0
  share: SharePolicySnapshot = { version: 1, mode: 'balance', weights: {}, order: [], counts: {}, countsSince: 0 }
  /** In-memory round-robin recency for balance mode (never written to disk; prevents legacy count skew floods). */
  balanceTurn: Record<string, number> = {}
  balanceSeq = 0
  /** The official balance said it is out (a 402, or a reading): off until the owner turns it on again. */
  insufficient?: { at: number; bal?: { balanceCny?: number; balanceUsd?: number } }
  /** The official balance is off in memory but not in endpoints.sqlite yet (a 402, or the owner's off the store refused):
   * the plan in force has it off (lines.ts apply), lines.json marks it so a restart keeps it off, and state-files.ts flush retries it. */
  offPending: OfficialOffBy | false = false
  syncingPlan = false
  /** Only for receipt names. A skipped revision can hide deletion and reuse of an endpoint. */
  receiptGaps = 0
  /** Only consecutive label-only edits by a peer preserve an already checked gateway binding. */
  private renamed?: { revision: number; binding: number }
  get bindingRevision(): number { return this.renamed?.revision === this.storedPlan.revision ? this.renamed.binding : this.storedPlan.revision }
  observeEdit(next: EndpointPlan): void {
    const old = this.storedPlan
    if (next.revision !== old.revision + 1) this.receiptGaps++
    const namesChanged = next.groups.some((g, i) => g.label !== old.groups[i]?.label)
      || next.endpoints.some((e, i) => e.label !== old.endpoints[i]?.label)
    const withoutNames = (plan: EndpointPlan) => JSON.stringify([plan.groups, plan.endpoints], (k, v) => k === 'label' ? undefined : v)
    this.renamed = next.revision === old.revision + 1 && namesChanged && withoutNames(next) === withoutNames(old)
      ? { revision: next.revision, binding: this.bindingRevision } : undefined
    this.d.onExternalPlan?.(next.endpoints, !!this.renamed)
  }
  /** Preserved lines.json entries while endpoints.sqlite is unreadable at boot, so flushes do not wipe extra accounts. */
  bootLines?: SavedLines['lines']
  /** State files the disk has not taken yet (state-files.ts flush retries them: 1 s, doubling, at most a minute; once more at the end). */
  readonly unsaved = new Set<StateFile>()
  /** Small settings files that were corrupt on startup with no valid `.bak`, cleared once the owner re-saves them. */
  readonly unreadableSettings = new Set<'share' | 'modes'>()
  /** limit-modes.json and share-policy.json as last read or written, once followed (shared-settings.ts). */
  shared?: SharedSettings
  /** When to read the plan once more after another DSH's edit (owner-settings.ts reload). 0: no need. */
  rereadAt = 0
  retries = 0
  retryTimer: ReturnType<typeof setTimeout> | undefined
  /** When a lowered limit last went up on any line: one line at a time. */
  probeAt = 0
  modes: ModesSnapshot = { version: 1, groups: {}, endpoints: {} }
  timer: ReturnType<typeof setTimeout> | undefined
  /** The moment that wake is set for. */
  due = Infinity
  notify = false
  closed = false
  readonly end = new AbortController()
  /** Something changed that a waiting request may use: the watchers are told, and the queue is served again (lines.ts serve). */
  readonly wake: () => void
  /** The plan in force is put together again (lines.ts apply). */
  readonly apply: (officialOffNote?: string) => void

  constructor(d: LinesDeps, wake: () => void, apply: (officialOffNote?: string) => void) {
    this.d = d
    this.consent = new PlanConsent(d.file && join(dirname(d.file), 'plan-consent.json'), async (id, checking) => {
      const line = this.lines.get(id)
      return line && await d.keyStamp?.(line.ep, checking)
    }, d.store.consentEpoch?.bind(d.store), id => {
      const line = this.lines.get(id), plan = line && DEFAULT_REGISTRY.get(line.ep.route)?.catalog
      return !!plan?.retiredFlashIds?.length && !plan.flash1214Ids.length
    })
    d.registry.attachProof?.(route => this.provenRoute(route))
    this.wake = wake
    this.apply = apply
    this.storedPlan = this.normalized(d.store.read())
    this.plan = this.composePlan(this.storedPlan)
  }

  /** A plan that can also bill, and the user has not said about this account that it does not: nothing is sent. */
  needsConsent(line: Line): boolean {
    return DEFAULT_REGISTRY.get(line.ep.route)?.catalog?.overageConsent !== undefined && !this.consent.has(line.ep.id)
  }
  private provenRoute(route: LiveRoute): boolean {
    return !this.closed && [...this.lines.values()].some(l => l.ep.enabled && l.ep.route === route && !this.needsConsent(l) && !this.needsProof(l))
  }
  billing(route: LiveRoute): BillingKind {
    const cat = DEFAULT_REGISTRY.get(route)?.catalog
    if (cat?.billingBoundary === 'requires-proof' || cat?.overageConsent !== undefined) {
      return this.provenRoute(route) ? 'subscription' : 'unknown'
    }
    return this.d.registry.get(route)?.billing ?? 'unknown'
  }
  /** It may be used, but only on a good reading of its quota, and a confirmed one only with the key it was confirmed for. */
  needsProof(line: Line): boolean {
    // The built-in list first: for its routes, the lines' own registry asks back here whether they are proven.
    const ch = DEFAULT_REGISTRY.get(line.ep.route) ?? this.d.registry.get(line.ep.route), catalog = ch?.catalog
    if (!catalog?.overageConsent) {
      if (catalog?.billingBoundary === 'requires-proof') return !liveProof(line.meter, Date.now(), catalog.quotaDisplay === 'money')
      if (catalog?.requireFreshWindows) return !freshWindows(line.meter)
      if (ch?.strictMeter || catalog?.strictMeter) {
        const m = line.meter, now = Date.now()
        return !m || !workMeterVerified(m) || !(m.checkedAt <= now) || isOld(m, now)
      }
      return false
    }
    if (this.needsConsent(line)) return false
    if (!this.consent.holds(line.ep.id)) return true
    if (catalog.requirePrepaid || catalog.quotaCredential) return !consentMeterAllows(catalog, line.meter, Date.now())
    return catalog.meterMode === 'http' ? !freshWindows(line.meter) : this.d.check !== undefined && (!line.meter || line.meter.readFailed === true)
  }
  cap(route: LiveRoute): number { return this.d.registry.get(route)?.safetyLimit ?? DEFAULT_ROUTE_SAFETY }
  allowedRoute(route: LiveRoute): boolean { return isAllowedChannel(this.d.registry.get(route)) }
  /** True for DeepSeek official balance AND any custom `billing: 'payg'` provider (enforces all 6 payg locks). */
  paid(line: Line): boolean { return isOfficialBalanceRoute(line.ep.route) || this.billing(line.ep.route) === 'payg' }
  /** Configured account-level ceiling for a group (never multiplied by key count; single-key legacy plans honor ep.limit). */
  configuredGroupCap(groupId: string): number {
    const g = this.plan.groups.find(x => x.id === groupId)
    if (!g) return LIMIT_GUARD
    const own = this.plan.endpoints.filter(e => e.group === groupId)
    const raw = own.length === 1 ? Math.max(g.limit, own[0]!.limit) : g.limit
    return Math.max(1, Math.min(this.cap(g.route), LIMIT_GUARD, Math.round(raw)))
  }
  /** Effective account-level concurrent cap for a group, incorporating learned multi-key backoff when in auto mode (P2-12). */
  groupCap(groupId: string): number {
    const configured = this.configuredGroupCap(groupId)
    const g = this.plan.groups.find(x => x.id === groupId)
    if (!g || isOfficialBalanceRoute(g.route) || this.modes.groups[groupId] === 'fixed') return configured
    const learned = this.groupLearned.get(groupId)
    return learned !== undefined ? Math.max(1, Math.min(configured, learned)) : configured
  }
  /** Effective per-line concurrent cap, bounded by its account group's hard cap. */
  limit(line: Line): number { return Math.max(1, Math.min(this.groupCap(line.ep.group), line.fixed ?? line.limit)) }
  /** Effective account-level concurrent cap across active keys in a group. */
  groupLimit(groupId: string, model?: string): number {
    const cap = this.groupCap(groupId)
    const own = [...this.lines.values()].filter(l => l.ep.group === groupId && (model === undefined ? this.on(l.ep) : this.usable(l, model)))
    return own.length ? Math.max(1, Math.min(cap, own.reduce((n, l) => n + this.limit(l), 0))) : cap
  }
  groupBusy(groupId: string): number {
    let n = 0
    for (const l of this.lines.values()) if (l.ep.group === groupId) n += l.slots.busy
    return n
  }
  groupAdmitted(groupId: string): number {
    let n = 0
    for (const l of this.lines.values()) if (l.ep.group === groupId) n += l.slots.admitted
    return n
  }
  activeHomes(now = Date.now()): ReadonlySet<string> {
    const out = new Set<string>()
    for (const [id, at] of this.activeUserHomes) {
      if (now - at <= ACTIVE_HOME_MS) out.add(id)
      else this.activeUserHomes.delete(id)
    }
    return out
  }
  /** The snapshot is taken before sending. Later edits must not move this request to a new account. */
  usageBinding(ep: EndpointConfig, pool?: string) {
    const seen = this.replay.seen.get(ep.id)
    return { route: ep.route, group: ep.group, providerRef: ep.providerRef ?? this.d.registry.get(ep.route)?.defaultProvider,
      rekeyed: seen?.rekeyed ?? 0, key: bindingId(ep.route, seen?.ref), pool }
  }
  current(line: Line): boolean { return !this.closed && this.lines.get(line.ep.id) === line }
  isSubscriptionOnly(id: string): boolean { return (this.sessions.get(id)?.t3 ?? 0) > 0 }
  /** Only reflects the DeepSeek official balance switch, never custom `payg` providers. */
  isOfficialEnabled(): boolean { return [...this.lines.values()].some(l => isOfficialBalanceRoute(l.ep.route) && this.on(l.ep)) }

  /** Only subscriptions and the explicitly enabled official balance can supply a route. */
  on(ep: EndpointConfig): boolean {
    if (!ep.enabled || !this.allowedRoute(ep.route)) return false
    if (isOfficialBalanceRoute(ep.route)) return ep.paidApproved === true && this.insufficient === undefined
    const channel = this.d.registry.get(ep.route)
    return channel?.billing === 'subscription' || channel?.catalog?.billingBoundary === 'requires-proof'
      || channel?.catalog?.overageConsent !== undefined
  }

  safeTarget(l: Line, model?: string, strict = false): Target | undefined { try { return this.d.target(l.ep, model, strict) } catch { return undefined } }
  usable(line: Line, model?: string): boolean {
    return this.on(line.ep) && !this.needsConsent(line) && !this.needsProof(line) && this.safeTarget(line, model) !== undefined
      && (!DEFAULT_REGISTRY.get(line.ep.route)?.catalog?.overageConsent || this.consent.current(line.ep.id))
  }
  /** True when `line` is enabled and has a valid provider/model target for Flash 1214 or any configured subscription model (P2-16). */
  canRead(line: Line, model?: string): boolean {
    if (!this.on(line.ep)) return false
    if (this.safeTarget(line, model) !== undefined) return true
    if (model !== undefined && this.safeTarget(line) !== undefined) return true
    if (this.paid(line)) return false
    const candidates = new Set<string>([
      ...this.d.models?.() ?? [],
      ...(this.d.registry.get(line.ep.route)?.catalog?.supportedModelIds ?? []).flatMap(id => [id, modelKey(id)]),
      ...line.others.keys(),
      ...this.queue.flatMap(w => w.want.model ? [w.want.model] : []),
    ])
    for (const m of candidates) if (this.safeTarget(line, m) !== undefined) return true
    return false
  }
  /** True when a work-routes allowed line still has a bounded quota verification read available or in flight (P1-04). */
  canWorkVerify = (endpointId: string, now = Date.now()): boolean => {
    if (!this.d.check) return false
    const l = this.lines.get(endpointId)
    if (!l || !this.canRead(l)) return false
    if (l.reading !== undefined) return true
    const wr = l.workRead
    if (!wr || wr.tries < 2) return true
    return wr.failedAt !== undefined && now - wr.failedAt >= WAIT.readEveryMs
  }

  own(line: Line, model?: string): Own {
    if (model === undefined) return line
    if (!line.others.has(model)) line.others.set(model, { restUntil: 0, strikes: 0, samples: 0, speedAt: 0 })
    return line.others.get(model)!
  }
  keyOf(line: Line): KeyHealth | undefined { return this.replay.seen.get(line.ep.id)?.key }
  /** The line as this model finds it: its own per-model trouble/cache/speed plus account-level auth/rate/quota/billing (P1-06/P2-15). */
  as(line: Line, model?: string): Line {
    const own = this.own(line, model)
    const acct = line.acct
    const now = Date.now()
    adjustBackoff(own, now)
    adjustBackoff(acct, now)
    const key = this.keyOf(line), other = key?.rest
    if (other) adjustBackoff(other, now)
    const local: AccountHealth = own.restUntil >= acct.restUntil ? own : acct
    const rest = other && other.restUntil > local.restUntil ? other : local
    const paused = acct.paused ?? own.paused ?? (key?.denied?.keyDenied ? key.denied.paused : undefined)
    return {
      ...line,
      score: undefined, ttft: undefined, tps: undefined, baseTps: undefined, baseTtft: undefined,
      degradedRun: undefined, severeRun: undefined, degradedAt: undefined, qualityUntil: undefined, qualityReason: undefined,
      cacheSamples: undefined, cacheCursor: undefined,
      ...own,
      restUntil: rest.restUntil, restKind: rest.restKind, guess: rest.guess, retrySource: rest.retrySource,
      paused, ...local.restUntil <= now && rest.restUntil > now ? { keyRest: true as const } : {},
      strikes: Math.max(own.strikes, acct.strikes),
      silent: own.silent, chatDenied: own.chatDenied,
    }
  }

  /** Enabled and allowed, but DSH has no such provider (yet): the panel says 「未接入」, never 「已停用」. */
  notSetUp(line: Line, model?: string): boolean { return this.on(line.ep) && this.safeTarget(line, model) === undefined }

  /** Why DSH's settings cannot serve this line, independent of its switch. */
  problem(l: Line, model?: string): string | undefined {
    try { this.d.target({ ...l.ep, enabled: true }, model) } catch (e) {
      return addressIssueOf(e) ?? (e instanceof Error ? e.message : 'PROVIDER_NOT_CONFIGURED')
    }
    return belowMinimum(this.d.contextWindow?.(l.ep, model)) ? 'WINDOW_TOO_SMALL' : undefined
  }

  /** The usable lines, each with where it goes. A pass over the queue asks DSH's settings once a model (factsBy): each
   * decision needs it for every line many times over, and nothing changes them while the pass runs. */
  ready(model?: string): ReadonlyMap<Line, Target> {
    return new Map([...this.lines.values()].flatMap((l): [Line, Target][] => {
      if (this.needsConsent(l)) return []
      if (this.needsProof(l) && !l.reading && !l.spent && !silent(l)) return []
      const target = this.on(l.ep) ? this.safeTarget(l, model) : undefined
      return target ? [[l, target]] : []
    }))
  }

  /** What the router acts on: the legacy `official` row, any line no longer allowed (old pay-as-you-go channels) and an
   * official balance never consented to (on, `paidApproved` unset) are off, whatever an older version stored. Memory
   * only; the next save writes it. */
  normalized(plan: EndpointPlan): EndpointPlan {
    const off = (e: EndpointConfig) => {
      if (e.route === 'official') return true
      if (isOfficialBalanceRoute(e.route)) return e.paidApproved !== true
      const ch = this.d.registry.get(e.route)
      if (!ch) {
        // P2-17: preserve saved enabled intent when a known custom subscription temporarily disappears on startup
        // (zero sends while unregistered because state.on() requires allowedRoute + subscription billing).
        if (e.paidApproved === true || !e.providerRef || !this.d.registry.dropUnknown) return true
        return this.d.registry.dropUnknown([e.providerRef]) === true
      }
      if (!isAllowedChannel(ch)) return true
      if (ch.custom === true) return ch.billing !== 'subscription' || !e.providerRef || e.paidApproved === true
      return false
    }
    if (!plan.endpoints.some(e => off(e) && (e.enabled || e.paidApproved === true))) return plan
    return { ...plan, endpoints: plan.endpoints.map(e => off(e) ? { ...e, enabled: false, paidApproved: false } : e) }
  }

  composePlan(stored: EndpointPlan): EndpointPlan {
    if (!this.officialOverlay.endpoints.length || stored.endpoints.some(e => isOfficialBalanceRoute(e.route))) return stored
    return {
      ...stored,
      groups: [...stored.groups, ...this.officialOverlay.groups],
      endpoints: [...stored.endpoints, ...this.officialOverlay.endpoints],
    }
  }

  /** `model`: another one than Flash 1214, which alone may use the official balance: there it goes by 「自动」. */
  pickOf(id: string, model?: string): LivePick {
    // The conversation a task follows may not be open yet after a restart (or evicted to lightweight memPicks, P2-19).
    const own = (sid: string): Choice & { follow?: string } | undefined =>
      this.sessions.get(sid) ?? this.memPicks.get(sid) ?? this.picks.get(sessionTag(sid))
    let cur = own(id)
    const seen = new Set([id])
    for (let d = 0; d < 8 && cur?.follow !== undefined && cur.picked === undefined; d++) {
      if (seen.has(cur.follow)) break
      seen.add(cur.follow)
      cur = own(cur.follow)
    }
    const pick = cur?.pick ?? 'auto'
    return model !== undefined && isOfficialBalanceRoute(pick) ? 'auto' : pick
  }

  /** Re-evaluate current DSH bindings after edits, including immediately before admission. */
  sharedLimits() {
    return sharedCapacity(this.lines, this.readBindings?.(this.plan.endpoints) ?? [], this.seats, {
      group: id => this.groupLimit(id), line: line => this.limit(line), learned: this.groupLearned,
    })
  }

  /** Every line as it stands now for one model. */
  facts(model?: string, ready = this.ready(model), pools = this.sharedLimits(), via: 'dsh' | 'gateway' = 'dsh'): LineNow[] {
    const { groups } = this.plan, d = this.d
    return [...this.lines.values()].map(line => {
      const window = d.contextWindow?.(line.ep, model) ?? 0
      const l = this.as(line, model), groupAt = groups.findIndex(g => g.id === l.ep.group), pool = pools.get(l.ep.group)
      const problem = !ready.has(line) && this.on(l.ep) ? this.problem(l, model) : undefined
      return {
        id: l.ep.id, route: l.ep.route, group: l.ep.group, groupAt, resetDay: groups[groupAt]?.monthlyResetDay,
        quota: d.registry.get(l.ep.route)?.quota,
        paymentHold: model === undefined && l.ep.enabled ? this.paymentHold(l.ep, problem) : undefined,
        sharedAccountCache: hasSharedAccountCache(l.ep.route),
        paid: this.paid(l), on: this.on(l.ep) && !this.needsConsent(l), at: via === 'dsh' && belowMinimum(window) ? undefined : ready.get(line), busy: l.slots.busy, limit: this.limit(l),
        groupLimit: this.groupCap(l.ep.group), ...pool ? sharedFacts(pool, l.ep.id) : {},
        // 账号在，只是模型名没写或写错：和发出去才发现“找不到模型”的一样说。
        paused: l.paused ?? (problem === 'MODEL_NOT_CONFIGURED' ? 'model' : undefined), restUntil: l.restUntil, restKind: l.restKind, guess: l.guess,
        keyRest: l.keyRest, retrySource: l.retrySource, strikes: l.strikes, lifted: l.lifted,
        silent: l.silent, spent: l.spent, reading: l.reading !== undefined, recheck: (l.reading || silent(l)) && this.needsProof(l) ? 'reading' : l.recheck, meter: l.meter,
        score: l.score, ttft: l.ttft, ...l.score !== undefined ? { speedAt: l.speedAt } : {},
        sees: d.supportsImage?.(l.ep, model) === true, window, lastWindow: d.lastWindow?.(l.ep, model),
      }
    })
  }
  /** The facts for each model, worked out once until `again`. */
  factsBy(): { of(model?: string): LineNow[]; again(): void } {
    const ready = new Map<string | undefined, ReadonlyMap<Line, Target>>(), facts = new Map<string | undefined, LineNow[]>()
    return {
      of: model => {
        if (!ready.has(model)) ready.set(model, this.ready(model))
        if (!facts.has(model)) facts.set(model, this.facts(model, ready.get(model)))
        return facts.get(model)!
      },
      again: () => { ready.clear(); facts.clear() },
    }
  }

  /** An upgrade must not substitute a charge for a previously working subscription.
   * While DSH is loading, an incomplete model list may still contain a retired model. */
  private paymentHold(ep: EndpointConfig, problem?: string): LineNow['paymentHold'] {
    const channel = DEFAULT_REGISTRY.get(ep.route)
    if (channel?.core && channel.billing === 'subscription'
      && (problem === 'SUBSCRIPTION_TRAILING_SLASH' || problem === 'SUBSCRIPTION_MODEL_URL')) return problem
    const retired = channel?.catalog?.retiredFlashIds
    if (!retired?.length) return
    let models
    try { models = this.d.configuredModels?.(ep) } catch { return 'retired' }
    if (!Array.isArray(models) || !models.length || models.some(m => typeof m?.id !== 'string' || retired.includes(m.id.trim()))) return 'retired'
  }

  declinedRoute(sessionId: string, model?: string, inputTokens?: number) {
    const prior = this.sessions.get(sessionId)?.declined
    return prior && prior.model === model && inputTokens !== undefined && inputTokens >= prior.inputTokens ? prior.route : undefined
  }
  /** What a request wants, and what its conversation remembers now. */
  who(want: Want, facts: readonly LineNow[]): Who {
    const { account, sent, receipts, declined }: Partial<Sess> = this.sessions.get(want.sessionId) ?? {}
    const declinedRoute = this.declinedRoute(want.sessionId, want.model, want.inputTokens)
    const pick = this.pickOf(want.sessionId, want.model)
    const pay = want.pay !== 'never' && pick === 'auto' && facts.some(f => f.paymentHold) ? 'never' : want.pay
    const old = declined?.overflow
    const overflow = old && declinedRoute && want.stepKey && old.step !== want.stepKey
      && (this.replay.seen.get(old.id)?.rekeyed ?? 0) <= old.epoch ? old : undefined
    return { ...want, pick, pay, account, sent, receipts, declinedRoute, overflow }
  }

  get rule(): Rule {
    const activeUserHomes = this.activeHomes()
    let cap = this.modes.totalLimit
    if (cap !== undefined) for (const seat of this.seats) {
      if (seat.slots !== this.lines.get(seat.endpointId)?.slots) cap = Math.max(0, cap - 1)
    }
    return {
      ...this.share, balanceTurn: this.balanceTurn, cap, attendedMs: WAIT.attendedMs,
      ...activeUserHomes.size ? { activeUserHomes } : {},
    }
  }

  /** What this request does now. Read only: the panel asks it too, so what it says is what happens. */
  choose(w: Waiter, now: number, facts = this.facts(w.want.model)): Decision {
    return choose({ ...this.who(w.want, facts), since: w.since, asked: w.asked, keyWait: w.keyWait, rateBy: w.step?.rateBy, limit: w.limit },
      workFacts(w.want, facts, id => this.canWorkVerify(id, now)), this.rule, now)
  }

  /** Enqueue and cancellation may not touch a seat. Publish their revision before synchronous wait listeners run. */
  syncQueueSize(): void {
    if (this.#reportedQueueSize === this.queue.length) return
    this.#reportedQueueSize = this.queue.length
    this.changed()
  }

  changed(): void {
    this.version++
    if (this.notify || !this.linesWatchers.size || this.closed) return
    this.notify = true
    queueMicrotask(() => {
      this.notify = false
      if (this.closed) return
      for (const receive of [...this.linesWatchers]) { try { receive() } catch { /* a watcher cannot alter dispatch */ } }
    })
  }
}
