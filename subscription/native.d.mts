import type {Context} from '@deepseek-ai/cordis'
import type {ChannelRegistry} from './channels.ts'
import type {LiveRoute,LiveMeter} from './contracts.ts'
import type {NoteDifference} from './differences.ts'
export declare const GO:'opencode-go'
export declare const FLASH:'deepseek-v4.1-flash'
export declare const SNAPSHOT:'deepseek/deepseek-v4.1-flash-1214'
export declare const ORIGIN:'https://opencode.ai/inference/go'
export declare const GO_CHAT:'https://opencode.ai/inference/go/openai/v1'
export type Profile={apiKeyEnv:string;models?:{id:string}[];baseURL?:string;api?:string;headers?:Record<string,string>}
export type Target={route:LiveRoute;ref:string;model:string;baseURL:string;maxTokens?:number}
export type QuotaReading=Omit<LiveMeter,'checkedAt'>&{transientError?:boolean}
export function bindAuthorization(headers:Headers,token:string):boolean
export function subscriptionProfile(route:LiveRoute,ref:string,profile:Profile,registry?:ChannelRegistry,model?:string):Target
/** Rejects with a code: PROVIDER_CHANGED, FLASH_1214_NOT_CONFIRMED, NOT_CONFIGURED, INVALID_CREDENTIAL,
 * UNAPPROVED_PROVIDER_TARGET, INVALID_PROVIDER_BINDING, MODEL_NOT_CONFIGURED, SERVICE_HTTP_<status>,
 * METER_UNAVAILABLE (Go reading unknown) or INCLUDED_USAGE_UNKNOWN (Ollama balance unknown);
 * transport failures and aborts propagate as thrown. Tier A may also return a live proof or reject with SUBSCRIPTION_UNPROVEN. Unknown quota kinds and channels without
 * a quota API ('none') resolve `{ eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }`
 * without external requests. Windows with no known reset omit `resetsAt`. */
export function subscriptionStatus(ctx:Context,binding:Target,profile:Profile,signal:AbortSignal,registry?:ChannelRegistry):Promise<QuotaReading>
/** Host-only quota reader: adds an opaque ID for exact credential equality and invalidates updated references. */
export function createSubscriptionReader(ctx:Context,registry?:ChannelRegistry,onDiff?:NoteDifference):{
  identify(token:string):string|undefined
  read(binding:Target,profile:Profile,signal:AbortSignal):Promise<QuotaReading&{account:string}>
}
/** The report scripts/check-subscription.mjs prints. */
export type ConfirmReport={
  attempts:number;phase?:string;provider?:string;model?:string
  entitlement?:QuotaReading
  usage?:{input:number;output:number;cacheRead:number}
  failure?:{status?:number;code:string}
  elapsedMs?:number;stop?:string;challengeMatched?:boolean;echo?:string
  [key:string]:unknown
}
/** Records the entitlement first; an ineligible reading rejects with METER_EXPIRED (a Go window expired)
 * or INSUFFICIENT_INCLUDED_ALLOWANCE before any model call. With `run`, one 64-token text turn follows. */
export function confirmSubscription(ctx:Context,profile:Profile,route:LiveRoute,provider:string,report:ConfirmReport,run:boolean,registry?:ChannelRegistry):Promise<void>
