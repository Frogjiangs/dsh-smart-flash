/** What the files of the lines share, one object per plugin, handed over as the first argument: each line as it stands, what
 * each conversation remembers, who waits, what the owner set. And the questions all of them ask, which change nothing. */
import { LIMIT_GUARD, type EndpointConfig, type EndpointPlan, type EndpointStore, type LimitMode } from '../src/endpoints.ts'
import { DEFAULT_ROUTE_SAFETY, isAllowedChannel, isOfficialBalanceRoute, type BillingKind, type ChannelRegistry } from './channels.ts'
import { choose, type Account, type Decision, type Limits, type LineNow, type Rule, type Want as Wanted, type Who } from './choose.ts'
import type { LiveAcquireHandover, LiveBinding, LiveLease, LiveMeter, LivePick, LiveRoute, LiveSharePolicy, LiveView } from './contracts.ts'
import type { Pause, Rest } from './failures.ts'
import { hasSharedAccountCache } from './profiles/builtin.ts'
import { sessionTag } from './run-log.ts'

/** The only numbers the rules use (tests may shorten them). */
export const WAIT = {
  attendedMs: 120_000, unattendedMs: 6 * 3_600_000, restMs: 2_000, restMaxMs: 60_000, rateMaxMs: 30_000,
  /** A rest of our own is this much shorter or longer at random (rule 3); upstream's time is kept as said. */
  jitter: 0.2,
  /** A seat with no sign of life for this long ends as unknown (a bug backstop: the adapter always returns its seats,
   * and a send that keeps flowing says so through `alive()`). */
  seatMaxMs: 1_800_000,
  /** First retry of a state write the disk refused (doubles, up to a minute). */
  diskRetryMs: 1_000,
  /** Quota is read again for the panel at most this often per line. */
  readEveryMs: 60_000,
  /** …and at most this often while a line works and nobody looks (0.2.27 read a busy line every 10 s; 15 s keeps
   * two lines of one Ollama account within its 10 readings a minute). */
  workReadMs: 15_000,
  /** A reset already past while upstream still says used up: read again after this, doubling, at most restMaxMs. */
  lateLookMs: 10_000,
  /** Learning adds a seat on one line at a time across all lines, at least this far apart (rule 5). */
  probeGapMs: 15_000,
  /** While someone waits the queue is looked at at least this often: a timer set hours ahead comes late when the computer
   * slept or its clock was put right. */
  lookMs: 30_000,
  /** …and this often while a line that went silent cannot be read either: the network may be back any moment. */
  lostMs: 5_000,
  /** A wait whose end was slept through gets this much longer: the network and the quota readings come back first. */
  wokeMs: 60_000,
}
/** A moment missed by this much was slept through, not just served late. */
export const SLEPT_MS = 10_000
/** How long a foreground user's home endpoint stays soft-reserved against background floods (5 min). */
export const ACTIVE_HOME_MS = 5 * 60_000
export const CACHE_WINDOW = 20
export const CLOSED = '智能订阅已停用'
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
export type Target = { route: LiveRoute; provider: string; model: string; baseURL: string; maxTokens?: number }
export type AccountBinding = { readonly id: string; readonly provider: string; readonly route: string; readonly ref: string; readonly url?: string }
/** Retries share the step deadline. T3 stays subscription-only, including legacy `sending` requests. */
export type AcquireOptions = LiveAcquireHandover & {
  readonly workRoutes?: ReadonlySet<string>
  readonly background?: boolean; readonly sending?: boolean
  /** Supplied by the live session adapter, never by an endpoint or the model. */
  readonly primary?: boolean; readonly afterCheckpoint?: boolean
}
export type Result = Parameters<LiveLease['finish']>[0]
export type Receipt = LiveView['receipts'][number]
export type Seat = LiveLease & { receipt(): Readonly<Receipt>; /** The thinking level it was sent with. */ level(): string | undefined }
export type LiveWait = { reason: 'capacity' | 'quota_check' | 'rate_limited' | 'quota_reset'; route?: string;
  accountWait?: true; since: number; until?: number }
export interface SharePolicySnapshot extends Required<LiveSharePolicy> { version: 1 }
export type ModesSnapshot = { version: 1; groups: Record<string, LimitMode>; endpoints: Record<string, LimitMode>; totalLimit?: number }
/** Why the official balance is off in memory but not yet on disk: a 402, or the owner's switch the store refused. */
export type OfficialOffBy = 'balance' | 'user'
/** The state files Lines writes (state-files.ts write), beside endpoints.sqlite. */
export type StateFile = 'lines' | 'modes' | 'share' | 'picks'
export type SavedLines = { lines?: Record<string, { limit?: unknown; score?: unknown; scoreAt?: unknown; spent?: unknown; rekeyed?: unknown }>; officialOff?: unknown; offBy?: unknown }
/** What a line went through with one model, and how fast it answers it. */
export type Own = {
  /** Health: ok, cooling (`restUntil` ahead) or paused (`paused`: why; a settings change, a refresh or the user's own
   * next message getting through lifts it). */
  restUntil: number; strikes: number; restKind?: Rest; paused?: Pause
  /** A subscription whose last send got no answer, or lost it halfway: the line's trouble, or the network's (line-health.ts read). */
  silent?: boolean
  retrySource?: 'provider' | 'router'
  /** Nobody said when this rest ends: the time is ours. */
  guess?: boolean
  score?: number; ttft?: number; samples: number; speedAt: number
  /** EWMA output speed (tokens/sec) from non-auxiliary replies with outputTokens >= 30 and genMs >= 200. */
  tps?: number
  /** Low-concurrency (wasBusy <= 2) baseline speed (tokens/sec) and TTFT (ms). */
  baseTps?: number; baseTtft?: number
  /** Consecutive high-concurrency replies showing slowdown or queueing. */
  degradedRun?: number
  /** Consecutive high-concurrency replies confirming severe slowdown or queueing. */
  severeRun?: number
  /** Timestamp of the latest degradation sample (for 5-minute half-life decay). */
  degradedAt?: number
  /** Quality-degradation cooldown end (epoch ms) and reason. */
  qualityUntil?: number; qualityReason?: 'tps' | 'ttft'
}
export type Line = Own & {
  ep: EndpointConfig
  /** Per-key prompt counters only, in memory. Revision orders completions across keys even within one millisecond. */
  cacheSamples?: { input: number; cacheRead?: number; revision: number }[]
  cacheCursor?: number
  /** Every other model than Flash 1214: what it alone went through here. Flash 1214's trouble is the line's, for all. */
  others: Map<string, Own>
  // In-flight slots belong to the row. Health, readings and admission belong to its current provider.
  slots: { busy: number; admitted: number }; limit: number; fixed?: number
  /** In-flight seats on this line, each tracking the peak concurrency it overlapped with. */
  open: Set<{ peak: number }>
  /** When it last got a fresh chance, as a count (line-health.ts lift): a step's refusal from before then stands no more. */
  lifted?: number
  /** When a rate refusal last took a seat away (rule 5: at most one a minute). */
  decAt: number
  /** Good answers in a row, and whether it was used to its limit, since the limit last moved: both are asked for before a
   * lowered limit goes back up by one (line-health.ts, INV-03a: never above what the owner set). */
  okRun: number; full: boolean
  /** When it last went up; not before `nextProbeAt` again. `probeHoldMs`: that wait, doubled each time the seat had to go again. */
  probedAt?: number; nextProbeAt?: number; probeHoldMs?: number
  meter?: LiveMeter; readAt: number; reading?: Promise<void>
  /** The latest reading says the quota is used up: `back` when upstream says it returns (past: when it is read again;
   * unknown: none), `look` when it is read again, `late` how often in a row the reset came and the quota did not,
   * `floor` when stopped by the route's low-balance floor rather than zero/threshold exhaustion. */
  spent?: { back?: number; look: number; late?: number; floor?: true }
  spentUntil?: number
  /** A rate refusal may be the quota running out (0.2.27 marked its reading stale): once the rest is over, the next
   * request reads it again first (`due`), and while that reading is out (`reading`) the line takes no new work. */
  recheck?: 'due' | 'reading'
  /** A request was answered after the usage page last refused this key: the key works, whatever that page says. */
  answered?: true
}
export const owns = (l: Line): Own[] => [l, ...l.others.values()]
export const silent = (l: Line): boolean => owns(l).some(o => o.silent)
/** When a line that went silent was last read in vain: perhaps the network is down. Infinity: it was not. */
export const lostAt = (l: Line): number => silent(l) && l.meter?.readFailed ? l.meter.lastAttemptAt ?? l.meter.checkedAt : Infinity
export type Sess = {
  pick: LivePick
  /** The line it used last, for the panel, and for which other model than Flash 1214. */
  last?: string; model?: string
  /** The subscription that last answered a main request, in this run or by the conversation's own history. */
  account?: Account
  /** Main requests sent, the official line's too: with none, an automatic choice is the first (choose.ts) */
  sent?: number
  /** Only requests made here. Follows the lifetime of this session, including deferred disposal. */
  receipts?: Receipt[]
  // A forced return remains independent of the parent even after the switch is back on.
  picked?: { by?: 't3' | 'user'; at: number } | { by: 'fallback'; note?: string }
  t3: number; follow?: string; disposed?: boolean
  /** The step it asks for now, told by its deadline (the same on every try), and when that step first asked. `seat`,
   * `noQuota`: its limits since lines.ts extend moved them. */
  step?: { until: number; at: number; seat?: number; noQuota?: boolean }
  /** Endpoint whose tryStopped probe just hit a transient 5xx/connect failure on this session (allows same-step reprobe without clearing paused). */
  reprobe?: string
}
/** What a session was told to use, and by whom: all that picks.json keeps of it. */
export type Choice = Pick<Sess, 'pick' | 'picked'>
export type Want = Wanted & { sessionId: string; cacheWarm: boolean; paidOnce?: boolean; workRoutes?: ReadonlySet<string>; reprobe?: string }
export function withinWorkRoutes(only: ReadonlySet<string> | undefined, route: string, meter?: LiveMeter): boolean {
  return !only || (only.has(route) && meter?.eligible === true && !meter.stale && !meter.readFailed && !meter.quotaUnknown)
}
// Leave every busy count in place for the global and per-account caps.
export const workFacts = (want: Want, facts: LineNow[]): LineNow[] => !want.workRoutes && want.reprobe === undefined ? facts : facts.map(l => {
  const off = want.workRoutes !== undefined && !withinWorkRoutes(want.workRoutes, l.route, l.meter)
  const unpause = want.reprobe === l.id && l.paused !== undefined
  return !off && !unpause ? l : { ...l, ...off ? { on: false } : {}, ...unpause ? { paused: undefined } : {} }
})
export type Waiter = {
  want: Want; /** When this try asked, and when its step first did. */ since: number; asked: number; limit: Limits
  wakeAt: number
  step?: Sess['step']
  resolve: (seat: Seat) => void; reject: (error: Error) => void; cleanup: () => void
}
export type LinesDeps = {
  store: EndpointStore
  registry: ChannelRegistry
  /** The line's send target for Flash 1214 or another model, or throws when it is not configured.
   * When `strict` is true (cross-account replay), also verify the host's live effective config fail-closed. */
  target(ep: EndpointConfig, model?: string, strict?: boolean): Target
  check?(ep: EndpointConfig, signal: AbortSignal): Promise<LiveBinding>
  contextWindow?(ep: EndpointConfig, model?: string): number | undefined
  supportsImage?(ep: EndpointConfig, model?: string): boolean
  /** Cancel background warming. Its normal settlement gives the seat back and wakes the queue. */
  yieldWarm?(): void
  /** State files; leave out to keep everything in memory. */
  file?: string
  sharePolicyFile?: string
  /** 0.2.25/0.2.26 `limit-modes.json`: which groups the user fixed, and the cap on all lines at once. */
  modesFile?: string
}
export const offIn = (plan: EndpointPlan): EndpointPlan => ({
  ...plan,
  endpoints: plan.endpoints.map(e => isOfficialBalanceRoute(e.route) ? { ...e, enabled: false, paidApproved: false } : e),
})
/** The official balance on, or consented to, in a stored plan: what an off still has to clear. */
export const officialOnIn = (plan: EndpointPlan): boolean =>
  plan.endpoints.some(e => isOfficialBalanceRoute(e.route) && (e.enabled || e.paidApproved === true))

type ActiveSeat = { sessionId: string; warmEndpoint?: string; release: (r: Result) => void }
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
  /** Each row bound to another provider in this run, with the provider it left: what a history says about the two is from
   * before, and stays so when the row is bound back. */
  readonly left = new Set<string>()
  /** 换密钥前后的思考怎么分（replay-epoch.ts）：每个账号上次看到的绑定和它换密钥的时刻（0：没换过），以及其中最近的一次。 */
  readonly replay = { last: 0, seen: new Map<string, { ref?: string; sig?: string; rekeyed: number }>() }
  readBindings?: (endpoints: readonly EndpointConfig[]) => readonly AccountBinding[]
  readonly queue: Waiter[] = []
  readonly seats = new ActiveSeats(() => this.changed())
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
  /** Preserved lines.json entries while endpoints.sqlite is unreadable at boot, so flushes do not wipe extra accounts. */
  bootLines?: SavedLines['lines']
  /** State files the disk has not taken yet (state-files.ts flush retries them: 1 s, doubling, at most a minute; once more at the end). */
  readonly unsaved = new Set<StateFile>()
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
    this.wake = wake
    this.apply = apply
    this.storedPlan = this.normalized(d.store.read())
    this.plan = this.composePlan(this.storedPlan)
  }

  billing(route: LiveRoute): BillingKind { return this.d.registry.get(route)?.billing ?? 'unknown' }
  cap(route: LiveRoute): number { return this.d.registry.get(route)?.safetyLimit ?? DEFAULT_ROUTE_SAFETY }
  allowedRoute(route: LiveRoute): boolean { return isAllowedChannel(this.d.registry.get(route)) }
  /** True for DeepSeek official balance AND any custom `billing: 'payg'` provider (enforces all 6 payg locks). */
  paid(line: Line): boolean { return isOfficialBalanceRoute(line.ep.route) || this.billing(line.ep.route) === 'payg' }
  /** Account-level configured cap for a group (never multiplied by key count; single-key legacy plans honor ep.limit). */
  groupCap(groupId: string): number {
    const g = this.plan.groups.find(x => x.id === groupId)
    if (!g) return LIMIT_GUARD
    const own = this.plan.endpoints.filter(e => e.group === groupId)
    const raw = own.length === 1 ? Math.max(g.limit, own[0]!.limit) : g.limit
    return Math.max(1, Math.min(this.cap(g.route), LIMIT_GUARD, Math.round(raw)))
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
  current(line: Line): boolean { return !this.closed && this.lines.get(line.ep.id) === line }
  isSubscriptionOnly(id: string): boolean { return (this.sessions.get(id)?.t3 ?? 0) > 0 }
  /** Only reflects the DeepSeek official balance switch, never custom `payg` providers. */
  isOfficialEnabled(): boolean { return [...this.lines.values()].some(l => isOfficialBalanceRoute(l.ep.route) && this.on(l.ep)) }

  /** Only subscriptions and the explicitly enabled official balance can supply a route. */
  on(ep: EndpointConfig): boolean {
    if (!ep.enabled || !this.allowedRoute(ep.route)) return false
    if (isOfficialBalanceRoute(ep.route)) return ep.paidApproved === true && this.insufficient === undefined
    return this.billing(ep.route) === 'subscription'
  }

  safeTarget(l: Line, model?: string, strict = false): Target | undefined { try { return this.d.target(l.ep, model, strict) } catch { return undefined } }
  usable(line: Line, model?: string): boolean { return this.on(line.ep) && this.safeTarget(line, model) !== undefined }

  own(line: Line, model?: string): Own {
    if (model === undefined) return line
    if (!line.others.has(model)) line.others.set(model, { restUntil: 0, strikes: 0, samples: 0, speedAt: 0 })
    return line.others.get(model)!
  }
  /** The line as this model finds it: its own trouble, and the account's. Flash 1214 refused by name or permission says
   * nothing about another model. */
  as(line: Line, model?: string): Line {
    const own = this.own(line, model)
    if (own === line) return line
    const { restUntil, restKind, guess, retrySource } = own.restUntil > line.restUntil ? own : line
    return { ...line, score: undefined, ttft: undefined, tps: undefined, baseTps: undefined, baseTtft: undefined,
      degradedRun: undefined, severeRun: undefined, degradedAt: undefined, qualityUntil: undefined, qualityReason: undefined,
      ...own, restUntil, restKind, guess, retrySource,
      paused: own.paused ?? (line.paused === 'auth' || line.paused === 'login' ? line.paused : undefined),
      strikes: Math.max(line.strikes, own.strikes), silent: line.silent || own.silent }
  }

  /** Enabled and allowed, but DSH has no such provider (yet): the panel says 「未接入」, never 「已停用」. */
  notSetUp(line: Line): boolean { return this.on(line.ep) && this.safeTarget(line) === undefined }

  /** Why DSH's settings cannot serve this line, its switch aside (index.ts routeProfile's code). For the view only. */
  problem(l: Line, model?: string): string | undefined {
    try { this.d.target({ ...l.ep, enabled: true }, model) } catch (e) { return e instanceof Error ? e.message : 'PROVIDER_NOT_CONFIGURED' }
    return undefined
  }

  /** The usable lines, each with where it goes. A pass over the queue asks DSH's settings once a model (factsBy): each
   * decision needs it for every line many times over, and nothing changes them while the pass runs. */
  ready(model?: string): ReadonlyMap<Line, Target> {
    return new Map([...this.lines.values()].flatMap((l): [Line, Target][] => {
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
      if (!isAllowedChannel(ch)) return true
      if (ch?.custom === true) return ch.billing !== 'subscription' || !e.providerRef || e.paidApproved === true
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
    // The conversation a task follows may not be open yet after a restart.
    const own = (sid: string): Choice & { follow?: string } | undefined => this.sessions.get(sid) ?? this.picks.get(sessionTag(sid))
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

  /** Every line as it stands now for one model. */
  facts(model?: string, ready = this.ready(model)): LineNow[] {
    const { groups } = this.plan, d = this.d
    return [...this.lines.values()].map(line => {
      const l = this.as(line, model), groupAt = groups.findIndex(g => g.id === l.ep.group)
      return {
        id: l.ep.id, route: l.ep.route, group: l.ep.group, groupAt, resetDay: groups[groupAt]?.monthlyResetDay,
        quota: d.registry.get(l.ep.route)?.quota,
        sharedAccountCache: hasSharedAccountCache(l.ep.route),
        paid: this.paid(l), on: this.on(l.ep), at: ready.get(line), busy: l.slots.busy, limit: this.limit(l),
        groupLimit: this.groupCap(l.ep.group),
        // 账号在，只是模型名没写或写错：和发出去才发现“找不到模型”的一样说。
        paused: l.paused ?? (this.notSetUp(l) && this.problem(l, model) === 'MODEL_NOT_CONFIGURED' ? 'model' : undefined), restUntil: l.restUntil, restKind: l.restKind, guess: l.guess, strikes: l.strikes, lifted: l.lifted,
        silent: l.silent, spent: l.spent, reading: l.reading !== undefined, recheck: l.recheck, meter: l.meter,
        score: l.score, ttft: l.ttft, ...l.score !== undefined ? { speedAt: l.speedAt } : {},
        sees: d.supportsImage?.(l.ep, model) === true, window: d.contextWindow?.(l.ep, model) ?? 0,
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
      again: () => facts.clear(),
    }
  }

  /** What a request wants, and what its conversation remembers now. */
  who(want: Want): Who {
    const { account, sent, receipts }: Partial<Sess> = this.sessions.get(want.sessionId) ?? {}
    return { ...want, pick: this.pickOf(want.sessionId, want.model), account, sent, receipts }
  }

  get rule(): Rule {
    const activeUserHomes = this.activeHomes()
    return {
      ...this.share, balanceTurn: this.balanceTurn, cap: this.modes.totalLimit, attendedMs: WAIT.attendedMs,
      ...activeUserHomes.size ? { activeUserHomes } : {},
    }
  }

  /** What this request does now. Read only: the panel asks it too, so what it says is what happens. */
  choose(w: Waiter, now: number, facts = this.facts(w.want.model)): Decision {
    return choose({ ...this.who(w.want), since: w.since, asked: w.asked, limit: w.limit }, workFacts(w.want, facts), this.rule, now)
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
