import type { SlotView } from './harness-port.js'
export type { SlotView } from './harness-port.js'
import type { PoolLockResult } from './pool-lock.js'

export type Account = Readonly<{
  cap: number
  cooldownUntil: number
  quotaRev: number
  sampledAt?: number
  endpointId?: string | null
  windowsJson?: string | null
}>

export type AccountQuota = Readonly<{
  cap: number
  cooldownUntil?: number
  sampledAt?: number
  endpointId?: string | null
  windowsJson?: string | null
} & ({ quotaRevision: number } | { quotaRev: number })>

export type AccountSnapshot = Required<Account> & Readonly<{ accountId: string, updatedAt: number }>

/** Endpoints group accounts by endpointId. A null cap removes its restriction. */
export type PoolLimits = Readonly<{
  globalCap?: number | null
  endpointCaps?: Readonly<Record<string, number | null>>
}>

export type PoolOptions = PoolLimits & Readonly<{ busyTimeoutMs?: number, shutdownBudgetMs?: number }>

export type LeaseRequest = Readonly<{
  attemptId: string
  scope: string
  requestId: string
  attemptNo: number
  accountId: string
  host: string
  deadline: number
}>

export type LeaseState = 'held' | 'armed' | 'active' | 'uncertain' | 'finished'

export type Lease = LeaseRequest & Readonly<{
  leaseId: string
  epoch: number
  state: LeaseState
  heartbeatAt: number
  createdAt: number
}>

export type Acquisition =
  | { ok: true, lease: Lease }
  | { ok: false, reason: 'FULL' | 'COOLDOWN' | 'UNKNOWN_ACCOUNT', used: number, cap: number }

export type FinishResult = { ok: true } | { ok: false, reason: 'STALE_EPOCH' | 'ALREADY_FINISHED' }
export type Transition = FinishResult | { ok: false, reason: 'INVALID_STATE' | 'EXPIRED' }
export type ArmResult = Transition | { ok: false, reason: 'ALREADY_PAID' } | { ok: false, code: 'QUOTA_DEGRADED' }

export type PaidStep = Readonly<{ ownerScope: string, sessionId: string, stepKey: string, markId?: string }>
export type ReplayedStep = Omit<PaidStep, 'markId'> & Readonly<{ markId?: string | null }>
export type Mark = Readonly<{ markId: string | null, state: 'paid' | 'notTaken', updatedAt: number }>
export type Owner = Readonly<{ epoch: number, revision: number, uncertainCount: number }>
export type OwnerLocked = Extract<PoolLockResult, { ok: false }>

export type Usage = Readonly<{
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  costUnits?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}>
export type UsageTotals = Readonly<{
  count: number, input: number, output: number, cacheRead: number, cacheWrite: number, costUnits: number
}>
export type ModelCooldown = Readonly<{
  stamp: string
  model: string
  until: number
  at?: number
  guess?: boolean
}>
export type Settlement = Readonly<{
  outcome?: string
  usage?: Usage
  cap?: number
  cooldownUntil?: number
  quotaRevision?: number
  quotaRev?: number
  sampledAt?: number
  windowsJson?: string | null
  modelCooldown?: ModelCooldown
}>

export declare function openPoolStore(path: string, options?: PoolOptions): PoolStore

/** All timestamps and durations are milliseconds. File owners hold the exclusive lock until close. */
export declare class PoolStore {
  constructor(path: string, options?: PoolOptions)
  readonly busyTimeoutMs: number
  readonly isClosed: boolean
  beginShutdown(): void
  close(): void
  /** Supply one synchronous store operation. The absolute retry deadline is capped by the shutdown budget. */
  retryOnBusy<T>(action: () => T, options?: { deadlineMs?: number, delayMs?: number }): Promise<T>
  /** Pass live records from paid-steps.jsonl. Check for OWNER_LOCKED before serving. */
  readonly startedByOlder: boolean
  bootOwner(now: number, outstandingSteps?: Iterable<ReplayedStep>, options?: { force?: boolean }): Owner | OwnerLocked
  setPoolLimits(limits: PoolLimits, now: number): boolean
  /** A conflicting or older (quotaRevision, sampledAt) pair returns false without mutating the account. */
  upsertAccount(accountId: string, account: AccountQuota, now: number): boolean
  upsertAccountQuota(accountId: string, account: AccountQuota, now: number): boolean
  getAccount(accountId: string): AccountSnapshot | undefined
  accountIds(): string[]
  /** Retries of finished attempts require a new attempt number and ID. */
  acquireLease(request: LeaseRequest, now: number): Acquisition
  /** Sync the JSONL add with markId = leaseId before requesting the permit. */
  armLease(leaseId: string, epoch: number, now: number, paidStep?: PaidStep,
    options?: { expectedQuotaRev?: number }): ArmResult
  activateLease(leaseId: string, epoch: number, now: number): Transition
  /** A fresh heartbeat may extend a live lease, never shorten or revive it. */
  heartbeatLease(leaseId: string, epoch: number, now: number, deadline?: number): Transition
  /** Also reclaims expired holds. Returns the number newly moved to uncertain. */
  sweepHeartbeats(now: number, staleMs: number): number
  /** The terminal transition, known usage and quota changes share one transaction.
   * `reconcile` also settles this epoch's own uncertain lease. Pass it only after stopping the upstream request. */
  finishLease(leaseId: string, epoch: number, now: number, receipt?: Settlement, options?: { reconcile?: boolean }): FinishResult
  finishLease(receipt: Settlement & { leaseId: string, epoch: number, now?: number }): FinishResult
  getUsageTotals(accountId?: string): UsageTotals
  /** Call only after confirming upstream termination. */
  reconcileUncertain(leaseId: string, now: number): boolean
  /** For hosts with bounded request lifetimes only. Retires expired prior-epoch holds and returns the next deadline or Infinity. */
  expireUncertain(host: string, now: number): number
  /** Forgets requests that finished over a week ago, a few per call so that nothing has to wait. Returns how many. */
  pruneFinished(now: number, limit?: number): number
  /** Local owner projection. Filter host data before sharing across scopes. */
  snapshotSlots(now: number): SlotView
  getSnapshot(now?: number): SlotView
  /** Omitted IDs are generated and can be read with getPaidStep. */
  markStepPaid(owner: string, session: string, key: string, now: number, markId?: string): boolean
  getPaidStep(owner: string, session: string, key: string): Mark | undefined
  hasPaidStep(owner: string, session: string, key: string): boolean
  /** The confirmed notTaken receipt must name the current attempt. */
  unmarkPaidStep(owner: string, session: string, key: string, markId: string, now?: number): boolean
  revokePaidStepNotTaken(owner: string, session: string, key: string, markId: string, now?: number): boolean
  /** Only for manually verified legacy or ambiguous marks without an ID. */
  reconcilePaidStep(owner: string, session: string, key: string, now: number): boolean
}

export { openPoolStore as createPoolStore }
