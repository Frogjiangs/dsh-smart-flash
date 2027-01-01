/** What the parts of one installed adapter share: the calls that run, the sends on their way, the steps that broke off.
 * One object per install, handed over as an argument. Only the paid steps outlive it: they belong to the DSH process
 * (paid-steps.ts). */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmModelReasoningInfo, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { MessagesGateLike } from './account-line.ts'
import type { BillingKind, ChannelRegistry } from './channels.ts'
import type { LiveLease, LiveRoute, SendAuthorization } from './contracts.ts'
import type { NoteDifference } from './differences.ts'
import type { UpstreamPublicCode } from './failures.ts'
import type { LiveImageHooks } from './flash-model.ts'
import type { HostLocale } from './host-locale.ts'
import { paidSteps, type PaidSteps } from './paid-steps.ts'

export interface LiveAdapterHooks extends LiveImageHooks {
  /** The context size the logical model may declare right now; see {@link LiveFlashAdapter}. */
  readonly contextWindow?: (signal: AbortSignal | undefined, model: string) => Promise<number>
  /** The thinking levels the logical model may offer right now; see {@link commonEfforts}. */
  readonly reasoning?: (signal: AbortSignal | undefined, model: string) => Promise<LlmModelReasoningInfo | undefined>
  /** 0.2.21: notified with a closed public failure code when a logical call fails, or undefined when cleared/succeeded. Never carries raw upstream text.
   * `raw` is the failure's own code, for Host-side policy only (never forwarded). */
  readonly onFailure?: (sessionId: string, code: UpstreamPublicCode | undefined, purpose?: string, raw?: string) => void
  /** Override the default first-token watchdog (ms) for connected-but-silent streams. */
  readonly firstTokenTimeoutMs?: number
  /** Someone is at this session (the owner's own conversation): a dead network is reported within OFFLINE_MS. False for
   * T3's work, subagents and resumed goals, which keep waiting as unattended work does. Only an explicit `true` counts:
   * a host that does not say (no hook, as in 0.2.x and the Bridge's own fixture) keeps the plain first-token watchdog. */
  readonly watched?: (sessionId: string) => boolean
  /** The parent of a subagent whose history starts with a copy of that parent's turns; undefined for any other session. */
  readonly copiedFrom?: (sessionId: string) => string | undefined
  /** Override the default mid-stream stall watchdog (ms). */
  readonly streamStallTimeoutMs?: number
  /** Whether this line's own service answers now (one reading of its quota): silent while it answers is slow, not offline. */
  readonly reachable?: (endpointId: string) => Promise<boolean>
  readonly noteDifference?: NoteDifference
  /** The Messages-line send gate (account-line.ts). Absent: a Messages lease is never sent. */
  readonly messagesGate?: MessagesGateLike
  /** The steps sent to the official line (paid-steps.ts). Absent: this adapter keeps its own, which an unload forgets. */
  readonly paidSteps?: PaidSteps
  /** Active host UI locale (`zh | en`) used for adapter catalog metadata and user-facing stream failures. */
  readonly locale?: () => HostLocale
  readonly onRequestStart?: (sessionId: string, lease: LiveLease) => void
  readonly onRequestSuccess?: (info: {
    readonly sessionId: string; readonly endpointId: string; readonly route: LiveRoute; readonly provider: string
    readonly model: string; readonly baseURL: string; readonly billing: BillingKind; readonly messages: readonly RequestMessage[]
    readonly inputTokens: number; readonly system?: string; readonly temperature?: number; readonly request?: GenerateOptions
    /** The model the user picked, when it is not Flash 1214. */
    readonly logicalModel?: string
  }, lease: LiveLease) => void
}

/** One logical request's lifetime: its abort signal and live state. */
export class CallScope {
  private readonly controller = new AbortController()
  private readonly unlink: () => void
  closed = false

  constructor(outer: AbortSignal) {
    if (outer.aborted) { this.controller.abort(outer.reason); this.unlink = () => {} }
    else { const forward = (): void => this.controller.abort(outer.reason); outer.addEventListener('abort', forward, { once: true }); this.unlink = () => outer.removeEventListener('abort', forward) }
  }
  get signal(): AbortSignal { return this.controller.signal }
  close(reason: unknown): void {
    if (this.closed) return; this.closed = true; this.unlink()
    if (!this.controller.signal.aborted) this.controller.abort(reason)
  }
}

/** One physical attempt on one lease. */
export interface LiveAttempt {
  readonly lease: LiveLease; readonly sessionId: string
  /** 0.2.21 C7: true when this request carries a host `purpose` (title, summary, etc.); excluded from speed stats. */
  readonly auxiliary: boolean; readonly key: string; readonly scope: CallScope; readonly stop: AbortController; readonly signal: AbortSignal
  authorize?: SendAuthorization
  headerCalls: number; approved: boolean; sentAt?: number; firstTokenAt?: number; paidMarkAt?: number; readonly step: string
  requestMessages?: readonly RequestMessage[]; request?: GenerateOptions; readonly logicalModel?: string
  gate?: { readonly code: string; readonly message: string }; messages?: { prepares: number; ok: boolean }; settled: boolean
}

/** How a lease is billed. Free only when the registry says subscription and the lease does not say otherwise; either alone is not enough. */
export function billingOf(lease: LiveLease, registry: ChannelRegistry): BillingKind {
  const channel = registry.get(lease.route)
  return channel?.billing === 'subscription' && (lease.billing ?? 'subscription') === 'subscription'
    ? 'subscription' : lease.billing === 'subscription' ? 'unknown' : lease.billing ?? channel?.billing ?? 'unknown'
}

/** Bounded in-memory intent to retry cancelling an uncharged paid step after SQLITE_BUSY. Never persisted. */
export interface PendingCancel {
  readonly sessionId: string
  readonly step: string
  readonly expectedAt?: number
  readonly expiresAt: number
}

/** See the file header. */
export interface Live {
  /** Unloaded: nothing starts and nothing is handed on from here. */
  disposed: boolean
  /** When some line last answered anything (a chunk, or a status): the network is up since then. */
  heardAt: number
  readonly ctx: Context
  readonly registry: ChannelRegistry
  readonly hooks: LiveAdapterHooks | undefined
  /** Inner requests this adapter minted, bound to their attempt. */
  readonly tickets: WeakMap<GenerateOptions, LiveAttempt>
  /** The attempt whose physical send is running in the current async context. */
  readonly context: AsyncLocalStorage<LiveAttempt | undefined>
  readonly scopes: Set<CallScope>
  readonly attempts: Set<LiveAttempt>
  /** The official (paid) line: a step is sent there at most once. */
  readonly isPaid: (lease: LiveLease) => boolean
  /** Every step sent to the official (paid) line: such a step is never sent there again (paid-steps.ts). */
  readonly ledger: PaidSteps
  /** The step whose stream broke, for the host's replay of it. A new message has a different key.
   * `officialApproved` carries a send gate approval across breaks of this step for the charge warning. */
  readonly brokenSteps: Map<string, { key: string; count: number; endpointId: string; route: LiveRoute; officialApproved: boolean }>
  /** Bounded (<= 64, TTL 30s) in-memory cancellations waiting for a busy SQLite payment lock to clear. */
  readonly pendingCancels: Map<string, PendingCancel>
}

export function createLive(ctx: Context, registry: ChannelRegistry, hooks: LiveAdapterHooks | undefined): Live {
  return {
    disposed: false, heardAt: 0, ctx, registry, hooks,
    tickets: new WeakMap(), context: new AsyncLocalStorage(), scopes: new Set(), attempts: new Set(),
    isPaid: lease => billingOf(lease, registry) !== 'subscription',
    ledger: hooks?.paidSteps ?? paidSteps(), brokenSteps: new Map(), pendingCancels: new Map(),
  }
}

/** Install after configuredSettings (which invalidates the shared profile snapshot first). */
export function bindDshLifecycle(ctx: Context, { end, hp, lines, sessionWarmer }: {
  end: AbortController
  hp: { invalidateDiscovery(): void }
  lines: { accountsChanged(): void; invalidateProviders(): void }
  sessionWarmer: { accountsChanged(): void; dispose(): void }
}): void {
  // Cordis 4.2 only has the normal effect disposers. 4.3 signals shutdown before those run.
  const signal = (ctx.fiber as { signal?: AbortSignal } | undefined)?.signal
  const stop = () => {
    end.abort(signal?.reason)
    sessionWarmer.dispose()
  }
  if (signal?.aborted) { stop(); return }
  signal?.addEventListener('abort', stop, { once: true, signal: end.signal })
  ctx.on('loader/volatile-update' as never, (() => {
    if (end.signal.aborted) return
    hp.invalidateDiscovery()
    lines.accountsChanged()
    sessionWarmer.accountsChanged()
    lines.invalidateProviders()
  }) as never, { global: true })
}
