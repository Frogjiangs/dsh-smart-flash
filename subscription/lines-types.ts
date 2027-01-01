/** Pure constants, data types, and stateless helper functions shared by `lines-state.ts` and sibling modules. */
import type { EndpointConfig, EndpointPlan, EndpointStore, LimitMode } from '../src/endpoints.ts'
import { isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import type { Account, Limits, LineNow, Want as Wanted } from './choose.ts'
import type {
  LiveAcquireHandover, LiveBinding, LiveLease, LiveMeter, LiveNoLineTimedOut, LivePick, LiveRoute, LiveSharePolicy, LiveView, SendAuthorization,
} from './contracts.ts'
import type { Pause, Rest } from './failures.ts'
import type { UsageBinding } from './tool-usage.ts'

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
  /** An outside tool waits this long for its cached account, including any quota refresh. */
  gatewayHomeMs: 15_000,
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
export type Seat = LiveLease & { receipt(): Readonly<Receipt>; /** The thinking level it was sent with. */ level(): string | undefined; readonly warm?: true }
export type LiveWait = { reason: 'capacity' | 'quota_check' | 'rate_limited' | 'quota_reset'; route?: string;
  accountWait?: true; since: number; until?: number }
export interface SharePolicySnapshot extends Required<LiveSharePolicy> { version: 1 }
export type ModesSnapshot = { version: 1; groups: Record<string, LimitMode>; endpoints: Record<string, LimitMode>; totalLimit?: number }
/** Why the official balance is off in memory but not yet on disk: a 402, or the owner's switch the store refused. */
export type OfficialOffBy = 'balance' | 'user'
/** The state files Lines writes (state-files.ts write), beside endpoints.sqlite. */
export type StateFile = 'lines' | 'modes' | 'share' | 'picks' | 'consent'
export type SavedLines = { lines?: Record<string, { limit?: unknown; score?: unknown; scoreAt?: unknown; spent?: unknown; rekeyed?: unknown; chatDenied?: unknown }>; officialOff?: unknown; offBy?: unknown }

/** What a line went through with one model, and how fast it answers it. */
export type Own = {
  /** Health: ok, cooling (`restUntil` ahead) or paused (`paused`: why; a settings change, a refresh or the user's own
   * next message getting through lifts it). */
  restUntil: number; strikes: number; restKind?: Rest; paused?: Pause
  /** A dialogue was denied. This is a display hint, never a reason to reroute or to use the balance. */
  chatDenied?: true
  /** Original local backoff, including jitter. Provider deadlines and billing holds have no such cap. */
  backoffMs?: number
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
  /** Per-model prompt cache counters in memory (P2-15: isolated per model, merged across sibling keys). */
  cacheSamples?: { input: number; cacheRead?: number; revision: number }[]
  cacheCursor?: number
}
/** Account-level health shared across every model on the same key/account (auth/login/rate/quota/billing). */
export type AccountHealth = Pick<Own, 'restUntil' | 'backoffMs' | 'strikes' | 'restKind' | 'paused' | 'retrySource' | 'guess'> & {
  /** `paused` came from a chat this key was refused for, not from a usage page: it holds for every row with the key. */
  keyDenied?: true
}

/** Shared only for the lifetime of this route, reference and address. Nothing here is displayed or saved. */
export type KeyHealth = { id: string; rest?: AccountHealth; denied?: AccountHealth }

/** A clock step backwards can make more than the original delay remain. Repair the stored deadline once. */
export function adjustBackoff(health: AccountHealth, now: number): void {
  if (health.backoffMs !== undefined && health.restUntil - now > health.backoffMs) {
    health.restUntil = now + Math.min(health.backoffMs, WAIT.restMaxMs)
  }
}

export type Line = Own & {
  ep: EndpointConfig
  /** Only on what LinesState.as gives: it rests for no reason of its own, another row with its key was refused. */
  keyRest?: true
  /** Account-level health (401/429/quota/billing); kept separate from Flash 1214's per-model 5xx/silence (P1-06). */
  acct: AccountHealth
  /** Every other model than Flash 1214: what it alone went through here. */
  others: Map<string, Own>
  // In-flight slots belong to the row. Health, readings and admission belong to its current provider.
  slots: { busy: number; admitted: number }; limit: number; fixed?: number
  /** In-flight seats on this line, tracking both per-key and account-group peak concurrency (P2-12). */
  open: Set<{ peak: number; groupPeak: number }>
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
   * `floor` when stopped by the route's low-balance floor rather than zero/threshold exhaustion, `fail` consecutive failed probes,
   * `billing` when the plan or its billing stopped it (LiveMeter.billingUnverified): kept here, a failed reading replaces the reason,
   * `unread` when lines.json brought it back and no reading has answered since: the file does not say what stopped it. Memory and words only. */
  spent?: { back?: number; look: number; late?: number; floor?: true; fail?: number; billing?: true; unread?: true }
  spentUntil?: number
  /** A rate refusal may be the quota running out (0.2.27 marked its reading stale): once the rest is over, the next
   * request reads it again first (`due`), and while that reading is out (`reading`) the line takes no new work. */
  recheck?: 'due' | 'reading'
  /** Bounded verification retry state for work-routes.json unread/503 quota checks (P1-04). */
  workRead?: { tries: number; nextAt: number; failedAt?: number }
  /** Timestamp of last successful response on this line (P2-18 Go monthly boundary re-probe guard). */
  lastOkAt?: number
  /** Pending single delayed re-probe for a recently-healthy Go account paused near its monthly reset boundary (P2-18). */
  boundaryProbe?: { at: number; key: number; reason: Pause }
  /** Monthly reset boundary key already probed once (prevents loops on persistent 401/403, P2-18). */
  boundaryProbedAt?: number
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
  account?: Account & { inputTokens?: number }
  /** Last subscription route to reject this conversation's input. Only a hint for voluntary moves. */
  declined?: {
    route: string; model?: string; inputTokens: number
    overflow?: Account & { step: string; epoch: number; window: number; reported?: number }
  }
  /** Main requests sent, the official line's too: with none, an automatic choice is the first (choose.ts) */
  sent?: number
  /** Only requests made here. Follows the lifetime of this session, including deferred disposal. */
  receipts?: Receipt[]
  // A forced return remains independent of the parent even after the switch is back on.
  picked?: { by?: 't3' | 'user'; at: number } | { by: 'fallback'; note?: string }
  t3: number; follow?: string; disposed?: boolean
  /** The step it asks for now, told by its deadline (the same on every try), and when that step first asked. `seat`,
   * `noQuota`: its limits since lines.ts extend moved them. */
  step?: { until: number; at: number; seat?: number; noQuota?: boolean; rateBy?: number }
  /** Endpoint whose tryStopped probe just hit a transient 5xx/connect failure on this session (allows same-step reprobe without clearing paused). */
  reprobe?: string
  /** Deferred T3 stop callbacks released once a busy-disposed session becomes idle (CORE-09). */
  onDisposedIdle?: (() => void)[]
}
/** What a session was told to use, and by whom: all that picks.json keeps of it. */
export type Choice = Pick<Sess, 'pick' | 'picked'>
/** Persisted picks.json snapshot: active pins and timestamped auto revocations. */
export type PicksSnapshot = { picks: Map<string, Choice>; cleared: Map<string, number> }
export type Want = Wanted & LiveNoLineTimedOut & {
  title?: boolean; stepKey?: string
  sessionId: string; cacheWarm: boolean; paidOnce?: boolean; paymentRecordUnavailable?: boolean; paymentRecordBusy?: boolean; workRoutes?: ReadonlySet<string>; reprobe?: string
}

/** A balance with no windows (Ollama's) may say when its plan's month ends (`resetsAt`, from `included.period.until`).
 * An end the reading was already past says nothing: the service has not rolled the month over yet. */
export function periodEnd(m: LiveMeter | undefined): number | undefined {
  if (!m || m.windows?.length || !m.resetsAt) return undefined
  const at = Date.parse(m.resetsAt)
  return Number.isFinite(at) && at > m.checkedAt ? at : undefined
}

/** Nobody has refreshed these numbers for two rounds, or a window has reset since, or the balance's month has ended since
 * they were read (one the service still reports after its end is not old for that). */
export const isOld = (m: LiveMeter, now: number): boolean => m.quotaUnknown !== true && (m.stale === true
  || Math.abs(now - m.checkedAt) > 2 * WAIT.readEveryMs || m.windows?.some(w => Date.parse(w.resetsAt ?? '') <= now) === true
  || (periodEnd(m) ?? Infinity) <= now)

/** A read started before the system clock moved back cannot delay the next quota check. */
export const meterReadDue = (readAt: number, now: number, interval: number): boolean =>
  now < readAt || now - readAt >= interval

export const workMeterVerified = (meter?: LiveMeter): boolean =>
  meter?.eligible === true && !meter.stale && !meter.readFailed && !meter.quotaUnknown
/** Read within the last two minutes, and every window has something left and ends later. */
export function freshWindows(meter?: LiveMeter, now = Date.now()): meter is LiveMeter {
  return workMeterVerified(meter) && meter!.checkedAt <= now && now - meter!.checkedAt <= 2 * WAIT.readEveryMs
    && !!meter!.windows?.length && meter!.windows.every(w => w.status === 'ok' && w.percent < 100 && Date.parse(w.resetsAt ?? '') > now)
}
/** Money-based plans (no window array) verified within two minutes with at least $1 included remaining. */
export function freshMoney(meter?: LiveMeter, now = Date.now()): meter is LiveMeter {
  return workMeterVerified(meter) && meter!.checkedAt <= now && now - meter!.checkedAt <= 2 * WAIT.readEveryMs
    && !meter!.windows?.length && finite(meter!.includedUsd) && meter!.includedUsd >= 1
    && (meter!.resetsAt === undefined || Date.parse(meter!.resetsAt) > now)
}
export function liveProof(meter?: LiveMeter, now = Date.now(), requireMoney = false): boolean {
  if (requireMoney && (meter?.includedUsd === undefined || !(Date.parse(meter.resetsAt ?? '') > now))) return false
  if (meter?.includedUsd !== undefined && (!finite(meter.includedUsd) || meter.includedUsd < 1)) return false
  return (freshWindows(meter, now) || freshMoney(meter, now))
    && meter!.proof?.state === 'active' && meter!.proof.spendPolicy === 'subscription-only' && meter!.proof.validUntil > now
}
export function withinWorkRoutes(only: ReadonlySet<string> | undefined, route: string, meter?: LiveMeter): boolean {
  return !only || (only.has(route) && workMeterVerified(meter))
}
// Leave every busy count in place for the global and per-account caps.
export const workFacts = (want: Want, facts: LineNow[], canVerify?: (endpointId: string) => boolean): LineNow[] =>
  !want.workRoutes && want.reprobe === undefined ? facts : facts.map(l => {
    let off = false, checking = false
    if (want.workRoutes !== undefined) {
      if (!want.workRoutes.has(l.route) || l.quota === 'none' || l.meter?.quotaUnknown === true) off = true
      else if (!workMeterVerified(l.meter)) {
        if (!l.spent && canVerify?.(l.id) === true && (l.meter === undefined || l.meter.readFailed === true || l.meter.stale === true)) checking = true
        else off = true
      }
    }
    const unpause = want.reprobe === l.id && l.paused !== undefined
    if (!off && !checking && !unpause) return l
    return { ...l, ...off ? { on: false } : {}, ...checking ? { recheck: 'reading' as const } : {}, ...unpause ? { paused: undefined } : {} }
  })

export type Waiter = {
  want: Want; /** When this try asked, and when its step first did. */ since: number; asked: number; limit: Limits
  beforeRecovery?: number
  /** It waited for its key's rate limit rather than pay, and goes on waiting for a seat (choose.ts). */
  keyWait?: boolean
  wakeAt: number
  step?: Sess['step']
  resolve: (seat: Seat) => void; reject: (error: Error) => void; cleanup: () => void
}

export type LinesDeps = {
  onSettlement?(route: string, group: string, result: Result, warm: boolean, step?: object, sentWith?: UsageBinding): void
  store: EndpointStore
  registry: ChannelRegistry
  /** Update the host's binding snapshot before a different window's plan can wake waiters. */
  onExternalPlan?(endpoints: EndpointConfig[], namesOnly: boolean): void
  paymentCurrent?(endpointId: string, provider: string): boolean
  /** The line's send target for Flash 1214 or another model, or throws when it is not configured.
   * When `strict` is true (cross-account replay), also verify the host's live effective config fail-closed. */
  target(ep: EndpointConfig, model?: string, strict?: boolean): Target
  /** The saved model list, including retired models that cannot appear in the live picker. */
  configuredModels?(ep: EndpointConfig): readonly { id: string }[] | undefined
  check?(ep: EndpointConfig, signal: AbortSignal): Promise<LiveBinding>
  /** The account's provider, address and key as one text, to tell whether they are still the ones the user confirmed
   * (plan-consent.ts). Undefined while the key cannot be read, or when it is not a key of the plan. */
  keyStamp?(ep: EndpointConfig, checking?: boolean): Promise<string | undefined>
  /** Live check of the effective profile's credential validity and per-process reader identity. */
  credentialCheck?(ep: EndpointConfig): Promise<{ valid: boolean; account?: string; authorize?: SendAuthorization; stamp?: () => string } | undefined>
  /** Per-process reader identity lookup for a credential value resolved by the gateway. */
  identifyCredential?(value: string): string | undefined
  /** True when DSH already holds a reusable subscription account that only needs to be linked into Smart Flash. */
  hasLinkable?(workRoutes?: ReadonlySet<string>): boolean
  /** Optional list of other configured subscription model IDs so quota probing works for non-Flash-only accounts (P2-16). */
  models?(): readonly string[]
  contextWindow?(ep: EndpointConfig, model?: string): number | undefined
  /** The same number while only seats or the queue moved since it was read. For comparing accounts, never for a payment. */
  readonly lastWindow?: (ep: EndpointConfig, model?: string) => number | undefined
  supportsImage?(ep: EndpointConfig, model?: string): boolean
  /** Cancel background warming. Its normal settlement gives the seat back and wakes the queue. */
  yieldWarm?(): void
  /** Returns `sessionTag(id)` for every existing session known to DSH persistence + live memory,
   * or `undefined` when persistence cannot be read reliably (fail-closed to non-open / FIFO fallback). */
  liveSessionTags?(): ReadonlySet<string> | undefined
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
