/** 手写的假视图说清了事实（开没开、为什么停、几点回来、额度剩多少），没有服务才报的状态。这里把事实交给服务自己的
 * statusOf 判定，不另写一套规则；题目自己写了 status 的照用。文字和事实逐字对应，没列出的原因直接报错，不猜。 */
import {createElement,type ComponentProps} from 'react'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import type {SubscriptionActivity,SubscriptionReceipt} from '../../../subscription/bridge-port.ts'
import {EndpointEditor as Editor} from '../../../subscription/client-endpoints.tsx'
import {DEFAULT_REF} from '../../../subscription/client-providers.ts'
import type {LiveEndpointStatus,LiveMeter,LiveStatus,LiveView} from '../../../subscription/contracts.ts'
import * as live from '../../../subscription/client-live.tsx'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {DEFAULT_REGISTRY,isAllowedChannel} from '../../../subscription/channels.ts'
import * as quota from '../../../subscription/client-quota.ts'
import {PAUSED} from '../../../subscription/failures.ts'
import {nearestStatus,statusOf,type LineFacts} from '../../../subscription/lines.ts'

type ServedFields='accounts'|'capacity'|'channels'|'groups'|'projection'|'routeStatus'|'sharePolicy'
export type ViewFixture=Omit<LiveViewExt,ServedFields>&Partial<Pick<LiveViewExt,ServedFields>>

/** 旧题把这些字段留给 served，避免改方案、读数或时钟后沿用旧状态。 */
export function fixtureView(view:ViewFixture):LiveViewExt {
  return live.asLiveView(view)
}

const says=(facts:Partial<LineFacts>,...reasons:string[])=>reasons.map(r=>[r,facts] as const)
/** 停用中（没说几点回来）：时刻写无穷远，下面再去掉。 */
const rest=(restKind:NonNullable<LineFacts['restKind']>)=>({restKind,restUntil:Infinity})
/** 假视图里写过的每一种原因 → 服务当时知道的事实。前半是现在的服务会写的，后半是旧题沿用的代码和旧句子。 */
const WHY:Readonly<Record<string,Partial<LineFacts>>>=Object.fromEntries([
  ...says({paused:'auth'},PAUSED.auth,'401 INVALID_CREDENTIAL','HTTP 401 INVALID_CREDENTIAL','HTTP_401','INVALID_CREDENTIAL','SERVICE_HTTP_401',
    'NOT_CONFIGURED','Key 无效（401）','凭据无效或无权查询额度',PAUSED.auth+'；上游明细：invalid API key','「Ollama 主接入」凭据无效（401），已暂停 10 分钟；请检查 API Key 后点 ↻'),
  ...says({paused:'login'},PAUSED.login),
  ...says({paused:'permission'},PAUSED.permission,
    'HTTP_403','SERVICE_HTTP_403','无权查询额度，请确认账号已开通对应订阅'),
  ...says({paused:'region'},PAUSED.region),
  ...says({paused:'model'},PAUSED.model,
    'HTTP_404','MODEL_NOT_FOUND','MODEL_NOT_CONFIGURED','没有配置 Flash 1214 模型'),
  ...says(rest('rate'),'被限流','429','429 限流','HTTP_429','RATE_LIMITED','rate_limited','触发限流（429），冷却后自动恢复'),
  ...says(rest('fault'),'刚出错','UPSTREAM_FAULT','上游连续出错，已暂停这条线路一段时间，恢复后会自动接着发送排队的请求'),...says(rest('quota'),'额度用完'),
  ...says(rest('billing'),'余额不足','PAYMENT_REQUIRED','「Go」余额不足（402），已暂停 10 分钟'),
  ...says({insufficient:true},'官方余额不足','官方余额不足（402）','OFFICIAL_BALANCE_INSUFFICIENT'),
  ...says({problem:'PROVIDER_REMOVED'},'PROVIDER_REMOVED','供应商已被删除。到设置里重新添加，或换一个接入点。'),
  ...says({problem:'PROVIDER_NOT_CONFIGURED'},'PROVIDER_NOT_CONFIGURED','DSH 中未配置该供应商'),
  ...says({recheck:'reading'},'刚连续出错，仅放 1 个请求试探，成功 1 次即恢复','刚连续出错，正在用 1 个请求试探恢复','刚连续出错，正在用 1 个请求试探，成功 1 次即恢复'),
  ...says({spent:{look:0}},'INSUFFICIENT_INCLUDED_ALLOWANCE','订阅额度不足','套餐额度已用完','套餐余量低于 $1.00 保护线','已到保护线'),
  // 只说这行关着，或只说没读到用量：不是接入点自己的故障。
  ...says({},'接入点已停用','已到上限，本月停用','额度查询超时','用量查询超时','额度读数已过期，派工前会重新查询','无法确认套餐内额度','SERVICE_HTTP_429','SERVICE_HTTP_503',
    '无法连接额度服务，请检查网络或代理后重试','TIMEOUT','ETIMEDOUT','fetch failed','额度读不到','没读到用量','The operation was aborted due to timeout'),
])
function why(e:{reason?:string;route:string;providerRef?:string}):Partial<LineFacts> {
  if(e.reason===undefined)return {}
  const facts=e.reason==='DSH 中没有这个供应商'?missing(e):Object.hasOwn(WHY,e.reason)?WHY[e.reason]:undefined
  if(!facts)throw Error('served.ts：没有列出这个原因：'+e.reason)
  return facts
}
const full=(m:LiveMeter)=>m.windows?.some(w=>w.status!=='ok'||w.percent>=100)===true||m.includedUsd!==undefined&&m.includedUsd<1
/** 读数说的话：真的用完、没读到，还是读到了。 */
function meterFacts(m:LiveMeter|undefined,row:{route:string;providerRef?:string}):Partial<LineFacts> {
  if(!m)return {}
  const facts=why({...row,...m.reason!==undefined?{reason:m.reason}:{}}),spent=facts.spent!==undefined||m.eligible===false&&m.readFailed!==true&&m.reason===undefined&&full(m)
  if(m.quotaUnknown)return {meter:m}
  return {meter:m.reason!==undefined&&!spent?{...m,readFailed:true}:m,...facts,...spent?{spent:{look:0}}:{}}
}
const shown=(m:LiveMeter,now:number):LiveMeter=>
  statusOf({on:true,busy:0,limit:1,metered:true,meter:{...m,readFailed:false}},now).kind==='stale'?{...m,stale:true}:m

/** DSH 里没有这个供应商：线路自带的那个没加过是「没接入」，别的名字是「被删」（和 index.ts routeProfile 一样）。 */
const own=(route:string)=>DEFAULT_REF[route]??route
const missing=(e:{route:string;providerRef?:string}):Partial<LineFacts>=>
  ({problem:(e.providerRef??own(e.route))!==own(e.route)?'PROVIDER_REMOVED':'PROVIDER_NOT_CONFIGURED'})
const judge=(facts:LineFacts,now:number):LiveStatus=>{
  const {until,...s}=statusOf(facts,now)
  return {...s,...until!==undefined&&Number.isFinite(until)?{until}:{}}
}
type Row=LiveEndpointStatus&{reason?:string;checkState?:string}
function lineStatus(e:Row,plan:EndpointPlan|undefined,meter:LiveMeter|undefined,now:number,providers?:Providers):LiveStatus {
  if(e.status)return e.status
  const row=plan?.endpoints.find(x=>x.id===e.id)??e,ref=(row.providerRef??own(e.route)).toLowerCase(),metered=e.route!=='deepseek-api'
  const said=why({...row,...e.reason!==undefined?{reason:e.reason}:{}})
  // 没同意付费的官方余额就是关着（和服务的 #on 一样）。
  const on=row.enabled===true&&e.state!=='disabled'&&(metered||(row as {paidApproved?:boolean}).paidApproved===true)
  const day=plan?.groups.find(g=>g.id===row.group)?.monthlyResetDay
  return judge({on,busy:e.inFlight??0,limit:e.limit,metered,...day?{monthlyResetDay:day}:{},...metered?meterFacts(meter,row):{},...said,
    ...providers&&!providers.some(p=>p.id.toLowerCase()===ref)?missing(row):{},
    ...e.retryAtMs!==undefined?{restUntil:e.retryAtMs,restKind:said.restKind??'rate'}:{},
    ...(e as {retrySource?:'provider'|'router'}).retrySource?{retrySource:(e as {retrySource?:'provider'|'router'}).retrySource}:{}},now)
}
type Providers=ComponentProps<typeof Editor>['providers']
export function servedStatuses(plan:EndpointPlan,statuses:readonly LiveEndpointStatus[],now=Date.now(),
  meterOf:(e:LiveEndpointStatus)=>LiveMeter|undefined=()=>({eligible:true,checkedAt:now}),providers?:Providers):LiveEndpointStatus[] {
  return statuses.map(e=>({...e,status:lineStatus(e,plan,meterOf(e),now,providers)}))
}
/** 只挂管理页的题：状态按方案和 DSH 现有的供应商名单补。 */
export function EndpointEditor(props:ComponentProps<typeof Editor>) {
  const statuses=servedStatuses(props.plan,props.statuses,undefined,undefined,props.providers)
  return createElement(Editor,{...props,statuses})
}
/** 真服务每次都带 projection（index.ts 的面板回应，bridge-port.ts 的 project）。题目只写了回执的，照回执补出来。 */
function recorded(view:ViewFixture):LiveViewExt['projection'] {
  if(view.projection)return view.projection
  const rows=view.receipts.filter(live.isRecord).sort((a,b)=>(b.at??0)-(a.at??0))
  const isSettled=(r:LiveView['receipts'][number]):r is LiveView['receipts'][number]&Pick<SubscriptionReceipt,'state'>=>
    r.state==='ok'||r.state==='refused'||r.state==='unknown'||r.state==='cancelled'
  const lane=(auxiliary:boolean):SubscriptionActivity=>{
    const own=rows.filter(r=>(r.auxiliary===true)===auxiliary),running=own.find(r=>r.state==='pending'||r.state==='running')
    const done=own.find(isSettled)
    const sent=(r:LiveView['receipts'][number])=>({route:r.route,endpointId:r.endpointId,provider:r.provider,model:'',admittedAt:r.at})
    return {...running?{active:sent(running)}:{},...own[0]?{lastDispatch:sent(own[0])}:{},
      ...done?{lastReceipt:{...sent(done),state:done.state,input:done.input,output:done.output}}:{}}
  }
  return {...lane(false),auxiliary:lane(true)}
}
/** 真服务每次都带这几份（lines.ts view()）。题目没写的按方案和各行状态补，以后加一份只改这里。 */
function whole(view:ViewFixture) {
  const {groups,endpoints}=view.endpointPlan,rowOf=(id:string)=>view.endpoints.find(e=>e.id===id)
  const on=endpoints.filter(e=>e.enabled&&rowOf(e.id)?.state!=='disabled'),sum=(ids:readonly {id:string}[],of:(e:LiveEndpointStatus)=>number)=>
    ids.reduce((n,{id})=>n+(rowOf(id)?of(rowOf(id)!):0),0)
  const totalLimit=sum(on,e=>e.limit)
  return {
    ...view,
    channels:view.channels??[...new Set(endpoints.map(e=>e.route))].flatMap(id=>{
      const c=DEFAULT_REGISTRY.get(id),own=endpoints.filter(e=>e.route===id)
      return c&&isAllowedChannel(c)?[{id,name:c.name,shortName:c.shortName,billing:c.billing,quota:c.quota,enabled:own.some(e=>e.enabled),
        limit:sum(own,e=>e.limit)||c.defaultLimit,limitSource:c.limitSource,defaultProvider:c.defaultProvider}]:[]
    }),
    capacity:view.capacity??{totalLimit,totalEffectiveLimit:totalLimit,totalInFlight:sum(endpoints,e=>e.inFlight)},
    accounts:view.accounts??[],
    groups:groups.map(g=>view.groups?.find(x=>x.id===g.id)??({id:g.id,route:g.route,label:g.label,limit:g.limit,limitSource:'default',limitMode:'auto',
      inFlight:rowOf(endpoints.find(e=>e.group===g.id)?.id??'')?.groupInFlight??0})),
  } satisfies ViewFixture
}
export function served(given:ViewFixture,now=Date.now()):LiveViewExt {
  const view=whole(given)
  const meterOf=(e:{route:string;group:string})=>
    view.accounts?.find(a=>a.group===e.group)?.meter??(view.accounts?.length?undefined:view.meters[e.route])
  const endpoints=servedStatuses(view.endpointPlan,view.endpoints,now,meterOf,view.providers)
  const of=(own:readonly LiveEndpointStatus[],busy=0):LiveStatus|undefined=>
    own.length?nearestStatus(own.map(e=>e.status!),busy>0||own.some(e=>e.inFlight>0)):undefined
  const routes=[...new Set(endpoints.map(e=>e.route))]
  return {...view,endpoints,
    projection:recorded(view),
    sharePolicy:view.sharePolicy??{mode:'balance',weights:{},order:[],counts:{}},
    meters:Object.fromEntries(Object.entries(view.meters).map(([r,m])=>[r,m&&shown(m,now)])),
    routeStatus:view.routeStatus??Object.fromEntries(routes.map(r=>[r,of(endpoints.filter(e=>e.route===r))])),
    accounts:view.accounts.map(a=>({...a,...a.meter?{meter:shown(a.meter,now)}:{},
      status:a.status??of(endpoints.filter(e=>e.group===a.group),a.inFlight)
        ??judge({on:true,busy:a.inFlight,limit:a.limit,metered:true,...meterFacts(a.meter,a)},now)})),
  }
}

/** 直接调面板函数的题：先把视图补上状态再传进去，时刻用题目传的那个。 */
const isView=(x:unknown):x is ViewFixture=>live.isRecord(x)&&live.isRecord(x.endpointPlan)&&Array.isArray(x.endpoints)
const auto=<A extends unknown[],R>(f:(...a:A)=>R)=>(...a:A):R=>{
  const now=a.findLast((x):x is number=>typeof x==='number'&&x>1e12)
  return f(...a.map(x=>isView(x)?served(x,now):live.isRecord(x)&&isView(x.view)?{...x,view:served(x.view,x.now as number|undefined??now)}:x) as A)
}
export const diagnoseRouteMeter=auto(live.diagnoseRouteMeter),accountsOf=auto(live.accountsOf),capacityOf=auto(live.capacityOf),
  accountsStatus=auto(live.accountsStatus),pickStatus=auto(live.pickStatus),statusLine=auto(live.statusLine),routeIssue=auto(live.routeIssue),
  activePickIssue=auto(live.activePickIssue),receiptHint=auto(live.receiptHint),formatWaitingText=auto(live.formatWaitingText),
  isWaitingFault=auto(live.isWaitingFault),remainSummary=auto(live.remainSummary),remainMeters=auto(live.remainMeters),sessionFacts=auto(live.sessionFacts)
export const quotaLines=auto(quota.quotaLines),officialRow=auto(quota.officialRow),accountStatus=auto(quota.accountStatus)
