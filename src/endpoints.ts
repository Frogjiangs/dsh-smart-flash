import { isLiveRouteId } from '../subscription/channels.ts'
import { DEFAULT_BASELINE_LIMITS, DEFAULT_ROUTE_SAFETY } from '../subscription/profiles/builtin.ts'
import { ROUTES, type Route } from './contracts.ts'

/** Automatic vs user-fixed concurrency mode (persisted in separate limit-modes.json, never in endpoints.sqlite). */
export type LimitMode = 'auto' | 'fixed'
/** Concurrency-limit provenance (N11 + N12). */
export type LimitSource = 'official' | 'learned' | 'user' | 'default'
const LIMIT_SOURCES: readonly LimitSource[] = ['official', 'learned', 'user', 'default']
export type EndpointRoute = Route | (string & {})

function validRoute(value: unknown): value is EndpointRoute {
  return (ROUTES as readonly unknown[]).includes(value) || isLiveRouteId(value)
}
function validLimitSource(value: unknown): value is LimitSource {
  return typeof value === 'string' && (LIMIT_SOURCES as readonly string[]).includes(value)
}
/** A technical bound, not a gate (0.3.0): accounts, keys and every concurrency number stay within it only so a malformed
 * or huge file cannot blow up memory. Stacking real subscriptions never meets it; a JSON-safe integer either way. */
export const LIMIT_GUARD = DEFAULT_ROUTE_SAFETY

export function isValidMonthlyResetDay(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 31
}

/** Never a URL or a secret. A providerRef is an opaque DSH provider name. */
export type EndpointConfig={
  id:string;label:string;route:EndpointRoute;group:string;limit:number;enabled:boolean;providerRef?:string
  /** Concurrency mode in memory ('auto' | 'fixed'); persisted separately from endpoints.sqlite. */
  limitMode?:LimitMode
  /** Provenance of `limit`. Omitted in legacy 0.2.15/0.2.16 records. */
  limitSource?:LimitSource
  /** Explicit user opt-in for pay-as-you-go or unknown-billing channels. Never set automatically. */
  paidApproved?:boolean
}
export type PoolGroup={id:string;route:EndpointRoute;label:string;limit:number;limitMode?:LimitMode;limitSource?:LimitSource;monthlyResetDay?:number}
export type EndpointPlan={revision:number;groups:PoolGroup[];endpoints:EndpointConfig[]}
export type EndpointStatus=EndpointConfig & {
  inFlight:number;groupInFlight:number;groupLimit:number
  state:'ready'|'disabled'|'full'|'cooldown';retryAtMs?:number
}
/** unreadable: the stored plan could not be read and is kept as is; read() then gives every endpoint off.
 * rebuild(): only on the user's 「用默认重建」. */
export type PlanStamp={revision:number;generation:number}
export type EndpointStore={
  /** `from`: the plan the edit was made on. Reset days have no revision of their own; only what differs from it is written. */
  read():EndpointPlan;save(plan:EndpointPlan,from?:EndpointPlan):EndpointPlan
  readonly unreadable?:boolean;readonly incomplete?:boolean;readonly needsRebuild?:boolean
  /** The database version is unsupported and its settings cannot be rebuilt by this version. */
  readonly newerFormat?:boolean
  rebuild?():EndpointPlan;consentEpoch?(id:string):number
  withConsentLock?(write:()=>boolean,withdrawn?:()=>readonly string[],noWait?:boolean):boolean
  /** Serialize read-modify-write operations on settings shared by all DSH processes. */
  withSettingsLock?(write:()=>boolean,noWait?:boolean):boolean
  /** Persistent stores observe the same revision and endpoint generation in one read. */
  planStamp?(endpoint?:string):PlanStamp|undefined
}

export function defaultEndpoints():EndpointPlan {
  return {
    revision:0,
    groups:ROUTES.map(route=>({id:route+'-main',route,label:'默认额度组',limit:DEFAULT_BASELINE_LIMITS[route]})),
    endpoints:ROUTES.map(route=>({id:route+'-1',route,group:route+'-main',label:'接入点 1',limit:DEFAULT_BASELINE_LIMITS[route],enabled:true}))
  }
}

function fields(value:unknown,allowed:string[]):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!allowed.includes(k)))
    throw Error('接入配置格式不正确。请勿填写 URL、密钥或其他字段。')
  return value as Record<string,unknown>
}
/** A name that begins like a key is refused when it is stored; the panel says so while it is typed. */
export const beginsLikeKey=(text:string):boolean=>/^(?:sk-|pk-|rk-|gh[pousr]_|bearer\s|AKIA|eyJ)/i.test(text)
function name(value:unknown,identifier=false):string{
  if(typeof value!=='string'||value!==value.trim()||!value||/\p{C}|[:/\\]/u.test(value)||beginsLikeKey(value)
    ||(identifier?!/^[a-zA-Z0-9._-]{1,64}$/.test(value):[...value].length>32))
    throw Error('有个名称用不了，请换个简短名称：开头不要像密钥（比如 sk-、pk-），也不要写网址。')
  return value
}
function base(row:Record<string,unknown>):PoolGroup {
  if(!validRoute(row.route)||typeof row.limit!=='number'||!Number.isSafeInteger(row.limit)||row.limit<1||row.limit>LIMIT_GUARD)
    throw Error('请选择有效的母供应商，并设置正整数并发上限。')
  if(row.limitMode!==undefined&&row.limitMode!=='auto'&&row.limitMode!=='fixed')
    throw Error('并发上限模式只能是自动或固定。')
  if(row.limitSource!==undefined&&!validLimitSource(row.limitSource))
    throw Error('并发上限来源无效。')
  return {
    id:name(row.id,true),route:row.route,label:name(row.label),limit:row.limit,
    ...(row.limitMode!==undefined?{limitMode:row.limitMode}:{}),
    ...(row.limitSource!==undefined?{limitSource:row.limitSource}:{}),
  }
}
/** Accept only the declared shape. Neither a key nor a second name for a
 * provider is a proof of independent capacity. New rows share a group by default. */
export function validateEndpoints(value:unknown):EndpointPlan{
  const plan=fields(value,['revision','groups','endpoints'])
  if(typeof plan.revision!=='number'||!Number.isSafeInteger(plan.revision)||plan.revision<0||plan.revision>=Number.MAX_SAFE_INTEGER
    ||!Array.isArray(plan.groups)||plan.groups.length>LIMIT_GUARD||!Array.isArray(plan.endpoints)||plan.endpoints.length>LIMIT_GUARD)
    throw Error('接入配置版本或数量不正确。')
  const keys=['id','route','label','limit','limitMode','limitSource']
  const groupKeys=[...keys,'monthlyResetDay']
  const groups=plan.groups.map(g=>{
    const row=fields(g,groupKeys)
    const b=base(row)
    if(row.monthlyResetDay!==undefined&&!isValidMonthlyResetDay(row.monthlyResetDay))
      throw Error('每月重置日只能填写 1 到 31 之间的整数。')
    return row.monthlyResetDay!==undefined?{...b,monthlyResetDay:row.monthlyResetDay}:b
  })
  const byId=new Map(groups.map(g=>[g.id,g]))
  if(byId.size!==groups.length||ROUTES.some(r=>!groups.some(g=>g.route===r)))
    throw Error('每个母供应商至少需要一个额度组，组 ID 不能重复。')
  const used=new Set<string>(),ids=new Set<string>(),refs=new Set<string>()
  const endpoints=plan.endpoints.map(item=>{
    const row=fields(item,[...keys,'enabled','group','providerRef','paidApproved'])
    const b=base(row), group=name(row.group,true)
    if(ids.has(b.id)||typeof row.enabled!=='boolean'||byId.get(group)?.route!==b.route)
      throw Error('接入点重复、开关无效或额度组与母供应商不一致。')
    if(row.paidApproved!==undefined&&typeof row.paidApproved!=='boolean')
      throw Error('按量计费确认字段无效。')
    ids.add(b.id);used.add(group)
    const endpoint:EndpointConfig={...b,group,enabled:row.enabled,...(row.paidApproved!==undefined?{paidApproved:row.paidApproved}:{})}
    if(row.providerRef!==undefined){
      const ref=name(row.providerRef,true)
      if(refs.has(ref.toLowerCase()))throw Error('这个提供商已经在用，请换一个。')
      refs.add(ref.toLowerCase());endpoint.providerRef=ref
    }
    return endpoint
  })
  if(used.size!==groups.length)throw Error('每个额度组至少保留一个接入点；可禁用不使用的接入点。')
  return {revision:plan.revision,groups,endpoints}
}
