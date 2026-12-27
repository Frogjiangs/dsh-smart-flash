import type { Session } from '@deepseek-ai/dsh-session'
import type { UpstreamPublicCode } from './failures.ts'
import type { LiveAccountMeter, LiveLease, LiveMeter, LivePick, LiveRoute, LiveView } from './contracts.ts'

export const SUBSCRIPTIONS_SERVICE = 'smartFlashSubscriptions'
export const SUBSCRIPTIONS_API_VERSION = 1
export const SUBSCRIPTIONS_UNAVAILABLE = 'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'

export interface ObserveDispatchOptions {
  /** 0.2.20: restrict this session (main and auxiliary) to subscription lines while observed (0.3.0: and everything
   * started under it; a `t3-` work session is subscription-only even with no observer, e.g. resumed after a restart). */
  readonly subscriptionOnly?: boolean
  /** 0.2.21: receive closed public failure code when a main logical call ends in error, or undefined when cleared. */
  readonly onFailure?: (code: UpstreamPublicCode | undefined) => void
}

export interface SmartFlashSubscriptions {
  /** Legacy view: `active` here is the last endpoint admitted by the router, not an in-flight flag. */
  view(sessionId: string): LiveView
  /** Change the preference for later acquisitions, without sending a request. */
  pick(sessionId: string, value: LivePick, by?: SubscriptionPicked['by']): void
  /** Owns the exact prepared or admitted physical subscription lease for this session right now (`purpose` checks the auxiliary lane only). */
  owns(provider: string, model: string, sessionId: string, purpose?: string): boolean
  /** 0.2.20: billing kind of the active lease matching `(provider, model, sessionId, purpose)`, if any. */
  leaseBilling?(provider: string, model: string, sessionId: string, purpose?: string): 'subscription' | 'payg' | 'unknown' | undefined
  /** 0.2.20: bind a work session to follow `parentSessionId`'s route pick unless the user explicitly changed it. */
  followPick?(sessionId: string, parentSessionId: string): void
  /** 0.2.20: monotonic revision bumped on pick / plan / provider changes so Bridge `lines` cache refreshes immediately. */
  linesVersion?(): number
  /** 0.2.21: coalesced notification when subscription usable slots increase, a line recovers, or a limit changes. */
  onLinesChanged?(receive: () => void): () => void
  /** 0.2.25: whether the DeepSeek official balance is switched on right now (0.2.25+ bridges; older ones read
   * `view().channels`). T3's own work never runs on it either way. */
  officialBalanceEnabled?(): boolean
  /** 0.6.13: ask fresh readings of the subscription meters now (the Bridge panel's refresh). Returns at once; the new
   * readings arrive through `onLinesChanged` / `project()`. */
  refresh?(): void
  /** Consumers of v1 check for both the version and the method on the current service. */
  readonly apiVersion?: typeof SUBSCRIPTIONS_API_VERSION
  project?(sessionId: string): SubscriptionProjection
  /** Emits only the route and endpoint of an admitted main request, never prompt content. */
  observeDispatch?(sessionId: string, receive: (route: LiveRoute, endpointId: string) => void, options?: ObserveDispatchOptions): () => void
  /** 0.2.18: the session's main wait whenever it starts, changes reason or ends (`undefined`). */
  observeWait?(sessionId: string, receive: (wait: SubscriptionWait | undefined) => void): () => void
}

/** Why the session's main request is queued: an enum, a route string name and times only (lines-state.ts LiveWait). */
export interface SubscriptionWait {
  readonly reason: 'capacity' | 'quota_check' | 'rate_limited' | 'quota_reset'
  /** Registered route string name, included only when one route alone accounts for the wait. */
  readonly route?: string
  readonly since: number
  /** The latest the router keeps it queued, when known. */
  readonly until?: number
}

/** Who changed the session's pick last (`t3` through the Bridge, `user` in a panel) and when. */
export interface SubscriptionPicked {
  readonly by?: 't3' | 'user'
  readonly at: number
}

/** 0.2.20: per-account remaining meter, concurrency and usability (same credential merged). */
export type SubscriptionAccount = LiveAccountMeter

export interface SubscriptionDispatch {
  readonly route: LiveRoute
  readonly endpointId: string
  readonly provider: string
  readonly model: string
  /** Time the final local header gate admitted the attempt, not upstream acknowledgment. */
  readonly admittedAt: number
}

export interface SubscriptionReceipt extends SubscriptionDispatch {
  readonly state: 'ok' | 'refused' | 'unknown' | 'cancelled'
  /** Host router counts, only when reported; input includes prompt cache tokens. */
  readonly input?: number
  readonly output?: number
}

export interface SubscriptionActivity {
  /** Present only between header admission and the router settling the exact lease. */
  readonly active?: SubscriptionDispatch
  /** Most recent admitted attempt, including one still active. */
  readonly lastDispatch?: SubscriptionDispatch
  /** Most recent settled admitted attempt. A pending or unsent lease is never a receipt. */
  readonly lastReceipt?: SubscriptionReceipt
  /** 0.2.21: closed public upstream failure code of the latest failed logical call (cleared on next admission/success). */
  readonly lastFailureCode?: UpstreamPublicCode
}

export interface SubscriptionProjection extends SubscriptionActivity {
  readonly pick: LivePick
  /** Cached readings only: a missing reading is omitted rather than reported as zero. */
  readonly meters: LiveView['meters']
  /** Requests carrying a host LLM `purpose` (e.g. titles) never displace the main request. */
  readonly auxiliary?: SubscriptionActivity
  /** 0.2.18, only while the main request waits for a lease. */
  readonly waiting?: SubscriptionWait
  /** 0.2.18, only once the pick was changed; the user's own is kept over a restart (0.4.36). */
  readonly picked?: SubscriptionPicked
  /** 0.2.19+: requests the enabled subscription lines admit at once right now, learned limits included. 0.6.13: the official
   * balance never counts, switched on or not: T3's work never pays (INV-04.3). */
  readonly lines?: number
  /** 0.2.21: enabled subscription route IDs (pay-as-you-go and unknown-billing excluded). */
  readonly subscriptionRoutes?: readonly LiveRoute[]
  /** 0.2.25: whether the DeepSeek official balance is switched on (quota 'deepseek', enabled, paidApproved). */
  readonly officialBalanceEnabled?: boolean
  /** 0.6.13: always false. The official balance may serve the owner's own chats, never T3's work (INV-04.3). */
  readonly officialBalanceServesT3?: boolean
  /** 0.2.20, per-account remaining meter & concurrency (same credential merged). */
  readonly accounts?: readonly SubscriptionAccount[]
}

type ReadReceipt = () => Readonly<LiveView['receipts'][number]>
type TrackedEntry = { readonly dispatch: SubscriptionDispatch; readonly receipt: ReadReceipt }
type Lane = { readonly pending: TrackedEntry[]; lastDispatch: SubscriptionDispatch; lastReceipt?: SubscriptionReceipt }
type Tracks = {
  conversation?: Lane
  auxiliary?: Lane
  conversationFailure?: UpstreamPublicCode
  auxiliaryFailure?: UpstreamPublicCode
}

function settled(dispatch: SubscriptionDispatch, row: ReturnType<ReadReceipt>): SubscriptionReceipt | undefined {
  const { state, input, output } = row
  if (state !== 'ok' && state !== 'refused' && state !== 'unknown' && state !== 'cancelled') return undefined
  return { ...dispatch, state, ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }) }
}

function sweep(lane: Lane, target?: ReadReceipt): void {
  let matched: TrackedEntry | undefined
  for (let i = 0; i < lane.pending.length; ) {
    const entry = lane.pending[i]!
    const row = entry.receipt()
    if (row.state === 'pending') {
      i++
      continue
    }
    lane.pending.splice(i, 1)
    if (target !== undefined && entry.receipt === target) {
      matched = entry
      continue
    }
    const rec = settled(entry.dispatch, row)
    if (rec !== undefined) lane.lastReceipt = rec
  }
  if (matched !== undefined) {
    const rec = settled(matched.dispatch, matched.receipt())
    if (rec !== undefined) lane.lastReceipt = rec
  }
}

function activity(lane: Lane | undefined, lastFailureCode?: UpstreamPublicCode): SubscriptionActivity {
  if (lane === undefined) {
    return lastFailureCode === undefined ? {} : { lastFailureCode }
  }
  sweep(lane)
  const active = lane.pending.at(-1)?.dispatch
  return {
    ...(active === undefined ? {} : { active: { ...active } }),
    lastDispatch: { ...lane.lastDispatch },
    ...(lane.lastReceipt === undefined ? {} : { lastReceipt: { ...lane.lastReceipt } }),
    ...(lastFailureCode === undefined ? {} : { lastFailureCode }),
  }
}

/** The view marks every old reading `stale`, for the panel to grey. The Bridge takes `stale` as "cannot serve", so it
 * hears it only when the reading failed: nobody at the panel for two minutes is not a line that stopped working. */
const told = ({ stale, ...m }: LiveMeter): LiveMeter => ({ ...m, ...stale && m.readFailed ? { stale } : {} })

/** Only this plugin generation's open host sessions have dispatch observations. */
export class SubscriptionDispatches {
  readonly #sessions = new WeakMap<Session, Tracks>()

  admitted(session: Session, lease: Pick<LiveLease, 'route' | 'endpointId' | 'provider' | 'model'> & { receipt: ReadReceipt }, purpose?: string): void {
    const tracks = this.#sessions.get(session) ?? {}
    const key = purpose === undefined ? 'conversation' : 'auxiliary'
    if (purpose === undefined) delete tracks.conversationFailure
    else delete tracks.auxiliaryFailure
    const { route, endpointId, provider, model, receipt } = lease
    const dispatch: SubscriptionDispatch = { route, endpointId, provider, model, admittedAt: Date.now() }
    let lane = tracks[key]
    if (lane === undefined) {
      lane = { pending: [], lastDispatch: dispatch }
      tracks[key] = lane
    } else {
      sweep(lane)
      lane.lastDispatch = dispatch
    }
    lane.pending.push({ dispatch, receipt })
    this.#sessions.set(session, tracks)
  }

  settle(session: Session | undefined, lease: { receipt: ReadReceipt }, purpose?: string): void {
    if (session === undefined) return
    const tracks = this.#sessions.get(session)
    const lane = tracks?.[purpose === undefined ? 'conversation' : 'auxiliary']
    if (lane !== undefined) sweep(lane, lease.receipt)
  }

  /** 0.2.21: record or clear the latest closed public failure code for `session`'s lane (never raw upstream text). */
  recordFailure(session: Session | undefined, code: UpstreamPublicCode | undefined, purpose?: string): void {
    if (session === undefined) return
    const tracks = this.#sessions.get(session) ?? (code === undefined ? undefined : {})
    if (tracks === undefined) return
    if (purpose === undefined) {
      if (code === undefined) delete tracks.conversationFailure
      else tracks.conversationFailure = code
    } else {
      if (code === undefined) delete tracks.auxiliaryFailure
      else tracks.auxiliaryFailure = code
    }
    this.#sessions.set(session, tracks)
  }

  project(session: Session | undefined, { pick, meters, picked, channels, accounts, capacity }:
    Pick<LiveView, 'pick' | 'meters' | 'picked' | 'channels' | 'accounts' | 'capacity'>, waiting?: SubscriptionWait, only?: ReadonlySet<string>): SubscriptionProjection {
    const tracks = session && this.#sessions.get(session)
    // Keep the actual official switch and in-flight counts visible even when work is restricted.
    const officialBalanceEnabled = channels?.some(c => c.enabled && c.quota === 'deepseek' && c.paidApproved === true)
    if (only) {
      channels = channels?.filter(c => c.billing === 'subscription' && only.has(c.id))
      accounts = accounts?.map(a => only.has(a.route) ? a : { ...a, usable: false, autoNext: undefined })
      meters = Object.fromEntries(Object.entries(meters).filter(([route]) => only.has(route)))
    }
    // INV-04.3: T3 never pays, so the Bridge's seats are subscription seats only, with the official balance on or not.
    const counted = (c: NonNullable<typeof channels>[number]) => c.enabled && c.billing === 'subscription'
    const pickIsActive = pick !== 'auto' && channels?.some(c => c.id === pick && c.enabled && c.billing === 'subscription') === true
    const rawLines = channels?.reduce((sum, c) => {
      if (!counted(c)) return sum
      if (pickIsActive && c.id !== pick) return sum
      return sum + (c.usable ?? c.limit)
    }, 0)
    // The owner's cap on all lines at once (limit-modes.json `totalLimit`) caps what the Bridge opens, too.
    const userCap = capacity?.userTotalLimit
    const lines = rawLines !== undefined && userCap !== undefined && userCap > 0 ? Math.min(rawLines, userCap) : rawLines
    const subscriptionRoutes = channels?.filter(c => c.billing === 'subscription' && c.enabled).map(c => c.id)
    return {
      pick, meters: Object.fromEntries(Object.entries(meters).map(([r, m]) => [r, m && told(m)])),
      ...activity(tracks?.conversation, tracks?.conversationFailure),
      ...(tracks?.auxiliary === undefined && tracks?.auxiliaryFailure === undefined
        ? {} : { auxiliary: activity(tracks.auxiliary, tracks.auxiliaryFailure) }),
      ...(waiting === undefined ? {} : { waiting: { ...waiting } }),
      ...(picked === undefined ? {} : { picked: { ...picked } }),
      ...(lines ? { lines } : {}),
      ...(subscriptionRoutes === undefined ? {} : { subscriptionRoutes }),
      ...(officialBalanceEnabled === undefined ? {} : { officialBalanceEnabled }),
      officialBalanceServesT3: false,
      ...(accounts === undefined ? {} : {
        accounts: accounts.map(a => ({
          ...a,
          ...(a.meter === undefined ? {} : {
            meter: { ...told(a.meter), ...(a.meter.windows ? { windows: a.meter.windows.map(w => ({ ...w })) } : {}) },
          }),
        })),
      }),
    }
  }
}
