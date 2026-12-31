/** Pure client helpers, naming, wait text, error text, formatters and quota-window helpers.
 * Leaf layer under client-live-sections.tsx and client-live.tsx (strictly acyclic DAG). */
import type {SubscriptionProjection,SubscriptionWait} from './bridge-port.ts'
import type {LiveCommand,LiveGroupSpeed,LiveMeter,LivePick,LiveRoute,LiveStatus,LiveStatusKind,LiveView,LiveWaitDetail,LimitMode} from './contracts.ts'
export type {DifferenceItem,LiveAccountMeter,LiveAutoNext,LiveCapacityHint,LiveGroupCache,LiveGroupSpeed,LiveGroupStatus,LiveIdleReason,LiveKeepAwake,LiveKeepAwakeState,LiveSharePolicy,EndpointCheckState,LiveChannelInfo,LimitMode,ShareMode} from './contracts.ts'
import {
  CORE_LIVE_ROUTES,DEFAULT_REGISTRY,OFFICIAL_BALANCE_ROUTE,channelDisplayName,channelShortName,
  isAllowedChannel,isLiveRouteId,isOfficialBalanceRoute,type LimitSource,
} from './channels.ts'
export type {DiscoveredChannel,LimitSource} from './channels.ts'
export {OFFICIAL_BALANCE_ROUTE,QUOTA_UNKNOWN,QUOTA_UNKNOWN_TEXT,isOfficialBalanceRoute} from './channels.ts'
import {BASELINE_ROUTES,ROUTE_LABELS,ROUTE_SHORT_LABELS} from './profiles/builtin.ts'
import type {Tone} from './client-ui.tsx'
import {UNKNOWN_BACK,WORDS,backAt,backTime,clock,dayClock,statusHealth,type HealthCode} from './client-health.ts'
export {clock,recoverTime} from './client-health.ts'
import {hideSecrets,keyStub} from './secret-shape.ts'
import {isEn,t,tr} from './client-i18n.ts'

export type Endpoint=LiveView['endpoints'][number]
export type Receipt=LiveView['receipts'][number]
/** Recorded by the Host when a main subscription request is admitted, never derived here. */
export type RouteReason=NonNullable<Receipt['routeReason']>
export type LiveReceiptExt=Receipt
/** Read-only queue position for a waiting session (kept outside SubscriptionWait). */
export type SubscriptionWaitDetail=LiveWaitDetail
export type LiveViewExt=LiveView&{
  projection:Pick<SubscriptionProjection,'active'|'lastDispatch'|'lastReceipt'|'auxiliary'|'waiting'>&{
    waitDetail?:SubscriptionWaitDetail
  }
  /** The Host's own version (asLiveView). */
  runtimeVersion?:string
  updates?:import('./update-contract.ts').UpdateView
}
export type Channel=(command:LiveCommand)=>Promise<LiveViewExt>

export const ROUTE_NAME:Readonly<Record<string,string>>={
  ...ROUTE_LABELS,get [OFFICIAL_BALANCE_ROUTE](){return t(ROUTE_LABELS[OFFICIAL_BALANCE_ROUTE],'DeepSeek Official Balance')},
}
export const PICK_SHORT:Readonly<Record<string,string>>={
  get auto(){return t('自动','Auto')},...ROUTE_SHORT_LABELS,get [OFFICIAL_BALANCE_ROUTE](){return t(ROUTE_SHORT_LABELS[OFFICIAL_BALANCE_ROUTE],'Official')},
}
/** Same name the native model menu shows (flash-model.ts LIVE_MODEL_NAME); never the provider id. */
export const LIVE_MODEL_NAME='Flash 1214 · 智能订阅'
/** Visible refresh button name + location, used wherever guidance points at the header refresh icon. */
export const REFRESH_HINT='点右上角「刷新用量」'
/** Both read out for 「自动」 when only the balance can take the next message. */
export const PAYS_NEXT={get tag(){return t('可能用官方余额扣费','May charge your official balance')},tone:'warn'} as const

export const isRecord=(value:unknown):value is Record<string,unknown>=>
  typeof value==='object'&&value!==null&&!Array.isArray(value)
export const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)
export const nonnegative=(value:unknown):value is number=>finite(value)&&value>=0
export const isLiveRoute=(route:unknown):route is LiveRoute=>isLiveRouteId(route)
/** A route id fit to be named on its own, without a channel that says what it is. */
export const plainRoute=(route:unknown):route is LiveRoute=>isLiveRouteId(route)&&!/^(?:bearer|token|secret|password)/i.test(route)

const channelLabel=(id:string,field:'name'|'shortName',table:Readonly<Record<string,string>>,fallback:(id:LiveRoute)=>string,view?:LiveViewExt):string=>{
  const label=view?.channels.find(c=>c.id===id)?.[field]||(table[id]??(isLiveRouteId(id)?fallback(id):id))
  if(isOfficialBalanceRoute(id)){
    if(label===ROUTE_LABELS[id])return ROUTE_NAME[id]
    if(label===ROUTE_SHORT_LABELS[id])return PICK_SHORT[id]
  }
  return label
}

export const routeName=(route:unknown,view?:LiveViewExt):string=>
  typeof route==='string'&&route?channelLabel(route,'name',ROUTE_NAME,channelDisplayName,view):''

export const pickName=(pick:LivePick,view?:LiveViewExt):string=>pick==='auto'?PICK_SHORT.auto:routeName(pick,view)

export const pickShort=(pick:LivePick,view?:LiveViewExt):string=>
  pick==='auto'?PICK_SHORT.auto:channelLabel(pick,'shortName',PICK_SHORT,channelShortName,view)

/** The shown state is an old one: the connection to the Host is gone. */
export function cutOffText(viewAt:number):string {
  const at=clock(viewAt,true)
  if(isEn())return at?'Disconnected. Showing status as of '+at:'Disconnected. Showing the last known status.'
  return '连接中断，显示'+(at?' '+at+' ':'上次')+'的状态'
}

export const isOfficialInsufficient=(view:LiveViewExt):boolean=>
  view.endpoints.some(e=>e.route===OFFICIAL_BALANCE_ROUTE&&e.status?.kind==='balance')

/** The amount of DeepSeek's official balance from `GET /user/balance`; undefined when unreadable/absent. */
export function formatOfficialBalance(meter:Pick<LiveMeter,'balanceCny'|'balanceUsd'>|undefined):string|undefined {
  const cny=nonnegative(meter?.balanceCny)?meter.balanceCny:undefined
  const usdVal=nonnegative(meter?.balanceUsd)?meter.balanceUsd:undefined
  const parts:string[]=[]
  if(cny!==undefined&&(cny>0||!usdVal))parts.push('¥'+cny.toFixed(2))
  if(usdVal!==undefined&&(usdVal>0||!parts.length))parts.push('$'+usdVal.toFixed(2))
  return parts.join(' · ')||undefined
}

/** A plan that can also bill is no 'subscription' to the service until its account is confirmed and freshly read. It stays
 * the user's plan all the same, and its card says what it waits for. Plans that nothing can ever prove are left out. */
const waitsForProof=(c:LiveViewExt['channels'][number]):boolean=>
  c.billing==='unknown'&&c.enabled&&(c.overageConsent!==undefined||c.quota!=='none')

/** Whether `route` is DeepSeek official balance (or another non-subscription route). */
export function isPaygRoute(view:LiveViewExt|undefined,route:string):boolean {
  if(isOfficialBalanceRoute(route))return true
  const c=view?.channels.find(ch=>ch.id===route)
  return c!==undefined&&c.billing!=='subscription'&&!waitsForProof(c)
}

/** Active routes on the main panel: core subscription routes first, then other subscription routes,
 * plus DeepSeek 官方余额 when enabled, stopped for 402 insufficient balance, or picked.
 * Third-party non-subscription routes are never listed. */
export function routesOf(view:LiveViewExt):LiveRoute[] {
  const routes=new Set(CORE_LIVE_ROUTES)
  const officialEnabled=view.channels.some(c=>c.id===OFFICIAL_BALANCE_ROUTE&&c.enabled)
    ||view.endpointPlan.endpoints.some(e=>e.route===OFFICIAL_BALANCE_ROUTE&&e.enabled===true&&e.paidApproved!==false)
  const showOfficial=officialEnabled||isOfficialInsufficient(view)||view.pick===OFFICIAL_BALANCE_ROUTE
  const add=(r:unknown)=>{
    if(!isLiveRouteId(r)||routes.has(r))return
    const ch=view.channels.find(c=>c.id===r),reg=DEFAULT_REGISTRY.get(r)
    const ok=isOfficialBalanceRoute(r)?showOfficial:(ch?ch.billing==='subscription'||waitsForProof(ch):isAllowedChannel(reg)&&reg?.billing==='subscription')
    if(ok)routes.add(r)
  }
  for(const r of [
    ...view.channels.map(c=>c.id),...view.endpointPlan.endpoints.map(e=>e.route),
    ...view.endpointPlan.groups.map(g=>g.route),...Object.keys(view.meters),view.pick,
  ])add(r)
  return [...routes]
}

const COMES_BACK:ReadonlySet<LiveStatusKind|undefined>=new Set<LiveStatusKind>(['rate','fault','quota','floor','balance'])
const WAITS_FOR_READING:ReadonlySet<LiveStatusKind|undefined>=new Set<LiveStatusKind>(['ok','running','full','unread','stale'])
/** What the user's pick means right now, by the router's own rule (choose.ts able). `only`: one of its accounts takes the
 * message, or will once it is back, and no other line does. `out`: none can, so other subscriptions answer until that is
 * fixed. `first`: it goes first, but its quota has to be read before it is used, and others may answer meanwhile. */
export function pickHold(view:Pick<LiveViewExt,'pick'|'endpoints'|'channels'>):'only'|'first'|'out' {
  const rows=view.endpoints.filter(e=>e.route===view.pick)
  const unproven=view.channels.find(c=>c.id===view.pick)?.billing==='unknown'
  const resting=(e:Endpoint)=>e.state==='cooldown'&&COMES_BACK.has(e.status?.kind)
  if(rows.some(e=>e.state==='ready'||e.state==='full'||e.status?.reading===true||resting(e)&&!unproven))return 'only'
  return rows.some(e=>resting(e)||e.state==='cooldown'&&WAITS_FOR_READING.has(e.status?.kind))?'first':'out'
}

/** The official balance is Flash 1214's alone. */
export const picksOf=(view:LiveViewExt):LivePick[]=>['auto',...routesOf(view).filter(r=>!view.model||!isOfficialBalanceRoute(r))]

// ── Host snapshot ────────────────────────────────────────────────────────────────────────────────

declare const __HB_VERSION__:string
export const UPDATED='Smart Flash 刚更新过，请重开 DSH'
export class OtherVersion extends Error {}

/** Host and panel come in one package, so the Host's view is taken as it is. After an update one of the two can still be
 * the old one until DSH restarts: then nothing of it is shown. */
export function asLiveView(value:unknown):LiveViewExt {
  if((value as LiveViewExt|null)?.runtimeVersion!==(typeof __HB_VERSION__==='string'?__HB_VERSION__:undefined))throw new OtherVersion(t(UPDATED,'Smart Flash was updated. Restart DSH.'))
  return value as LiveViewExt
}

/** The first moment after `at` when the same view reads differently: the next minute, or a rest, a quota reset or a
 * double-price spell ending. */
function readsSameUntil(view:LiveViewExt,at:number):number {
  const meters=[...Object.values(view.meters),...view.accounts.map(a=>a.meter)]
  const ends=[
    ...Object.values(view.routeStatus).map(s=>s?.until),...view.accounts.map(a=>a.status?.until),
    ...view.endpoints.flatMap(e=>[e.status?.until,e.retryAtMs]),...view.groups.map(g=>g.retryAtMs),
    ...view.channels.map(c=>c.peakEndsAt),...meters.flatMap(m=>m?.windows?.map(w=>Date.parse(w.resetsAt??''))??[]),
    // A balance with no windows (Ollama) starts again at its own `resetsAt`.
    ...meters.map(m=>Date.parse(m?.resetsAt??'')),
  ]
  return Math.min((Math.floor(at/60_000)+1)*60_000,...ends.filter((t):t is number=>finite(t)&&t>at))
}

/** Whether `next` draws exactly what `shown`, read at `from`, already draws, so the tree can stay as it is. An equal
 * revision is not enough: it counts the router's changes only, and the Host adds the switches, models, differences,
 * this session's model and its requests to the view outside that count. So everything is compared, and a setting that
 * just came back changed is never taken for old news. A running wait counts seconds and is always drawn again. */
export function sameAnswer(shown:LiveViewExt,next:LiveViewExt,from:number,now:number):boolean {
  return shown.revision!==undefined&&next.revision===shown.revision&&next.projection.waiting===undefined
    &&now>=from&&now<readsSameUntil(shown,from)&&JSON.stringify(next)===JSON.stringify(shown)
}

/** In the order the panel lists them. */
const WAIT_CAUSE:readonly HealthCode[]=['rate','fault','quota','balance']
function waitCauses(waiting:SubscriptionWait,view:LiveViewExt,withPayg:boolean,now?:number) {
  const codes=new Set<HealthCode>()
  let next:LiveStatus|undefined
  for(const {route,status} of view.endpoints){
    if(waiting.route?route!==waiting.route:!withPayg&&isPaygRoute(view,route))continue
    const code=statusHealth(status).code
    if(!WAIT_CAUSE.includes(code))continue
    codes.add(code)
    if(now!==undefined&&finite(status?.until)&&status.until>now&&status.until<(next?.until??Infinity))next=status
  }
  return {causes:WAIT_CAUSE.filter(c=>codes.has(c)),next}
}

/** True when a `rate_limited` queue wait is actually caused by upstream/stream faults alone (503/drop), not 429. */
export const isWaitingFault=(waiting:SubscriptionWait,view:LiveViewExt,withPayg=false):boolean=>
  waiting.reason==='rate_limited'&&waitCauses(waiting,view,withPayg).causes.join()==='fault'

/** Line and account, once when they have the same name. */
export const accountName=(line:string,endpointId:string,label:string|undefined):string=>{
  return !label||label===endpointId||label===line?line:line+' · '+label
}

/** An account in a list of several lines: its line first, and its own name unless that is a default one. */
export const lineAccount=(a:{id:string;route:string;group:string;label:string},view?:LiveViewExt):string=>{
  const line=routeName(a.route,view)
  return isUnnamed(a.label,a)||isDefaultEndpoint(a.label,a)?line:accountName(line,a.id,a.label)
}

/** A length of time: seconds (to 0.1) up to two minutes, then two units at most. `exact` is false when rounded. */
export function lengthOf(ms:number):{text:string;exact:boolean} {
  if(ms<=120_000){
    const shown=Math.max(1,Math.round(ms/100))*100
    return {text:shown/1000+t(' 秒',' s'),exact:shown===ms}
  }
  const [big,bigName,small,smallName]=Math.round(ms/1000)<3_600?[60_000,t('分钟','min'),1_000,t('秒','s')] as const
    :Math.round(ms/60_000)<1_440?[3_600_000,t('小时','h'),60_000,t('分钟','min')] as const
    :[86_400_000,t('天','d'),3_600_000,t('小时','h')] as const
  const shown=Math.round(ms/small)*small,rest=(shown%big)/small
  return {text:Math.floor(shown/big)+' '+bigName+(rest?' '+rest+' '+smallName:''),exact:shown===ms}
}

/** A message that waits for a quota moves to a new account by itself, unless the chat is tied to one line or another model. */
export const anotherAccountHelps=(waiting:SubscriptionWait,view:LiveViewExt,sessionOnly=false):boolean=>
  !sessionOnly&&waiting.reason==='quota_reset'&&view.pick==='auto'&&!view.model&&!view.endpointsLocked

/** A quota reset can release an exhausted account, but it cannot fix an unrelated billing issue. */
function quotaHoldText(detail:SubscriptionWaitDetail|undefined,back:string|undefined):string|undefined {
  const h=detail?.quotaHolds
  if(!h)return
  const parts=[
    h.billing&&t('计费待核对。请核对服务商的套餐和超额计费设置，再刷新用量','Check billing. Check your plan and overage settings with the provider, then refresh usage'),
    h.unread&&(h.billing?t('另有账号还没读到用量','Usage is not yet available for another account'):t('还没读到用量','Usage is not yet available')),
    h.exhausted&&(t('另有账号额度用完','Another account has used up its quota')+(back?t('，',', ')+back:'')),
  ]
  return parts.filter(Boolean).join(t('。','. '))
}

/** The line above the composer while a message waits for a quota. DSH itself only shows that it is still working. */
export function quotaWaitText(waiting:SubscriptionWait|undefined,view:LiveViewExt,now:number,sessionOnly=false):string|undefined {
  if(waiting?.reason!=='quota_reset')return undefined
  const back=waiting.until!==undefined&&waiting.until>now?backAt(waiting.until,now):undefined
  const hold=quotaHoldText(view.projection?.waitDetail,back)
  if(hold)return hold+t('。消息还在排队，不用重发。','. Your message is still queued. No need to resend.')
  return (isEn()?`Quota used up. ${back??'Recovery time unknown'}. This message then goes on by itself.`:`额度用完，${back??UNKNOWN_BACK}，到时这条自己接着答。`)
    +(anotherAccountHelps(waiting,view,sessionOnly)?t('点 ⚡ 加一个别家账号，现在就能接着答。',' To go on now, click ⚡ and add an account from another provider.'):'')
}

/** What is said about a queued wait, for the panel and the trigger's accessible name. The Host sends facts only. */
export function formatWaitingText(waiting:SubscriptionWait,detail:SubscriptionWaitDetail|undefined,view:LiveViewExt,now:number,sessionOnly=false):string {
  if(detail?.keyWait&&detail.paysFrom!==undefined){
    const at=clock(detail.paysFrom,true),rate=waiting.reason==='rate_limited'
    const why=rate?t(`订阅被限流，预计 ${at} 重试`,`Subscription rate limit reached. We’ll retry around ${at}`):t(`正在等订阅空位，最迟等到 ${at}`,`Waiting until ${at} for a subscription slot`)
    return t(`正在排队，不用重发。${why}。如果订阅仍不可用，可能改用官方余额扣费。不想等可点「停止生成」。`,`Queued. No need to resend. ${why}. If no subscription is available, this may charge your official balance. To cancel, click “Stop generating”.`)
  }
  const first=detail?.waitsFor
  const home=first&&first.until>now?view.endpoints.find(e=>e.id===first.endpointId):undefined
  const pays=detail?.paysFrom,paysNow=pays===0&&!first
  const paygRoute=waiting.route!==undefined&&isPaygRoute(view,waiting.route)
  const target=home?t('原账号 ','Original account ')+accountName(routeName(home.route,view),home.id,safeRawText(home.label,48))+' '
    :waiting.route?(isOfficialBalanceRoute(waiting.route)?t('官方余额这条线路','Official balance'):routeName(waiting.route,view)+' '):undefined
  const until=first?.until??(pays&&pays>0?pays:undefined)
  const cost=isEn()
    ?until!==undefined&&until>now
      ?(pays===undefined?'':'Charges may apply. ')+`If no slot opens by ${clock(until,true)}, `
        +(!first?'your official balance will be used':'another available subscription will be used'+(pays===undefined?'':', or your official balance if all are busy'))
      :paygRoute&&paysNow?'Your official balance will be charged when the request is sent'
      :paysNow?'Charges may apply. Your official balance will be used '+(waiting.reason==='rate_limited'?'if it recovers first'
        :waiting.reason==='quota_check'?'if the quota check finds no available subscription slots':'if a slot opens there first'):undefined
    :until!==undefined&&until>now
      ?(pays===undefined?'':'可能扣费：')+`到 ${clock(until,true)} 还没空位，就`
        +(!first?'用官方余额':'换有空位的订阅'+(pays===undefined?'':'，都没有就用官方余额'))
      :paygRoute&&paysNow?'会扣费：发出后从官方余额扣'
      :paysNow?'可能扣费：'+(waiting.reason==='rate_limited'?'官方余额先恢复就用它'
        :waiting.reason==='quota_check'?'查完订阅没空位，就用官方余额':'官方余额先有空位就用它'):undefined
  const meta:string[]=[]
  const waited=now>=waiting.since?t('已等 ','waited ')+lengthOf(Math.max(1,Math.round((now-waiting.since)/1000))*1000).text:undefined
  let why:string
  if(waiting.reason==='quota_reset'){
    const back=waiting.until!==undefined&&waiting.until>now?backAt(waiting.until,now):undefined
    why=quotaHoldText(detail,back)??(isEn()?`${target?.trim()??'Subscription'} quota exhausted. ${back??'Recovery time unknown'}`
      :`${target??'订阅'}${WORDS.quota.word}，${back??UNKNOWN_BACK}`)
  }else if(waiting.reason==='rate_limited'){
    const {causes,next}=waitCauses(waiting,view,paysNow,now)
    const who=target??(paysNow?t('订阅和官方余额都','Subscriptions and official balance'):t('订阅','Subscriptions'))
    why=isEn()?who.trim()+' · '+(causes.length?causes.map(c=>WORDS[c].word).join(', '):WORDS.rate.word)
      :who+(causes.length>1?'暂时用不了：'+causes.map(c=>WORDS[c].word).join('、'):WORDS[causes[0]??'rate'].word)
    if(next)meta.push(backTime(next,now)!)
  }else if(waiting.reason==='quota_check')why=isEn()?'Checking quota for '+(target?.trim()??'subscriptions')
    :`正在查${target?(home?'':' ')+target+'的':'订阅'}额度`
  else{
    why=isEn()?detail?.reserved?'The last subscription slot is reserved for your chat':target?target.trim()+' is full':'All subscription slots are busy'
      :detail?.reserved?'最后 1 个订阅名额留给你的对话':target?target+'已满':'订阅都满了'
    if(detail?.position!==undefined&&detail.position>=1)meta.push(t(`排第 ${detail.position} 位`,`queue position ${detail.position}`))
  }
  if(waited)meta.push(waited)
  const other=view.pick!=='auto'&&waiting.route!==undefined&&view.endpoints.some(e=>e.state==='ready'&&!isPaygRoute(view,e.route)&&e.route!==waiting.route)
  const more=!detail?.quotaHolds&&anotherAccountHelps(waiting,view,sessionOnly)?t('加一个别家账号，这条会自己接着答','Add an account from another provider and this message goes on by itself'):undefined
  const stop=waiting.reason==='quota_reset'||waiting.reason==='rate_limited'?other?t('不想等可换线路，或点「停止生成」','To stop waiting, switch routes or click “Stop generating”'):t('不想等可点「停止生成」','To stop waiting, click “Stop generating”'):undefined
  if(isEn())return ['Queued. No need to resend',why+(meta.length?` (${meta.join(', ')})`:''),waiting.reason==='quota_reset'?undefined:cost,
    detail?.paidOnce?'Your official balance was already charged for this step. You won’t be charged again':undefined,more,stop].filter(Boolean).join('. ')+'.'
  return ['正在排队，不用重发',why+(meta.length?`（${meta.join('，')}）`:''),waiting.reason==='quota_reset'?undefined:cost,
    detail?.paidOnce?'这一步已经用过一次官方余额，不会再扣':undefined,more,stop].filter(Boolean).join('。')
}

type GroupSource={route:string;group?:string;id?:string}
/** Only the seeded main groups have a system label. Aliases may match any dictionary entry. */
export function isUnnamed(label:string,source?:GroupSource):boolean {
  if(!source||(source.group??source.id)!==source.route+'-main')return false
  return isOfficialBalanceRoute(source.route)?label==='默认账号'
    :BASELINE_ROUTES.some(r=>r===source.route)&&(label==='默认额度组'||label==='默认账号')
}
export function displayGroupLabel(label:string,source?:GroupSource):string {
  return isUnnamed(label,source)?t('默认账号','Default account'):label
}
export function isDefaultEndpoint(label:string,source:{route:string;id:string}):boolean {
  if(source.id!==source.route+'-1')return false
  return isOfficialBalanceRoute(source.route)?label===ROUTE_LABELS[source.route]
    :BASELINE_ROUTES.some(r=>r===source.route)&&label==='接入点 1'
}
/** An account named outside its own line's block: the line's name stands in for a default label, and leads one that another line uses too. */
export function accountShort(view:LiveViewExt,a:GroupSource&{label:string}):string {
  const line=routeName(a.route,view)
  if(!a.label||isUnnamed(a.label,a))return line
  return view.accounts?.some(x=>x.route!==a.route&&displayGroupLabel(x.label,x)===a.label)?line+' '+a.label:a.label
}

const SHORT_WINDOWS=new Map([
  ['4 小时','4h'],['4 hours','4h'],['5 小时','5h'],['5 hours','5h'],['会话','Session'],
  ['7 天','7d'],['7 days','7d'],
  ['今日','Day'],['Today','Day'],['本周','Week'],['This week','Week'],
  ['本月','Month'],['This month','Month'],['套餐','Plan'],['套餐周期','Period'],['Plan period','Period'],
])
export const shortWindow=(name:string)=>isEn()?SHORT_WINDOWS.get(name)??tr(name):name

export const limitSummaryText=(limit:number,mode:LimitMode):string=>
  isEn()?`Up to ${limit} concurrent ${limit===1?'request':'requests'} · ${mode==='auto'?'Auto':'Fixed'}`:`最多同时 ${limit} 条 · ${mode==='auto'?'自动调整':'固定'}`

const LIMIT_SOURCE:Readonly<Record<LimitSource,()=>string>>={
  official:()=>t('官方','Official'),learned:()=>t('按使用情况调的','Based on usage'),user:()=>t('手动固定','Manually set'),default:()=>t('默认值','Default'),
}
export const limitSourceText=(source:LimitSource):string=>(Object.hasOwn(LIMIT_SOURCE,source)?LIMIT_SOURCE[source]:LIMIT_SOURCE.default)()

export type Trouble={zh:string;text:string;next?:string|undefined;tone?:'bad'}
const trouble=(zh:string,en:string,next?:()=>string,tone?:'bad'):Trouble=>({
  zh,get text(){return t(zh,en)},get next(){return next?.()},...tone?{tone}:{},
})
const here=()=>t('请在本机的 DSH 里打开这个会话，再点「重试」。','Open this chat in DSH on this device, then click Retry.')
const reopen=()=>t('请重新打开这个会话，再点「重试」。','Reopen this chat, then click Retry.')
const OFF=trouble('智能订阅没有启用','Smart Subscription is disabled',
  ()=>t('请到 DSH「插件」启用 Smart Flash，再点「重试」。','Enable Smart Flash under Plugins in DSH, then click Retry.'),'bad')
export const TROUBLE:Readonly<Record<string,Trouble>>={
  'smart-flash/local-owner-required':trouble('线路状态只能在本机的 DSH 里看','Route status is only available in DSH on this device',here),
  'smart-flash/session-unavailable':trouble('这个会话没有打开','This chat isn’t open',reopen),
  'smart-flash/no-session':trouble('请先打开会话','Open a chat first',reopen),
  'smart-flash/invalid-snapshot':trouble('没能读出线路状态','Could not read route status'),
  SMART_FLASH_SUBSCRIPTION_UNAVAILABLE:OFF,
  'gateway/cancelled':trouble('操作已取消','Operation canceled'),
  'no local connection':trouble('没连上本机的 DSH','Could not connect to DSH on this device',here),
  'not mounted':OFF,
}
export const troubleFor=(message:string)=>Object.values(TROUBLE).find(item=>item.zh===message||item.text===message
  ||isEn()&&item.text.replace(/’/g,"'")===message.replace(/’/g,"'").replace(/^Please open /,'Open '))

const SIM_OR_PATH=/simulat|模拟|mock|https?:|[A-Za-z]:\\Users\\|\/Users\/|\/home\//i

/** A short, single line that names no simulation, URL, user path or credential; otherwise undefined. */
export function safeRawText(text:unknown,max=200):string|undefined {
  if(typeof text!=='string')return undefined
  const line=text.replace(/\s+/g,' ').trim()
  if(!line||line.length>max||SIM_OR_PATH.test(line)||keyStub(line)||hideSecrets(line)!==line)return undefined
  return line
}

export function safeText(text:unknown,max=200):string|undefined {
  const raw=safeRawText(text,max)
  return raw&&tr(raw)
}

export function rawErrorText(error:unknown,fallback:string):string {
  // Callers compare UPDATED to detect a version mismatch before translating the banner.
  if(error instanceof OtherVersion)return UPDATED
  const code=(error as {code?:unknown}|null|undefined)?.code
  if(typeof code==='string'&&TROUBLE[code])return TROUBLE[code].zh
  const message=error instanceof Error?error.message:typeof error==='string'?error:''
  if(/local DSH connection/i.test(message))return TROUBLE['no local connection']!.zh
  if(/remote is not mounted/i.test(message)||/SMART_FLASH_SUBSCRIPTION_UNAVAILABLE/.test(message))return TROUBLE['not mounted']!.zh
  return safeRawText(message)??fallback
}

export const showError=(raw:string):string=>raw===UPDATED?raw:troubleFor(raw)?.text??tr(raw)
export const errorText=(cause:unknown,fallback:string):string=>showError(rawErrorText(cause,fallback))

// ── Text & formatters ────────────────────────────────────────────────────────────────────────────

export const tokens=(value:unknown):string|undefined=>nonnegative(value)?Math.round(value).toLocaleString(t('zh-CN','en-US')):undefined

/** token 那一段，例如「输入 14,200（缓存 96%）· 输出 860」；两个都没报时写「没收到用量」。 */
export function tokenLine(input?:number,output?:number,cacheRead?:number):string {
  const i=tokens(input),o=tokens(output)
  if(i===undefined&&o===undefined)return t('没收到用量','No usage reported')
  const share=finite(input)&&input>0&&nonnegative(cacheRead)?Math.floor(Math.min(cacheRead,input)/input*100):undefined
  if(isEn())return 'Input '+(i??'—')+(share===undefined?'':' ('+share+'% cached)')+' · Output '+(o??'—')
  return '输入 '+(i??'—')+(share===undefined?' · 输出 ':'（缓存 '+share+'%）· 输出 ')+(o??'—')
}

export const usd=(value:unknown):string|undefined=>nonnegative(value)?'$'+value.toFixed(2):undefined

export function resetTime(untilMs:unknown,now=Date.now()):string|undefined {
  if(!finite(untilMs)||untilMs<=0)return undefined
  const diff=untilMs-now
  if(diff<=0)return t('已到重置时间','Reset time reached')
  const displayMs=diff<60_000&&clock(untilMs)===clock(now)?Math.ceil(untilMs/60_000)*60_000:untilMs
  const at=diff<=24*3_600_000?clock(displayMs):dayClock(displayMs,now)
  return at&&t(at+' 重置',(diff<=24*3_600_000?'Resets at ':'Resets on ')+at)
}

const windowReset=(at:number,now:number)=>at<=now?t('已到重置时间','Reset time reached'):resetTime(at,now)
export const untilReset=(iso:unknown,now=Date.now()):string|undefined=>typeof iso==='string'?windowReset(Date.parse(iso),now):undefined

/** Which route is faster right now (display-only). 每家看中间那个账号，和挑账号的规矩（choose.ts quickOf）一个量法，两处说的才一致。 */
export function autoSpeedInfo(view:LiveViewExt):{note?:string} {
  const byRoute=new Map<string,LiveGroupSpeed[]>()
  for(const {id,route,speed} of view.groups){
    if(!isLiveRouteId(route)||isPaygRoute(view,route)||!speed?.ready)continue
    const eps=view.endpoints.filter(e=>e.group===id)
    if(eps.length>0&&eps.every(e=>e.state==='disabled'))continue
    byRoute.set(route,[...byRoute.get(route)??[],speed])
  }
  const quicker=(a:LiveGroupSpeed,b:LiveGroupSpeed)=>a.estMs-b.estMs
  const [first,second]=[...byRoute].map(([route,all]):[string,LiveGroupSpeed]=>[route,all.sort(quicker)[(all.length-1)>>1]!]).sort((a,b)=>quicker(a[1],b[1]))
  if(!second)return {}
  const [route,best]=first
  const similar=second[1].estMs/best.estMs<=1.25||second[1].estMs-best.estMs<=600
  if(similar)return {note:t('各线路速度相近','Routes are about equally fast')}
  const name=pickShort(route,view),seconds=(best.ttftMs/1000).toFixed(1)
  return {note:t(name+' 更快（'+seconds+' 秒开始回答）',`${name} is faster (first token in ${seconds} s)`)}
}

const STATE:Record<string,()=>string>={
  ok:()=>t('已完成','Completed'),refused:()=>t('被拒绝','Rejected'),unknown:()=>t('结果未知','Outcome unknown'),
  cancelled:()=>t('已取消','Canceled'),unsent:()=>t('未发出','Not sent'),pending:()=>t('在跑','Running'),
  running:()=>t('在跑','Running'),error:()=>t('失败','Failed'),failed:()=>t('失败','Failed'),
}
export const stateText=(state:unknown):string=>typeof state==='string'&&Object.hasOwn(STATE,state)?STATE[state]():t('状态未知','Unknown status')
const STATE_TONE:Readonly<Record<string,'ok'|'busy'|'mute'>>={ok:'ok',pending:'busy',running:'busy',unsent:'mute',cancelled:'mute'}
export const stateTone=(state:unknown):'ok'|'busy'|'mute'|'warn'=>
  (typeof state==='string'&&Object.hasOwn(STATE_TONE,state)&&STATE_TONE[state])||'warn'

// ── Meter windows & remaining math ───────────────────────────────────────────────────────────────

export type WindowRow={
  key:string;name:string;percent?:number;remaining?:number;reset?:string;resetAt?:number
  expired:boolean;limited:boolean;status?:string
}
/** What the panel calls a quota window, in the order it lists them. */
export const WINDOW={
  get fourHours(){return t('4 小时','4 hours')},get hours(){return t('5 小时','5 hours')},
  get session(){return t('会话','Session')},get day(){return t('今日','Today')},get week(){return t('本周','This week')},
  get month(){return t('本月','This month')},get period(){return t('套餐周期','Plan period')},
} as const
export const WINDOW_ORDER:readonly string[]=['4 小时','5 小时','会话','今日','本周','本月','套餐周期']
export function windowRank(name:string):number {
  const i=isEn()?Object.values(WINDOW).indexOf(name):WINDOW_ORDER.indexOf(name)
  return i<0?WINDOW_ORDER.length:i
}

export function windowName(key:string):string {
  const k=key.toLowerCase()
  return k==='4h'?WINDOW.fourHours:/rolling|5h|hour/.test(k)?WINDOW.hours:k.includes('session')?WINDOW.session
    :/^da(?:y|ily)/.test(k)?WINDOW.day:k.startsWith('week')?WINDOW.week:k.startsWith('month')?WINDOW.month:k==='period'?WINDOW.period:tr(key)
}

/** Window used-percent threshold that refuses dispatch. */
export const GO_BLOCK_PERCENT=100

/** Share left from a used percent: 0→100, 1→99, 100→0. Anything outside 0–100 or not a number stays unknown. */
export const remainingOf=(used:unknown):number|undefined=>finite(used)&&used>=0&&used<=100?100-used:undefined

export function windowsOf(meter:LiveMeter|undefined,now=Date.now()):WindowRow[] {
  const rows=(meter?.windows??[]).map((w):WindowRow=>{
    const resetAt=Date.parse(w.resetsAt??'')
    return {
      key:w.key,name:w.key==='weekly'&&w.durationMs===604_800_000&&w.unit==='credits'?t('7 天','7 days'):windowName(w.key),percent:w.percent,remaining:remainingOf(w.percent),
      ...Number.isFinite(resetAt)?{resetAt,reset:windowReset(resetAt,now)}:{},
      expired:resetAt<=now,limited:w.status!=='ok',status:w.status,
    }
  })
  return rows.sort((a,b)=>windowRank(a.name)-windowRank(b.name))
}

/** Printed share left: never 100 % while anything is used, never 0 % while anything is left. */
export const remainText=(left:number):string=>!(left>0)?'0%':left<1?'<1%':left>=100?'100%':Math.floor(left)+'%'

/** The number a screen reader hears, equal to the printed one (whole percent, or one decimal under 1 %). */
export const remainNow=(left:number):number=>!(left>0)?0:left<1?Math.round(left*10)/10:Math.min(100,Math.floor(left))

/** One colour rule for every remaining meter: stale is grey; empty, under 25 %, or refused is amber; ≥ 25 % is green. */
export const remainTone=(left:number|undefined,blocked:boolean,stale:boolean):Tone=>
  stale?'mute':blocked||(left!==undefined&&left<25)?'warn':'ok'
