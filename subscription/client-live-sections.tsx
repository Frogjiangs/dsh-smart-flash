/** Meter diagnosis, multi-endpoint capacity, session facts and receipt/refusal hints.
 * Middle layer of the client-live DAG: depends only on client-live-helpers.ts and lower leaf modules. */
import type {SubscriptionDispatch} from './bridge-port.ts'
import type {LimitMode,LiveMeter,LivePick,LiveRefusalReason,LiveRoute,LiveStatus,LiveStatusKind} from './contracts.ts'
import {CATALOG_UNREADABLE_REASON,SIGN_IN} from './contracts.ts'
import {ACCOUNT_PROVIDER,DEFAULT_REGISTRY,DEFAULT_ROUTE_SAFETY,QUOTA_UNKNOWN,isOfficialBalanceRoute,type LimitSource} from './channels.ts'
import {CUSTOM_HOST_RULES,minUsdWarnOf,quotaDisplayModeOf} from './profiles/builtin.ts'
import {FLOOR_NOTE,WARNING_ORDER,WORDS,clock,healthOf,statusHealth,type Health,type HealthCode,type LineState} from './client-health.ts'
import {isEn,t,tr,trOpt} from './client-i18n.ts'
import type {Tone} from './client-ui.tsx'
import {readHold,type ReadHold} from './quota-adapters/read-hold.mjs'
import {
  GO_BLOCK_PERCENT,PAYS_NEXT,displayGroupLabel,finite,formatOfficialBalance,isPaygRoute,isUnnamed,lengthOf,remainNow,remainText,remainTone,
  resetTime,routeName,routesOf,safeRawText,usd,windowsOf,
  type Endpoint,type LiveReceiptExt,type LiveViewExt,type Receipt,type RouteReason,type WindowRow,
} from './client-live-helpers.ts'

// ── Meter diagnosis & remaining view models ──────────────────────────────────────────────────────

export interface RouteMeterDiagnosis {
  status?:LiveStatus|undefined;state:LineState;code:HealthCode;tag:string;tone:Tone
  windows:WindowRow[];includedUsd?:number|undefined;allowanceUsd?:number|undefined
  /** When a balance with no windows starts again (Ollama's month end), as the service said; may already be past. */
  resetsAt?:string|undefined
  balanceCny?:number|undefined;balanceUsd?:number|undefined;realZero:boolean
  /** The numbers shown are not current (greyed). */
  expired:boolean
  /** When the numbers shown were read; absent when no numbers are shown. */
  checkedAt?:number|undefined;checkedText?:string|undefined
  /** The Host's own sentence on what to fix, for a key, permission or model pause. */
  fix?:string|undefined
  /** The provider may still bill requests when no usable quota reading is available. */
  overageHint?:string
  quotaUnknown?:boolean
  /** The account check explains why there is no quota reading. */
  quotaNote?:string
  /** An explicit billing denial takes priority over a pending user confirmation. */
  notPrepaid?:true
  /** There is nothing to read, now or later: this plan has no quota lookup, or a custom line has none set up. */
  noQuotaLookup?:'plan'|'custom'
}

/** Pauses only the user can lift: the Host's sentence says where to go. Keep sanitized raw text so consumers look up/translate once. */
export const fixText=(e:{status?:LiveStatus;reason?:string}|undefined):string|undefined=>
  e?.status?.kind==='key'||e?.status?.kind==='signin'||e?.status?.kind==='permission'||e?.status?.kind==='model'
    ||(e?.status?.kind==='fault'&&e.reason===CATALOG_UNREADABLE_REASON)?safeRawText(e.reason,100):undefined

/** A provider denial needs attention. A timeout still uses the normal automatic retry message. */
export function planHealth(route:LiveRoute,status:LiveStatus|undefined,meter:LiveMeter|undefined,now?:number):Health {
  const h=statusHealth(status,now)
  if((h.code!=='unread'&&h.code!=='confirm')||!meter?.readFailed||meter.reason!=='BILLING_DENIED')return h
  if(!DEFAULT_REGISTRY.get(route)?.catalog?.requirePrepaid)return healthOf('billing',undefined,'unavailable')
  const word=t('暂不使用','Not used for now')
  return {...healthOf('billing',t('未核实为预付费','Prepaid billing not verified'),'unavailable'),word,text:word}
}

export function usageHold(h:Health,meter:LiveMeter|undefined,quota:string|undefined):ReadHold|undefined {
  if(!meter?.readFailed)return
  const held=readHold(meter.reason,quota)
  if(h.code==='unread'||h.code==='ok'||(held==='refused'&&(h.code==='confirm'||h.code==='permission')))return held
}

export function diagnose(view:LiveViewExt,route:LiveRoute,status:LiveStatus|undefined,meter:LiveMeter|undefined,keys:readonly Endpoint[],now:number):RouteMeterDiagnosis {
  const base=planHealth(route,status,meter)
  const quota=view.channels.find(c=>c.id===route)?.quota
  const fix=keys.filter(e=>e.status?.kind===status?.kind).map(fixText).find(Boolean)
  const held=usageHold(base,meter,quota)
  // A failed reading must not hide a working sibling or a more specific provider error.
  const group=held&&!fix?view.accounts?.filter(a=>a.route===route&&(!keys.length||keys.some(e=>e.group===a.group))):undefined
  const h=held&&group?.length&&group.every(a=>a.usable===false)?healthOf(held,undefined,'unavailable'):base
  const off=h.state==='disabled'
  const hideReading=off||status?.usagePending===true
  const num=(v:unknown,least=0):number|undefined=>!hideReading&&finite(v)&&v>=least?v:undefined
  const windows=hideReading?[]:windowsOf(meter,now)
  const includedUsd=num(meter?.includedUsd),allowanceUsd=num(meter?.allowanceUsd,Number.MIN_VALUE)
  const resetsAt=!hideReading&&typeof meter?.resetsAt==='string'&&meter.resetsAt?meter.resetsAt:undefined
  const balanceCny=num(meter?.balanceCny),balanceUsd=num(meter?.balanceUsd)
  const hasAnyReading=windows.length>0||includedUsd!==undefined||balanceCny!==undefined||balanceUsd!==undefined
  const quotaUnknown=!off&&(meter?.quotaUnknown===true||(quota==='none'&&!hasAnyReading))
  const catalog=DEFAULT_REGISTRY.get(route)?.catalog
  const noQuotaLookup=off||hasAnyReading||quota!=='none'||isOfficialBalanceRoute(route)?undefined:catalog?.meterMode==='none'?'plan' as const:'custom' as const
  // `reason` is always the latest check's, also when an older reading was kept and marked stale.
  const notPrepaid=base.code==='billing'&&catalog?.requirePrepaid===true
  // A failed check can retain the previous prepaid flag. Never present it as a successful check.
  const unmetered=(h.state==='ready'||status?.confirm)&&meter?.quotaUnknown&&meter.eligible&&!meter.readFailed&&!meter.stale&&!hasAnyReading
  const quotaNote=unmetered&&meter.reason==='QUOTA_KEY_NOT_CONFIGURED'?tr('未配置管理密钥（可选）')
    :unmetered&&meter.prepaid?tr('已核实为预付费账号，余量未知')
    :notPrepaid?h.note:undefined
  const overageHint=quotaUnknown&&h.state==='ready'&&CUSTOM_HOST_RULES.some(r=>r.quota===quota)
    ?t('额度未知，仍会发送请求。超出套餐的用量可能由服务商另行计费。','Quota unknown. Requests still route here. Your provider may charge for overages.'):undefined
  const checkedAt=hasAnyReading?num(meter?.checkedAt,1):undefined
  const moneyMode=quotaDisplayModeOf(route,windows.length>0)==='money'
  return {
    status,state:h.state==='expired'&&!hasAnyReading?'unknown':h.state,code:h.code,tone:h.tone,
    tag:notPrepaid&&quotaNote?quotaNote:tr(h.text)+(h.code==='ok'&&quotaUnknown&&!isOfficialBalanceRoute(route)?' · '+(quotaNote??t(QUOTA_UNKNOWN,'Quota unavailable')):''),
    windows,includedUsd,allowanceUsd,...resetsAt?{resetsAt}:{},balanceCny,balanceUsd,realZero:moneyMode&&includedUsd===0,
    expired:hasAnyReading&&h.state!=='unavailable'&&h.state!=='exhausted'&&(h.state==='expired'||meter?.stale===true),
    checkedAt,checkedText:clock(checkedAt),
    ...overageHint?{overageHint}:{},...quotaUnknown?{quotaUnknown}:{},...quotaNote?{quotaNote}:{},...fix?{fix}:{},
    ...notPrepaid?{notPrepaid}:{},...noQuotaLookup?{noQuotaLookup}:{},
  }
}

/** A whole line. Its account nearest to taking work speaks for it (the Host's `routeStatus`). */
export const diagnoseRouteMeter=(view:LiveViewExt,route:LiveRoute,now=Date.now()):RouteMeterDiagnosis=>
  diagnose(view,route,view.routeStatus[route],view.meters[route],view.endpoints.filter(e=>e.route===route),now)

export interface RemainMeter {
  key:string;name:string;left?:number;value:string;label:string;valueText:string;valueNow?:number
  speech:string;tone:Tone;note?:string;spent?:boolean;title?:string
}

export function remainMeters(route:LiveRoute,diag:RouteMeterDiagnosis,view?:LiveViewExt):RemainMeter[] {
  if(diag.state==='disabled'||diag.quotaUnknown)return []
  const stale=diag.expired,rName=routeName(route,view),sep=t('，',', ')
  if(quotaDisplayModeOf(route,diag.windows.length>0)==='windows'){
    return diag.windows.map(w=>{
      const left=w.remaining,atCap=w.percent!==undefined&&w.percent>=GO_BLOCK_PERCENT
      const spent=!w.expired&&(w.status==='rate-limited'||(!w.limited&&!stale&&atCap))
      const note=w.expired?t('已重置','Reset'):spent?WORDS.quota.word:w.limited?t('受限','Limited'):undefined
      const shown=left===undefined?t('未知','Unknown'):remainText(left)
      const extra=[note,stale?WORDS.unread.word:undefined].filter(Boolean).join(sep)
      return {
        key:w.key,name:w.name,left,valueNow:left===undefined?undefined:remainNow(left),
        value:left===undefined?t('未知','Unknown'):t('剩余 '+shown,`${shown} left`),
        label:t(rName+' '+w.name+'剩余',`${rName} ${w.name} remaining`),valueText:shown+(extra?sep+extra:''),
        speech:isEn()?`${w.name} ${left===undefined?'remaining unknown':`${shown} left`}${note?` (${note})`:''}`
          :w.name+(left===undefined?'剩余未知':'剩余 '+shown)+(note?'（'+note+'）':''),
        tone:remainTone(left,w.limited||atCap,stale||w.expired),note,...spent?{spent}:{},title:trOpt(w.reset),
      }
    })
  }
  if(diag.includedUsd===undefined)return []
  const balance=diag.includedUsd,total=diag.allowanceUsd
  const left=total!==undefined?Math.min(100,balance/total*100):undefined
  const amount=usd(balance)+(total!==undefined?' / '+usd(total):'')
  const share=left!==undefined?remainText(left):undefined
  const minUsd=minUsdWarnOf(route),below=minUsd!==undefined&&balance<minUsd
  const note=!stale&&balance>0&&below?t(FLOOR_NOTE,'Less than $1 left'):undefined
  return [{
    key:'included',name:t('套餐','Plan'),left,valueNow:left===undefined?undefined:remainNow(left),
    value:isEn()?`${amount}${share?' · '+share:''} left`:'剩余 '+amount+(share?' · '+share:''),
    label:t(rName+' 套餐剩余',`${rName} plan remaining`),valueText:[amount,share,note,stale?WORDS.unread.word:undefined].filter(Boolean).join(sep),
    speech:isEn()?`Plan remaining ${amount}${share?`, ${share}`:', allowance unknown'}${note?` (${note})`:''}`
      :'套餐剩余 '+amount+(share?'，'+share:'，套餐总额未知')+(note?'（'+note+'）':''),
    tone:remainTone(left,below,stale),...note?{note}:{},
  }]
}

const leastMeter=(meters:readonly RemainMeter[],nil=101):RemainMeter|undefined=>
  meters.length?meters.reduce((x,y)=>(y.left??nil)<(x.left??nil)?y:x):undefined

/** The window that limits availability: latest blocking window when exhausted/at-floor, else tightest active window. */
export function tightestWindow(diag:RouteMeterDiagnosis):WindowRow|undefined {
  if(diag.expired)return undefined
  const active=diag.windows.filter(w=>w.remaining!==undefined&&!w.expired)
  if(!active.length)return undefined
  const blocking=active.filter(w=>w.limited||(w.percent!==undefined&&w.percent>=GO_BLOCK_PERCENT))
  if(blocking.length)return blocking.reduce((a,b)=>(b.resetAt??0)>(a.resetAt??0)?b:a)
  // A provider can still report the last period as exhausted after its expected reset.
  // A longer period with spare quota does not explain that hold.
  if(diag.state==='exhausted'&&diag.windows.some(w=>w.expired))return undefined
  return active.reduce((a,b)=>(b.remaining??100)<(a.remaining??100)?b:a)
}

export interface AccountRemain {
  group:string;label:string;unnamed?:boolean;diag:RouteMeterDiagnosis;meters:RemainMeter[];low?:RemainMeter;reset?:string|undefined
}

const accountRank=({diag:d}:AccountRemain):number=>
  d.tone==='bad'?0:d.tone==='warn'||d.state==='unavailable'?1:d.state==='ready'?3:2

/** Keep individual accounts for their settings but show one reading for each shared quota. */
export function quotaAccounts(view:LiveViewExt):LiveViewExt['accounts'] {
  const owners=new Map((view.groups??[]).filter(g=>g.capacityGroup).map(g=>[g.id,g]))
  if(!owners.size)return view.accounts??[]
  return (view.accounts??[]).flatMap(a=>{
    const group=owners.get(a.group)
    if(!group)return [a]
    if(group.capacityGroup!==a.group)return []
    const peers=view.accounts.filter(b=>owners.get(b.group)?.capacityGroup===a.group)
    const active=peers.find(b=>b.autoNext)??peers.find(b=>b.usable)??a
    return [{...active,group:a.group,label:a.label,endpointIds:peers.flatMap(b=>b.endpointIds??[]),
      inFlight:group.capacityBusy??peers.reduce((s,b)=>s+b.inFlight,0),limit:group.capacityLimit??a.limit}]
  })
}

/** The accounts of one route: urgent faults / cooldowns first, then least left first. */
export function accountsOf(view:LiveViewExt,route:LiveRoute,now=Date.now()):AccountRemain[] {
  return quotaAccounts(view).filter(a=>a.route===route).map(a=>{
    const diag=diagnose(view,route,a.status,a.meter,view.endpoints.filter(e=>e.route===route&&(e.group===a.group||a.endpointIds?.includes(e.id))),now)
    const meters=remainMeters(route,diag,view)
    const tight=tightestWindow(diag)
    const least=leastMeter(meters)
    const low=(diag.state==='exhausted'&&tight?meters.find(m=>m.key===tight.key):undefined)??least
    // No window: the balance's own month end, while it is ahead. One already past says nothing yet (the service rolls
    // its month over late), so the user's reset day, if any, is shown instead.
    const monthEnd=Date.parse(diag.resetsAt??'')
    const reset=tight?.reset??(monthEnd>now?resetTime(monthEnd,now):undefined)
    return {group:a.group,label:displayGroupLabel(a.label,a),unnamed:isUnnamed(a.label,a),diag,meters,...low?{low}:{},...reset?{reset}:{}}
  }).sort((x,y)=>accountRank(x)-accountRank(y)||(x.low?.left??101)-(y.low?.left??101))
}

/** One line's badge: with several accounts, how many of them need a look, even while another still works. */
export function routeAccountsStatus(diag:RouteMeterDiagnosis,accounts:readonly AccountRemain[]):{tag:string;tone:Tone}|undefined {
  const total=accounts.length
  if(total<2)return undefined
  const tagsOf=(pick:(d:RouteMeterDiagnosis)=>boolean)=>accounts.filter(a=>pick(a.diag)).map(a=>tr(a.diag.tag))
  const say=(tags:readonly string[],mixed:string)=>(tags.length===total?'':tags.length+'/'+total+' ')+(new Set(tags).size===1?tags[0]!:mixed)
  const bad=tagsOf(d=>d.tone==='bad')
  if(bad.length)return {tag:say(bad,bad.length===total?t('不可用','Unavailable'):t('要处理','Action needed')),tone:'bad'}
  const waits=WARNING_ORDER.map(code=>({code,tags:tagsOf(d=>d.code===code)})).filter(w=>w.tags.length>0)
  if(waits.length)return {tag:(waits[0]!.code==='quota'?waits.slice(0,1):waits).map(w=>say(w.tags,'')).join(t('、',', ')),tone:'warn'}
  return {tag:tr(diag.tag),tone:diag.tone}
}

/** Takes a request now: a full one queues it, or lets the official balance pay for it. */
export const hasRoom=(d:RouteMeterDiagnosis):boolean=>d.state==='ready'&&d.status?.kind!=='full'

/** Auto counts subscription accounts once there are 2+: 「3 个账号都可用」「4 个里 1 个可用」. */
export function accountsStatus(view:LiveViewExt|undefined,now=Date.now()):{tag:string;tone:Tone}|undefined {
  const all=(view?quotaAccounts(view):[]).filter(a=>view!.endpointPlan.endpoints.some(e=>e.route===a.route&&e.enabled))
    .map(a=>({a,diag:diagnose(view!,a.route,a.status,a.meter,[],now)}))
    .filter(({diag})=>diag.status?.kind!=='unset'&&diag.status?.kind!=='login')
  const works=({a,diag}:(typeof all)[number])=>a.usable===true&&hasRoom(diag)
  const subs=all.filter(({a})=>!isPaygRoute(view,a.route)),paygs=all.filter(({a})=>isPaygRoute(view,a.route))
  if(subs.length<2){
    const usablePaygs=subs.length===0&&paygs.length>=2?paygs.filter(works):[]
    return usablePaygs.length?{tag:t(usablePaygs.length+' 个官方账号可用',`${usablePaygs.length} official account${usablePaygs.length===1?'':'s'} ready`),tone:'warn'}:undefined
  }
  const usableSubs=subs.filter(works)
  if(usableSubs.length===subs.length)return {tag:t(subs.length+' 个账号都可用',`All ${subs.length} accounts ready`),tone:'ok'}
  if(usableSubs.length>0){
    const warn=subs.some(({diag})=>diag.tone==='bad')
      ||usableSubs.every(({a,diag})=>leastMeter(remainMeters(a.route,diag,view).filter(m=>m.left!==undefined))?.tone==='warn')
    return {tag:t(subs.length+' 个里 '+usableSubs.length+' 个可用',`${usableSubs.length} of ${subs.length} accounts ready`),tone:warn?'warn':'ok'}
  }
  return !view?.manualPaymentFor&&paygs.some(works)&&!subs.some(({diag})=>diag.state==='expired'||diag.state==='unknown')?PAYS_NEXT:undefined
}

/** One short line for tight layouts: tightest window, money balance and share, official balance, or quota-unknown hint. */
export function remainSummary(route:LiveRoute,diag:RouteMeterDiagnosis,view?:LiveViewExt):string|undefined {
  if(isOfficialBalanceRoute(route)){const sum=diag.status?.kind==='balance'?undefined:formatOfficialBalance(diag);return sum&&t('余额 ','Balance ')+sum}
  if(diag.overageHint)return diag.overageHint
  if(diag.quotaUnknown)return diag.state==='ready'?t(QUOTA_UNKNOWN,'Quota unavailable'):tr(diag.tag)
  const mode=quotaDisplayModeOf(route,diag.windows.length>0)
  const meters=remainMeters(route,diag,view).filter(m=>m.left!==undefined||mode==='money'||diag.includedUsd!==undefined)
  if(!meters.length)return undefined
  if(mode==='money')return meters[0]!.value
  const low=leastMeter(meters,100)!
  return low.name+' '+low.value
}

// ── Multi-endpoint capacity (excludes cooldown / exhausted / paused / dead accounts from usable total) ──

export interface EndpointCapRow {
  id:string;label:string;route:LiveRoute;group:string;providerRef?:string;enabled:boolean
  limit:number;limitSource?:LimitSource;effectiveLimit:number;inFlight:number
  status?:LiveStatus|undefined;fix?:string|undefined
}

export interface GroupCapRow {
  id:string;label:string;route:LiveRoute;limit:number;limitSource?:LimitSource;limitMode?:LimitMode
  effectiveLimit:number;inFlight:number;enabledCount:number;shared:boolean;endpoints:EndpointCapRow[]
}

export interface ParentCapSummary {
  route:LiveRoute;inFlight:number;configuredLimit:number;safetyLimit:number;effectiveLimit:number
  cappedBySafety:boolean;groups:GroupCapRow[];endpoints:EndpointCapRow[];enabledCount:number
}

export interface CapacitySummary {
  routes:Record<LiveRoute,ParentCapSummary>;totalInFlight:number;userTotalLimit?:number
  /** What the accounts that can work now take at once, before the user's total cap. */
  totalUsableLimit:number
  /** The same under the user's total cap: the number to show after 「在跑 N /」. */
  totalEffectiveLimit:number
  atTotalCap:boolean;queuedByTotalCap:number;anyIssue:boolean
}

const DEAD_CAP_CODES:ReadonlySet<HealthCode>=new Set([
  'rate','fault','quota','balance','key','signin','permission','model','manual','gone','unset','off','absent',
])

const isDeadAccount=(acct:LiveViewExt['accounts'][number]|undefined):boolean=>!acct?false
  :acct.status!==undefined?DEAD_CAP_CODES.has(statusHealth(acct.status).code)
  :Boolean(acct.meter&&acct.meter.eligible===false&&!acct.meter.stale&&!acct.meter.readFailed&&!acct.meter.quotaUnknown&&acct.meter.reason===undefined)

export function capacityOf(view:LiveViewExt):CapacitySummary {
  const statusMap=new Map(view.endpoints.map(e=>[e.id,e]))
  const groupStatusMap=new Map(view.groups.map(g=>[g.id,g]))
  const accountMap=new Map(quotaAccounts(view).map(a=>[a.group,a]))
  const routes:Record<LiveRoute,ParentCapSummary>={}
  let usableCombined=0
  const sumLimit=(rows:readonly EndpointCapRow[],cap:number)=>rows.length?Math.min(cap,rows.reduce((s,m)=>s+m.limit,0)):0

  for(const route of routesOf(view)){
    const planEps=view.endpointPlan.endpoints.filter(e=>e.route===route)
    const usableByAccount=new Map<string,number>(),configuredByAccount=new Map<string,number>()
    const groups:GroupCapRow[]=view.endpointPlan.groups.filter(g=>g.route===route).map(g=>{
      const {limit:groupLimit,limitSource,limitMode,inFlight,capacityGroup}=groupStatusMap.get(g.id)!
      const owner=capacityGroup??g.id
      const memberRows:EndpointCapRow[]=planEps.filter(e=>e.group===g.id).map(e=>{
        const st=statusMap.get(e.id)!,{limit,limitSource,inFlight,status}=st
        const enabled=e.enabled&&st.state!=='disabled'
        return {
          id:e.id,label:e.label||e.id,route,group:g.id,providerRef:e.providerRef,
          enabled,limit,limitSource,effectiveLimit:enabled?Math.min(limit,groupLimit):0,inFlight,status,fix:fixText(st),
        }
      })
      const enabledMembers=memberRows.filter(m=>m.enabled)
      const usableMembers=isDeadAccount(accountMap.get(owner))?[]:enabledMembers.filter(m=>{
        const st=statusMap.get(m.id)!
        return st.state!=='cooldown'&&st.state!=='disabled'&&!DEAD_CAP_CODES.has(statusHealth(m.status).code)
      })
      const effectiveLimit=sumLimit(enabledMembers,groupLimit)
      // Legacy aliases have separate switches, but expose the same account budget.
      usableByAccount.set(owner,Math.max(usableByAccount.get(owner)??0,sumLimit(usableMembers,groupLimit)))
      configuredByAccount.set(owner,Math.max(configuredByAccount.get(owner)??0,effectiveLimit))
      return {
        id:g.id,label:displayGroupLabel(g.label||g.id,g),route,limit:groupLimit,limitSource,limitMode,
        effectiveLimit,inFlight,enabledCount:enabledMembers.length,
        shared:enabledMembers.length>1,endpoints:memberRows,
      }
    })
    const endpoints=groups.flatMap(g=>g.endpoints)
    const configuredLimit=[...configuredByAccount.values()].reduce((a,b)=>a+b,0)
    const routeUsable=[...usableByAccount.values()].reduce((a,b)=>a+b,0)
    const safetyLimit=DEFAULT_REGISTRY.get(route)?.safetyLimit??DEFAULT_ROUTE_SAFETY
    const effectiveLimit=Math.min(configuredLimit,safetyLimit)
    usableCombined+=Math.min(routeUsable,safetyLimit)
    routes[route]={
      route,inFlight:view.capacity.inProgress?.reduce((s,r)=>s+(r.route===route?r.count:0),0)??endpoints.reduce((s,e)=>s+e.inFlight,0),
      configuredLimit,safetyLimit,effectiveLimit,
      cappedBySafety:configuredLimit>safetyLimit&&effectiveLimit<=safetyLimit,
      groups,endpoints,enabledCount:endpoints.filter(e=>e.enabled).length,
    }
  }

  // The Host knows which accounts can work; a view without its count is judged here from the same statuses.
  const {totalInFlight,userTotalLimit,totalUsableLimit=usableCombined,queuedByTotalCap=0}=view.capacity
  const totalEffectiveLimit=Math.min(totalUsableLimit,view.capacity.totalEffectiveLimit,userTotalLimit??Infinity)
  const atTotalCap=view.capacity.atTotalCap??(userTotalLimit!==undefined&&totalInFlight>=userTotalLimit)
  const anyIssue=totalUsableLimit>totalEffectiveLimit||Object.values(routes).some(r=>r.cappedBySafety
    ||r.endpoints.some(e=>['warn','bad'].includes(statusHealth(e.status).tone)))
  return {routes,totalInFlight,...userTotalLimit!==undefined?{userTotalLimit}:{},
    totalUsableLimit,totalEffectiveLimit,atTotalCap,queuedByTotalCap,anyIssue}
}

// ── Session facts ────────────────────────────────────────────────────────────────────────────────

export const isAuxiliaryReceipt=(receipt:Receipt):boolean=>receipt.auxiliary===true

export interface DispatchFact {
  route:LiveRoute;endpointId:string;label?:string;provider?:string;at?:number;state?:string
  defaultAccount?:true;currentLabel?:string;bindingChanged?:boolean
  tokenLimit?:Receipt['tokenLimit']
  input?:number;output?:number;cacheRead?:number;refusal?:LiveRefusalReason;routeReason?:RouteReason;effort?:string
}

export interface SessionFacts {
  inFlight?:DispatchFact;lastUsed?:DispatchFact;auxiliaryInFlight?:DispatchFact;auxiliaryLast?:DispatchFact;nextPick:LivePick
}

const findEndpoint=(view:LiveViewExt|undefined,route:LiveRoute,id:string)=>view?.endpoints.find(e=>e.id===id&&e.route===route)
const providerOf=(view:LiveViewExt|undefined,ep:Endpoint|undefined,route:LiveRoute)=>
  ep?.providerRef??view?.channels.find(c=>c.id===route)?.defaultProvider

const receiptToFact=({route,endpointId,label,provider,at,state,input,output,cacheRead,refusal,routeReason,effort,bindingChanged}:LiveReceiptExt):DispatchFact=>
  ({route,endpointId,label,provider,at,state,input,output,cacheRead,refusal,routeReason,effort,...bindingChanged===true?{bindingChanged}:{}})

const isPendingState=(s:unknown):boolean=>s==='pending'||s==='running'
export const isSettledState=(s:unknown):boolean=>typeof s==='string'&&s!=='unsent'&&!isPendingState(s)

function findMatchingReceipt(rows:LiveReceiptExt[],d:DispatchFact,model:string):LiveReceiptExt|undefined {
  if(!d.provider||!d.state)return undefined
  // Several replies can share a provider and token totals. Never copy details from an unrelated send.
  const matches=rows.filter(r=>r.endpointId===d.endpointId&&r.route===d.route&&r.provider===d.provider
    &&(!model||!r.model||r.model===model)
    &&(d.at===undefined||r.sentAt===undefined||(r.sentAt<=d.at&&(r.endedAt===undefined||r.endedAt<r.sentAt||d.at<=r.endedAt)))
    &&(d.state==='pending'?isPendingState(r.state):r.state===d.state)
    &&(d.input===undefined||r.input===undefined||r.input===d.input)
    &&(d.output===undefined||r.output===undefined||r.output===d.output))
  return matches.length===1?matches[0]:undefined
}

function dispatchToFact(d:SubscriptionDispatch,view:LiveViewExt,rows:LiveReceiptExt[],state?:string,input?:number,output?:number):DispatchFact {
  const fact:DispatchFact={route:d.route,endpointId:d.endpointId,provider:d.provider,at:d.admittedAt,state,input,output}
  const match=findMatchingReceipt(rows,fact,d.model)
  if(match){
    fact.label=match.label
    if(match.defaultAccount)fact.defaultAccount=true
    if(match.currentLabel)fact.currentLabel=match.currentLabel
    if(match.bindingChanged===true)fact.bindingChanged=true
  }else{
    const ep=findEndpoint(view,d.route,d.endpointId)
    if(ep&&providerOf(view,ep,d.route)===d.provider)fact.label=ep.label
  }
  if(!match||isAuxiliaryReceipt(match))return fact
  fact.effort=match.effort
  if(state==='pending'){
    if(rows.filter(r=>isPendingState(r.state)).length===1)fact.routeReason=match.routeReason
  }else{
    fact.refusal=match.refusal
    if(match.tokenLimit)fact.tokenLimit=match.tokenLimit
    if(match.input===input)fact.cacheRead=match.cacheRead
  }
  return fact
}

export const recentReceipts=(view:LiveViewExt,limit=10):LiveReceiptExt[]=>
  view.receipts.map((r,i)=>({r,i}))
    .sort((a,b)=>(a.r.localSequence!==undefined&&b.r.localSequence!==undefined?b.r.localSequence-a.r.localSequence:b.r.at-a.r.at)||b.i-a.i)
    .slice(0,limit).map(x=>x.r)

/** Derive main in-flight, main last-used, next pick, and auxiliary facts without conflation. */
export function sessionFacts(view:LiveViewExt):SessionFacts {
  const receipts=recentReceipts(view,30)
  const main=receipts.filter(r=>!isAuxiliaryReceipt(r)),auxRows=receipts.filter(isAuxiliaryReceipt)
  const p=view.projection,aux=p.auxiliary
  const from=(d:SubscriptionDispatch|undefined,rows:LiveReceiptExt[],r?:{state:string;input?:number;output?:number})=>
    d&&dispatchToFact(d,view,rows,r?r.state:'pending',r?.input,r?.output)
  const auxSettled=aux?.lastReceipt?undefined:auxRows.find(r=>isSettledState(r.state))
  return {
    inFlight:from(p.active,main),
    lastUsed:from(p.lastReceipt,main,p.lastReceipt),
    auxiliaryInFlight:from(aux?.active,auxRows),
    auxiliaryLast:from(aux?.lastReceipt,auxRows,aux?.lastReceipt)??(auxSettled&&receiptToFact(auxSettled)),
    nextPick:view.pick,
  }
}

// ── Refusal & receipt hints ──────────────────────────────────────────────────────────────────────

const REFUSAL:Readonly<Record<LiveRefusalReason,()=>({name:string;next:string})>>={
  request:()=>({name:t('请求有误','Invalid request'),next:t('这家没接受，请稍后再发，或改一改内容，太长就缩短','Rejected by this provider. Try again later or edit/shorten your prompt')}),
  auth:()=>({name:WORDS.key.word,next:t('请到 DSH「设置 → 模型」核对密钥','Check the API key in DSH “Settings → Models”')}),
  permission:()=>({name:WORDS.permission.word,next:t('请确认这个账号能用这个模型，或换一条线路','Confirm this account can access this model, or switch routes')}),
  region:()=>({name:WORDS.permission.word,next:t('请到 OpenCode 控制台放行 Global，或换一条线路','Allow Global in the OpenCode console, or switch routes')}),
  rate:()=>({name:WORDS.rate.word,next:t('请稍后再发，或换一条线路','Try again later or switch routes')}),
  quota:()=>({name:WORDS.quota.word,next:t('请等额度恢复，或换一条线路','Wait for quota reset or switch routes')}),
  billing:()=>({name:WORDS.balance.word,next:t('请到服务商那里充值或付款，或换一条线路','Top up or pay at the provider, or switch routes')}),
  model:()=>({name:WORDS.model.word,next:t('请到 DSH「设置 → 模型」核对模型名，或换一条线路','Check the model name in DSH “Settings → Models”, or switch routes')}),
  connect:()=>({name:t('连不上服务商','Cannot reach provider'),next:t('请检查网络或代理，或换一条线路','Check your network or proxy, or switch routes')}),
  upstream:()=>({name:WORDS.fault.word,next:t('请稍后再发，或换一条线路','Try again later or switch routes')}),
}
const loginRefused=(kind:LiveRefusalReason|undefined,provider:string|undefined)=>kind==='auth'&&provider===ACCOUNT_PROVIDER
export const refusalName=(kind:LiveRefusalReason|undefined,provider:string|undefined,limit?:Receipt['tokenLimit']):string|undefined=>
  kind==='request'&&limit==='context'?t('超出上下文窗口','Exceeded the context window'):kind&&(loginRefused(kind,provider)?WORDS.signin.word:REFUSAL[kind]().name)
export const refusalTone=(kind:LiveRefusalReason|undefined):'bad'|'warn'=>kind==='auth'||kind==='permission'||kind==='region'||kind==='model'||kind==='billing'?'bad':'warn'

const ROUTE_REASON:Readonly<Record<RouteReason,()=>string>>={
  first:()=>t('自动分配','Auto-assigned'),retained:()=>t('沿用原账号','Kept current account'),
  manual:()=>t('按指定线路','Selected route'),checkpoint:()=>t('压缩后重选','Re-selected after compaction'),
  'wait-expired':()=>t('等不到空位，换了别的订阅','No free slot in time; switched subscription'),
  quicker:()=>t('换到答得更快的','Switched to faster account'),peak:()=>t('为避开高峰时段，改用其他订阅','Switched subscriptions to avoid peak hours'),retry:()=>t('上次没成功，换到这个账号','Previous attempt failed; switched account'),
  context:()=>t('为回答留出空间，换到更大窗口','Switched to a larger context window for the reply'),
  unavailable:()=>t('原账号用不了，换到这个账号','Original account unavailable; switched account'),
}
export const routeReasonName=(why:RouteReason|undefined):string|undefined=>why===undefined?undefined:ROUTE_REASON[why]()

export function retryAfterText({retryAfterMs:ms}:Receipt):string|undefined {
  if(ms===undefined)return undefined
  const {text,exact}=lengthOf(ms)
  return isEn()?`Provider suggests waiting ${exact?'':'about '}${tr(text)}`:'服务商建议等'+(exact?' ':'约 ')+text
}
const refusedNoFact=()=>t('没记下原因：请看看线路状态，或换一条线路。','No reason recorded: check route status or switch routes.')
const movedText=()=>t('这里后来换过账号，请核对当时用的那个。','This slot changed accounts later; check the account used then.')
const signInText=()=>t(SIGN_IN,'sign in to DeepSeek via bottom-left “More → Sign in”')
const STANDS:Partial<Record<LiveRefusalReason,LiveStatusKind>>={auth:'key',permission:'permission',region:'permission',model:'model'}

export const refusalStands=(fact:DispatchFact,view:LiveViewExt):boolean=>fact.refusal!==undefined&&STANDS[fact.refusal]!==undefined
  &&findEndpoint(view,fact.route,fact.endpointId)?.status?.kind===(loginRefused(fact.refusal,fact.provider)?'signin':STANDS[fact.refusal])

export function receiptHint(fact:DispatchFact|undefined,view?:LiveViewExt):string|undefined {
  if(!fact?.state||!isSettledState(fact.state)||fact.state==='ok')return undefined
  if(fact.state==='unknown')return t('请先看对话里有没有回答，没有再重发。','Check if a reply appeared in chat before resending.')
  if(fact.state==='refused'){
    if(fact.refusal==='request'&&fact.tokenLimit==='context')return t('超出上下文窗口。请缩短材料，或新开对话分段发送。','Exceeded the context window. Shorten your message or start a new chat and send it in parts.')
    const endpoint=findEndpoint(view,fact.route,fact.endpointId)
    const current=providerOf(view,endpoint,fact.route)
    const changed=Boolean(fact.provider&&current&&fact.provider!==current&&fact.provider!==ACCOUNT_PROVIDER)
    const now=statusHealth(endpoint?.status)
    // Route-level refusal advice is stale once the same endpoint has recovered to ready.
    if(!changed&&fact.refusal!==undefined&&fact.refusal!=='request'&&now.state==='ready')return undefined
    if(loginRefused(fact.refusal,fact.provider))return isEn()?`${WORDS.signin.word}: ${signInText()}.`:`${WORDS.signin.word}：${SIGN_IN}。`
    const kind=fact.refusal&&REFUSAL[fact.refusal]()
    if(kind)return isEn()?`${kind.name}: ${changed?movedText():kind.next+'.'}`:`${kind.name}：${changed?movedText():kind.next+'。'}`
    if(changed)return movedText()
    return now.tone==='bad'?(isEn()?`No reason recorded. This account is currently “${tr(now.text)}”; ${now.code==='signin'?signInText():'check it in DSH “Settings → Models”'}.`
      :`没记下原因。这个账号现在是「${now.text}」，${now.code==='signin'?SIGN_IN:'请到 DSH「设置 → 模型」核对'}。`):refusedNoFact()
  }
  if(fact.state==='cancelled')return t('服务商没确认取消前，名额还占着。','The slot stays occupied until the provider confirms cancellation.')
  return t('上次没成功，请看看线路状态再发。','The last request failed. Check route status before resending.')
}
