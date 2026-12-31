import type {TokenUsage} from '@deepseek-ai/dsh-llm'
import type {EndpointPlan,EndpointRoute,EndpointStatus,LimitMode,LimitSource} from '../src/endpoints.ts'
import type {PlanChange} from './plan-change.ts'
import type {LiveGroupSpeed,LiveGroupCache,LiveSavings} from './metrics-contract.ts'
export type {LiveGroupSpeed,LiveGroupCache,LiveSavings,SavingsRow,UsageAccount,UsageCount,ToolUsage} from './metrics-contract.ts'
export type {LimitMode,LimitSource} from '../src/endpoints.ts'
import type {BillingKind,DiscoveredChannel,QuotaKind} from './channels.ts'
export type {BillingKind,DiscoveredChannel,QuotaKind} from './channels.ts'
/** Extensible live channel id (e.g. 'go', 'ollama', 'qwen-token-plan', 'deepseek-api'); never 'auto' or 'official'. */
export type LiveRoute=string
export type LivePick='auto'|LiveRoute
export type LiveMeter={
  eligible:boolean;reason?:string;checkedAt:number
  /** The latest quota read failed (timeout, network, HTTP 401/5xx, ...): this reading does not show the quota ran out. */
  readFailed?:boolean
  /** The numbers are old: the last read failed, or it was a while ago, or a window has reset since. */
  stale?:boolean;lastAttemptAt?:number
  /** True when the channel has no quota API: availability is judged from real upstream responses. */
  quotaUnknown?:boolean
  /** Account-type check only. Never a subscription-only spending proof. */
  prepaid?:true
  /** The provider refused plan billing without establishing that the allowance ran out. Display only. */
  billingUnverified?:true
  /** Omit resetsAt when the provider gives no reset time for the window. */
  windows?:{key:string;percent:number;resetsAt?:string;status:string;unit?:string;durationMs?:number;used?:number;limit?:number;remaining?:number}[]
  proof?:{state:'active';spendPolicy:'subscription-only';validUntil:number}
  includedUsd?:number;allowanceUsd?:number
  /** 0.6.7: when a balance with no windows starts again (Ollama's `included.period.until`, ISO, UTC). Shown and used to
   * share the month between accounts; it never delays reading the balance again. Also in the Bridge's meters. */
  resetsAt?:string
  /** DeepSeek official balance from `GET /user/balance`, omitted whenever unavailable. */
  balanceCny?:number;balanceUsd?:number
  /** 0.2.27: the account's own monthly reset day (1–31), when the user set one. */
  monthlyResetDay?:number
}
export type LiveBinding=LiveMeter&{route:LiveRoute;provider:string;model:string;baseURL:string;account:string;transientError?:boolean}
const refusalReasons = ['auth', 'billing', 'permission', 'region', 'rate', 'quota', 'connect', 'upstream', 'model', 'request'] as const
export type LiveRefusalReason = typeof refusalReasons[number]
export function isLiveRefusalReason(value: unknown): value is LiveRefusalReason {
  return typeof value === 'string' && refusalReasons.some(reason => reason === value)
}
/** Why a main subscription request took its line. Decided on what the router knew when it chose, shown once the request
 * is admitted, never revised by what happens later. An account is a DSH provider reference. */
export type LiveRouteReason=
  /** Automatic choice without a known account: nothing a subscription answered is left in the conversation's history. */
  |'first'
  /** 「自动」 stayed on the account that last answered this session, also after a restart. */
  |'retained'
  /** A line picked for this session (by the user or T3, see `picked`; a child follows its parent's) is in force. */
  |'manual'
  /** After a compaction the accounts were compared again, and this request really moved to another one. */
  |'checkpoint'
  /** The session's account was healthy but had no seat for the whole wait: a free subscription took over. */
  |'wait-expired'
  /** A new message, and the session's account clearly slower than a free one with allowance to spare: it moved there. */
  |'quicker'
  /** The session's account is in a 2× peak window; a 1× subscription took over. */
  |'peak'
  /** The previous send of this same step failed on another account. */
  |'retry'
  |'context' // Left a short window for a subscription with room for this reply.
  |'unavailable'
/** Observed real-request timing metrics passed from the adapter on completion (numbers only, never content). */
export type LiveRequestMetrics={ttftMs?:number;genMs?:number;totalMs?:number;outputTokens?:number;stripped?:number}
export type SendAuthorization=(headers:Headers,lease:LiveLease)=>boolean
export type LiveLease={
  endpointId:string;provider:string;model:string;route:LiveRoute;baseURL:string;replayEpoch?:string
  /** 当前持有的席位能否回放另一个仍在使用的账号的同模型历史；`canReplaySame` 为同账号轮换核验。 */
  canReplayFrom?:(origin:Pick<LiveLease,'endpointId'|'provider'|'model'|'route'|'replayEpoch'>)=>boolean
  canReplaySame?:(origin:Pick<LiveLease,'endpointId'|'provider'|'model'|'route'|'replayEpoch'>)=>boolean
  /** The most this model may be asked to write, for any other than Flash 1214. */
  maxTokens?:number
  /** Billing kind of the leased channel; adapter refuses payg/unknown unless `paidApproved === true`. */
  billing?:BillingKind;paidApproved?:boolean
  titleSignal?:AbortSignal
  finish:(result:{
    state:'ok'|'refused'|'unknown'|'cancelled'|'unsent';usage?:TokenUsage;retryMs?:number;reason?:LiveRefusalReason
    metrics?:LiveRequestMetrics
    /** The refusal is about the model that was asked. The account may still serve others. */
    ofModel?:true
    /** Only an explicit overflow can influence a later message. */
    contextOverflow?:true
    /** The provider ended a successful stream at its token limit. */
    outputLimited?:true
    /** The connected tool that asked, or '' if its token is gone. Absent: DSH itself. */
    client?:string
  })=>void
  verifyPlanKey?:(bind:(check:SendAuthorization)=>void)=>Promise<boolean>
  admit:()=>boolean
  /** A per-call identity shared by retries, only for counting steps recovered on another account. */
  bindStep?:(step:object)=>void
  /** Mark this attempt only when handover ends after a different provider rejected this same call. */
  noteEarlierRejection?:()=>void
  /** Shows, on this request's row of the panel, how thinking was set for it; `level`: the one it is sent with, if any. */
  effort?:(note:string,level?:string)=>void
  /** The send is still flowing (called per chunk): a seat that keeps moving is never taken back by the router's backstop. */
  alive?:()=>void
  /** How many fresh chances lines have been given so far (line-health.ts lift). Asked right after a refusal, it dates it. */
  lifts?:()=>number
}
/** Local, display-only queue details: facts, never a sentence. No server error or authorization token crosses here. */
export type LiveWaitDetail={
  readonly position?:number;readonly ahead?:number
  /** Wait for this account before considering other subscriptions. */
  readonly waitsFor?:{readonly endpointId:string;readonly until:number}
  /** The only free subscription seat is left for the user's own conversations. */
  readonly reserved?:true
  /** When the official balance may take this wait: `0` means eligible now, otherwise after the next routing check. */
  readonly paysFrom?:number
  readonly keyWait?:true // A shared subscription gets its chance before paid fallback.
  /** This step went to the official balance once and may have cost money: it never goes there again. */
  readonly paidOnce?:true
  /** The local journal could not confirm the step. No official payment can be attempted. */
  readonly paymentRecordUnavailable?:true
  readonly paymentRecordBusy?:true
  /** Local display only. A previous hold or an unresolved billing question does not prove exhaustion. */
  readonly quotaHolds?:{readonly billing:boolean;readonly unread:boolean;readonly exhausted:boolean}
}
/** Optional per-request routing/failover hints passed to `LiveRouting.acquire`. */
export type LiveAcquireHandover={
  /** The subscription that wrote the newest answer among the messages this request sends: the conversation's account when
   * this run knows none (DSH restarted, the plugin was updated, the session was closed and opened again). */
  readonly answered?:Readonly<Pick<LiveLease,'endpointId'|'provider'|'model'>>
  /** Another model than Flash 1214, by its name in our menu. Never the official balance. */
  readonly model?:string
  /** Lines that do not take this request; a route name stands for its whole provider. */
  readonly excludeEndpoints?:readonly string[]
  /** A rejected subscription follows its provider on this route, even if the user rebinds the row mid-step.
   * Keep excludeEndpoints for routers without binding support and for all non-subscription failures.
   * `lifts`: at the refusal. It stands until its line gets a fresh chance after that. */
  readonly refusedSubscriptions?:readonly Readonly<Pick<LiveLease,'endpointId'|'route'|'provider'>&{lifts?:number}>[]
  readonly avoidRoutes?:readonly LiveRoute[]
  readonly subscriptionOnly?:boolean
  readonly allowOfficialFallback?:boolean
  /** …because this step already went to the official balance once: the wait says so. */
  readonly paidOnce?:boolean
  readonly paymentRecordUnavailable?:boolean
  readonly paymentRecordBusy?:boolean
  readonly minContextTokens?:number;readonly roomyContext?:{readonly text:number;readonly pictures:number}
  /** Estimated input tokens (without reserved output) used for 150k cache preservation & 8k hot-aux affinity. */
  readonly estimatedInputTokens?:number
  /** In memory only. A new message and the host's redo after compaction must be distinguishable. */
  readonly stepKey?:string
  /** Prior subscriptions in this step that timed out silently before a later refusal (P2-24). */
  readonly timedOutOthers?:readonly string[]
  /** The request carries images: only endpoints whose upstream model declares image input may take it. */
  readonly requireImage?:boolean
  /** The round was started by DSH itself (a goal round, a resumed session, a schedule): nobody is watching. */
  readonly unattended?:boolean
  /** Lines that just failed this step: used only when nothing else is free (`avoidRoutes`: their whole provider). */
  readonly avoidEndpoints?:readonly string[]
  /** Lines that failed this step more than once: it leaves them all alone until then (epoch ms). */
  readonly rest?:{readonly endpoints:ReadonlySet<string>;readonly until:number}
  /** The step's deadline (epoch ms): every try of one step waits in the queue until then at most. */
  readonly until?:number
  /** Never wait for a line out of quota (the redo of a step the official line broke off): a short rest is waited for,
   * a quota reset is not, so the step ends at once and the user decides whether to pay again. */
  readonly noQuotaWait?:boolean
}
/** `purpose` is the logical request's host `GenerateOptions.purpose`, passed only when set (auxiliary calls such as titles). */
export type LiveRouting={
  acquire(sessionId:string,signal:AbortSignal,requiredProvider?:string,purpose?:string,options?:LiveAcquireHandover):Promise<LiveLease>
}
export type LiveCapacityHint={
  totalEffectiveLimit:number;totalInFlight:number;totalLimit:number
  /** Present while an edit or removal outlives a request. Without a group it is only finishing. */
  inProgress?:readonly {route:LiveRoute;group?:string;count:number}[]
  /** Sum of effective account caps with at least one healthy, usable key, before the user's total cap. */
  totalUsableLimit?:number
  /** The user's total cap has been reached. */
  atTotalCap?:boolean
  /** Main requests queued while the user's total cap is binding. */
  queuedByTotalCap?:number
  /** 0.2.26 limit-modes.json `totalLimit`: the user's cap on all lines at once (any positive number), when set. */
  userTotalLimit?:number
}
/** Verification status, separate from legacy dispatch availability. */
export type EndpointCheckState='ok'|'off'|'check'|'checking'|'fail'|'expired'|'cooldown'
export type LiveStatusKind='ok'|'running'|'full'|'rate'|'fault'|'quota'|'floor'|'key'|'signin'|'permission'|'model'|'balance'|'gone'
  |'unread'|'stale'|'unset'|'login'|'off'|'absent'
/** How one key, one account or one line is now. The service judges it once (panel-view.ts statusOf); the panel only looks up
 * its word and colour (client-health.ts) and draws no label for a kind it does not know. */
export type LiveStatus={
  kind:LiveStatusKind
  /** A quota read alone does not confirm that chat access has recovered. */
  chatDenied?:true
  /** A configured subscription whose provider no longer matches this plan. */
  bindingMismatch?:true
  addressIssue?:import('./address-issues.ts').AddressIssue
  windowTooSmall?:true
  /** Saved plan with no way to establish subscription-only billing. */
  unsupportedPlan?:true
  /** When it comes back (epoch ms). A used-up quota has it only when somebody said so; past: that reset came, and a
   * newer reading still says used up. */
  until?:number
  /** A used-up quota without `until`: the monthly reset day the user filled in (1–31). */
  day?:number
  /** Who set `until` for a rate limit: the provider's own wait, or ours because it named none. */
  source?:'provider'|'router'
  /** `reading`: never read yet (`stale`); `rereading`: stale/unread endpoint with a fresh read in flight. */
  reading?:true;rereading?:true
  /** For `off`: switched on, and not used until the user confirms that its plan bills nothing extra. */
  confirm?:true
  /** For `quota` and `floor`: stopped over the plan or its billing, no quota ran out. It does not come back by itself. */
  billing?:true
  /** A saved hold or an expired quota window needs a new reading before remaining usage can be shown. */
  usagePending?:true
  /** For `unset`: the paid route has no usable approval for its funding source. */
  paymentSourceUnavailable?:true
  /** For `model`: the plan has no Flash 1214, one of its own models has to be picked by hand. The step that is left. */
  manual?:'add'|'tick'|'choose'
}
export type LiveEndpointStatus=EndpointStatus&{
  status?:LiveStatus
  checkState?:EndpointCheckState;reason?:string
  limitSource?:LimitSource
}
export type LiveGroupStatus={
  id:string;route:EndpointRoute;label:string;limit:number;limitSource:LimitSource;limitMode:LimitMode
  inFlight:number;retryAtMs?:number;speed?:LiveGroupSpeed;monthlyResetDay?:number
  cache?:LiveGroupCache
  /** Account groups pointing at one DSH reference share a live limit. */
  capacityGroup?:string;capacityLimit?:number;capacityBusy?:number
}
/** Public summary of one active or registered channel (never credentials or URLs). */
export type LiveChannelInfo={
  id:LiveRoute
  name:string
  shortName:string
  billing:BillingKind
  quota:QuotaKind
  /** Price reference for a custom route. Empty when the address is not in the catalog. */
  guideId?:string
  overageWarning?:DiscoveredChannel['overageWarning']
  /** This plan can also bill. `confirmed`: the endpoints the user said it does not do that for; the others are not used. */
  overageConsent?:{kind:'minimax-credit-pack'|'tencent-personal-plan'|'bailian-personal-plan'|'qianfan-personal-plan'|'zenmux-extra-usage'|'stepfun-global-unmetered';confirmed:readonly string[];pending?:readonly string[]}
  enrollment?:DiscoveredChannel['enrollment']
  /** Only during peak hours for this model. End is exclusive, in epoch milliseconds. */
  peakMultiplier?:number
  peakEndsAt?:number
  enabled:boolean
  paidApproved?:boolean
  /** Current concurrency limit in use for this route (N12 interface). */
  limit:number
  /** Requests its usable lines admit at once now (paused or failing lines count 0); feeds the Bridge `lines`. */
  usable?:number
  /** Provenance of `limit` (N12 interface). */
  limitSource:LimitSource
  defaultProvider?:string
}
export type LiveIdleReason='quota'|'rate'|'fault'|'peak-2x'|'slow'|'weight-0'|'order'|'sticky'|'reserved'
/** 0.2.20: per-account (quota group, same credential merged) remaining meter, concurrency cap and usability.
 * Never carries an account hash, provider/key reference, or baseURL. Read-only Bridge peers receive
 * anonymized ordinals (`account-1`, `account-2`, …) in place of `group` and omit `label`. */
export type LiveAccountMeter={
  route:LiveRoute
  group:string
  label:string
  endpointIds?:readonly string[]
  meter?:LiveMeter
  /** The key nearest to taking work speaks for the account. */
  status?:LiveStatus
  limit:number
  limitSource:LimitSource
  inFlight:number
  usable:boolean
  idleReason?:LiveIdleReason
  /** True only on the one account `pick: 'auto'` would dispatch the next main request to. */
  autoNext?:true
  monthlyResetDay?:number
}
export type ShareMode='balance'|'ratio'|'order'
/** Scope of a panel edit. An array names only the sliders the owner actually moved. */
export type ShareEdit={revision:number;field:'mode'|'order'|string[]}
export interface LiveSharePolicy{
  mode:ShareMode
  /** Per-account slider weight (0..100, step 10; omitted means default 50). Keyed by account group id. */
  weights:Record<string,number>
  /** Account group ids in preferred order (for 'order' mode). */
  order:string[]
  /** Admitted main steps per account since weights were last changed (for 'ratio' mode). */
  counts?:Record<string,number>
  /** Epoch ms when step counts were last reset. */
  countsSince?:number
}
/** Pure preview of which account the next new auto conversation will use and why. */
export interface LiveAutoNext{
  route:LiveRoute
  group:string
  label:string
  reason:string
}
export type DifferenceKind='unknown_error'|'schema_changed'|'host_api_changed'
export type DifferenceItem={
  fingerprint:string;kind:DifferenceKind;line:string;expected:string;observed:string;count:number
  firstSeenAt:string;lastSeenAt:string;pluginVersion:string;dshVersion:string;status:'unread'|'seen'
}
export type LiveKeepAwakeState='idle'|'active'|'battery'|'failed'|'unsupported'
export type LiveKeepAwake={
  /** User toggle: keep the PC from idle-sleeping while Smart Flash is busy (default true). */
  enabled:boolean
  /** Current runtime state; never carries OS paths or error strings. */
  state:LiveKeepAwakeState
}
/** Why a due keep-warm was not sent (or was dropped): `line` not idle (paused, cooling, failing or an old reading),
 * `room` no slot left over after it, `queue` a request waits, `quota` near the edge, `session` it runs something,
 * `yield` stopped for a real request, `failed`, `expired` (the cache was already gone), `idle` (no turn for the idle
 * limit). */
export type KeepWarmSkip='line'|'room'|'queue'|'quota'|'session'|'yield'|'failed'|'expired'|'idle'
/** Cache warming since DSH started. Only aggregate counts and times leave the host. */
export type LiveKeepWarm={
  on:boolean
  /** Stop took effect, but the preference has not been saved yet. */
  offUnsaved?:string
  /** Some line's cache lifetime is measured; until then nothing is ever sent. */
  measured:boolean
  /** Sessions kept warm now, including those in connected tools. */
  sessions:number;maxSessions:number;minContextTokens:number;maxIdleMs:number
  warms:number;lastWarmAt?:number
  /** Successful warms with reported usage. A host can omit the cache field for a miss. */
  usage?:{samples:number;cacheSamples:number;input:number;cacheRead:number;output:number}
  /** Share (0..1) of the last warm's prompt the line read from its cache, when it said. */
  lastHit?:number
  skipped?:Partial<Record<KeepWarmSkip,number>>
  /** The viewed session is kept warm now. */
  here?:true
  /** How much of "sessions" and "warms" belongs to chats in connected tools. */
  tools?:{sessions:number;warms:number}
}
/** The owner's cap on the context window declared to DSH: an earlier auto-compaction re-reads less on a cache miss. */
export type CompactionPreset='balanced'|'full'|'compact'
export const COMPACTION_PRESETS:readonly CompactionPreset[]=Object.freeze(['balanced','full','compact'])
export const DEFAULT_COMPACTION_PRESET:CompactionPreset='full'
/** Upper bound on the declared window per preset; `undefined` declares the smallest line window in use as it is. */
export const COMPACTION_PRESET_CAPS:Readonly<Record<CompactionPreset,number|undefined>>=Object.freeze({
  balanced:512_000,
  full:undefined,
  compact:256_000,
})
export function isCompactionPreset(value:unknown):value is CompactionPreset {
  return value==='balanced'||value==='full'||value==='compact'
}
export type LiveCompaction={
  /** The preset in force (compaction-preset.json, machine-wide). */
  preset:CompactionPreset
  /** The context window declared to DSH now (at least 128k, at most lineWindow). */
  declaredWindow:number
  /** The smallest real window among the lines in use of 128k or more (128k while none can be read). */
  lineWindow:number
  /** Where the running DSH starts compacting; DSH 0.4 `summaryTokens` caps what one summary holds before dropping old messages. */
  triggerTokens:number;summaryTokens?:number
}
/** User messages dropped by DSH 0.4 compaction without a summary (`next`: upcoming, `gone`: already dropped). `pays`: turn the official balance off before following the advice. */
export type LiveLeftOut={readonly when:'next'|'gone';readonly messages:number;readonly chars:number;readonly small?:readonly string[];readonly preset?:true;readonly pays?:true}
/** Open subagents/T3 work following this conversation's pick; never ids/names. `accounts` groups active or next-returning work. */
export type LiveFollowers={readonly total:number;readonly waiting:number;readonly sending:number
  readonly accounts?:readonly {readonly group:string;readonly count:number}[]}
/** A model these accounts have in DSH or can be given there. `on`: listed in the model menu, and then written into each of them;
 * `groups`: the account groups that have it or can. */
export type LiveModelRow={id:string;name:string;on:boolean;groups:string[]}
export type ModelChoice={provider:string;model:string;reasoningEffort?:string}
/** What new chats start with once this plugin is off: the default stays, the one from before returns, or the user picks.
 * `paid`: there is one from before, but it may charge, so it is not put back by itself. */
export type WhenOff={kind:'keep'|'back'|'paid'|'ask';model?:ModelChoice}
export type EditRow={route:EndpointPlan['endpoints'][number]['route'];group:string;ref:string;epoch:number;on:boolean;paid:boolean}
export type LiveView={
  /** Monotonic within this running service, independent of endpointPlan.revision. */
  revision?:number
  /** Per-account switch generations for the panel. Never contains a credential or consent stamp. */
  editEpochs?:Readonly<Record<string,number>>
  /** Generation created by this precise addProvider call, captured before any asynchronous view refresh. */
  linkedAccount?:{id:string;generation:number}
  /** Only a successful edit of the account the user saw may advance a queued click. */
  editApplied?:{before:string;after:string;revision?:number;rows?:Readonly<Record<string,readonly [EditRow|null,EditRow|null]>>}
  capacity:LiveCapacityHint
  endpointPlan:EndpointPlan;endpoints:LiveEndpointStatus[];groups:LiveGroupStatus[];pick:LivePick;active?:string
  /** A subscription lost compatibility on upgrade. Auto cannot substitute an official balance charge. */
  manualPaymentFor?:LiveRoute
  manualPaymentIssue?:import('./address-issues.ts').AddressIssue
  /** This conversation permits a paid fallback even if the current preview points to a subscription. */
  autoMayBill?:true
  /** This conversation's model when it is not Flash 1214: every status here is about it. */
  model?:{id:string;name:string}
  /** What the model menu can offer besides Flash 1214. */
  models?:LiveModelRow[]
  /** An eligible subscription this conversation will prefer. This does not hold a seat. */
  preferredEndpoint?:string;earlierSubscription?:true;pickedEndpoint?:string
  /** Whom a new pick here moves besides this conversation. Absent without any. */
  followers?:LiveFollowers
  meters:Partial<Record<LiveRoute,LiveMeter>>
  /** Each whole line; its account nearest to taking work speaks for it. */
  routeStatus:Partial<Record<LiveRoute,LiveStatus>>
  /** `input` counts every prompt token (cache reads and writes included); `cacheRead` is the part served from the cache. */
  receipts:{
    route:LiveRoute;endpointId:string;label:string;provider:string;state:string;at:number
    input?:number;output?:number;cacheRead?:number;cacheWrite?:number;auxiliary?:boolean;effort?:string
    /** In-memory receipt only. Keep the original reservation timestamp and the actual send interval separate. */
    model?:string;sentAt?:number;endedAt?:number;usageUncertain?:true
    /** Exact ID confirmed by the installed provider catalog when this request was sent. */
    builtinModel?:true
    /** Original guide and account at send time. A verified later rename never overwrites label. */
    guideId?:string;defaultAccount?:true;currentLabel?:string;endpointRemoved?:true
    /** True records a changed binding. False confirms the displayed meter belongs to the same Ollama binding. */
    bindingChanged?:boolean
    /** Local to the conversation. Multiple requests may share a timestamp. */
    localSequence?:number
    /** This request only. Never store upstream text. */
    refusal?:LiveRefusalReason
    /** A different subscription rejected this same request before the attempt shown here. */
    earlierRejection?:true
    /** Only on this main receipt. Keep usage and the original settlement state. */
    tokenLimit?:'output'|'context'
    /** Response-specific positive upstream retry delay in ms. Never inferred from an account's cooldown. */
    retryAfterMs?:number
    /** Only for a sent, non-auxiliary request. Subscriptions and the official balance record separate facts. */
    routeReason?:LiveRouteReason;balancePick?:'full'|'unavailable'|'specified'
  }[]
  message?:string
  /** Providers configured under llm-pi-ai: id and display name only, never an address or a credential.
   * `route` only when the provider is known to serve that channel. */
  providers?:{id:string;name:string;route?:LiveRoute;fill?:true}[]
  /** Active/known channels in this Host (0.2.17). */
  channels:LiveChannelInfo[]
  /** Discovery scan of llm-pi-ai providers (auto-enrolled subscriptions and excluded reasons). */
  discovered?:DiscoveredChannel[]
  /** The stored endpoint plan could not be fully read and its settings are kept as is. */
  endpointsLocked?:boolean
  /** The database version is unsupported by this host and rebuild is unavailable. */
  readonly endpointsNewerFormat?:boolean
  /** Small settings files (share-policy / limit-modes) that were unreadable at startup and fell back to defaults. */
  settingsNotice?:string
  /** 0.2.18: who changed the session's pick last and when. */
  picked?:{by?:'t3'|'user';at:number}
  /** 0.2.20: per-account remaining quota and concurrency (same credential merged). */
  accounts:LiveAccountMeter[]
  /** 0.2.25: 「平时怎么分」 share policy (balance / ratio / order) and step counts. */
  sharePolicy:LiveSharePolicy
  /** 0.2.25: which account the next new auto conversation will go to and why. */
  nextAuto?:LiveAutoNext
  /** Keep-awake state while Smart Flash is busy. */
  keepAwake?:LiveKeepAwake
  /** DSH's saved default model for new conversations and automations (provider/model ids only).
   * Omitted when the setting cannot be read. */
  defaultModel?:{provider:string;model:string}
  whenOff?:WhenOff
  /** Legacy hosts only. This version leaves stopped goals for manual resumption. */
  goalResume?:{on:boolean;resumed?:number;dueAt?:number;gaveUp?:true}
  /** 0.3.0: unread unexpected upstream / DSH differences. */
  differences?:DifferenceItem[]
  /** 0.2.27: 常用会话缓存保温, counts and times only. */
  keepWarm?:LiveKeepWarm
  savings?:LiveSavings
  /** 0.2.27: the compaction preset and the window it declares. */
  compaction?:LiveCompaction;leftOut?:LiveLeftOut
}
export type { QuotaProbeResult } from './quota-probe.mjs'
export type TestQuotaRead = {kind:'testQuotaRead';providerRef:string;revision:number;requestId:string}
export type CancelQuotaRead = {kind:'cancelQuotaRead';requestId:string}
export type LiveCommand=
  |TestQuotaRead|CancelQuotaRead
  |{kind:'setQuotaCredential';providerRef:string;revision:number;value:string|null}
  |{kind:'read'|'refresh'|'rebuildEndpoints'}
  |{kind:'pick';value:LivePick}
  /** The whole plan at once, against the revision it was read at. The panel sends changePlan; the bridge's scripts still send this. */
  |{kind:'saveEndpoints';plan:EndpointPlan}
  /** One cell of 「管理线路和账号」, put into the plan in force and then saved like a whole one. */
  |{kind:'changePlan';change:PlanChange;observed?:string;trackAddition?:true;prepared?:string}
  /** 0.3.5: the official balance's switch alone (panel foot, manage page). Off turns every official row of the plan in
   * force off at once and looks at nothing else; on turns on row `id` (default: the first official row) and is checked
   * like a save. `provider`: the one the owner sees beside the switch; on is refused when another is in force. */
  |{kind:'setOfficial';on:boolean;id?:string;provider?:string;observed?:string}
  |{kind:'setLimitMode';groupId:string;mode:LimitMode;limit?:number;observed?:string}
  /** 0.2.26: cap on all lines at once (1..10000), or null for none. */
  |{kind:'setTotalLimit';limit:number|null}
  /** 0.2.27: one account's monthly reset day (1–31), or null for automatic. */
  |{kind:'setMonthlyResetDay';groupId:string;monthlyResetDay:number|null;observed?:string}
  |{kind:'setKeepAwake';enabled:boolean}
  /** Add the model details DSH's catalog has to a second account the user confirms (`providers[].fill`). */
  |{kind:'fillAccount';providerId:string}
  |{kind:'setSharePolicy';policy:{mode:ShareMode;weights?:Record<string,number>;order?:string[];edit?:ShareEdit}}
  |{kind:'markDifferencesSeen';fingerprints?:string[]}
  |{kind:'setKeepWarm';on:boolean}
  |{kind:'setCompactionPreset';preset:CompactionPreset}
  |{kind:'setModel';id:string;on:boolean}
  |{kind:'setOverageConsent';endpoint:string;allow:boolean;observed?:string}
/** Optional timeout context attached to router NoLine facts when prior subscriptions timed out silently (P2-24). */
export type LiveNoLineTimedOut=Pick<LiveAcquireHandover,'timedOutOthers'>
export const LIVE_PROVIDER='smart-flash-live'
export const JOIN_REQUIRED='请先在「管理线路和账号」点「加入选路」。'
/** Signed in to DSH, but this DSH version cannot pay with that account. The switch refuses with it, the account page explains with it. */
export const LOGIN_CANNOT_PAY='这个版本的 DSH 还不能用登录账号付费，请到「设置 → 模型」添加 DeepSeek API 密钥'
/** The one way in, for a login that expired as for none: DSH deletes an expired login at once, and its 「账号与余额」 page is there only while signed in. */
export const SIGN_IN='请在 DSH 左下角「更多 → 登录」登录 DeepSeek'
/** Neither a login nor a key for the official balance is in DSH. */
export const OFFICIAL_UNSET=SIGN_IN+'，或到「设置 → 模型」添加 DeepSeek API 密钥'
export const PAYMENT_RECOVERY='请检查文件权限并重启 DSH。若仍有提示，先关闭「官方余额」，核对付款来源后再决定是否打开'
export const BINDING_MISMATCH='账号的地址、接口或密钥配置与套餐不符'
export const BINDING_HELP='请到 DSH「设置 → 模型」核对。若更换了地区，在「管理线路和账号」移除原绑定，再从「已有账号」重新接入'
export const CATALOG_UNREADABLE_REASON='读不到 DSH 自带的型号目录，暂时不用这个账号。请更新 Smart Flash，或到「设置 → 模型」把地址和型号写全'
export const LIVE_MODEL='flash-1214'
