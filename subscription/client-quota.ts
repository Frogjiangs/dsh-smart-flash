/** 小条和主页的账号都按方案顺序排列。窗口线取最紧余量的均值，金额线用剩余合计除以总额合计。 */
import type {Tone} from './client-ui.tsx'
import {DEFAULT_REGISTRY} from './channels.ts'
import {peakKeyFor} from './double-hours.ts'
import {peakIsEstimate,planTime,planHours} from './plan-time.ts'
import {planRateWindow} from './profiles/plan-guide.mjs'
import {isEn,t,tr,trOpt} from './client-i18n.ts'
import {accountCache,accountSpeed} from './client-metrics.ts'
import {hasSharedAccountCache,isCoreBuiltinRoute,isUnverifiablePlan,peakHoursFor,quotaDisplayModeOf} from './profiles/builtin.ts'
import {WARNING_ORDER,WORDS,backAt,brokenKeys,clock,dayText,healthCounts,healthOf,isBusy,needsUsageCheck,statusHealth,type Health} from './client-health.ts'
import {
  QUOTA_UNKNOWN,WINDOW,accountsOf,quotaAccounts,diagnoseRouteMeter,finite,formatOfficialBalance,isOfficialBalanceRoute,planHealth,usageHold,
  isPaygRoute,isRecord,notSetUp,pickShort,remainText,remainTone,routeName,routesOf,usd,windowRank,
  type AccountRemain,type CapacitySummary,type LiveViewExt,
} from './client-live.tsx'
import type {LiveIdleReason,LivePick,LiveRoute,QuotaKind} from './contracts.ts'
import {cycleOfDay,cycleOfReset,paceWords,weekOfReset,windowPace,type Cycle} from './client-pace.ts'
import {PROBE_I18N,type ProbeI18nKey} from './probe-format-i18n.mjs'

/** 快用完的门槛只有 remainTone 那一处（剩余 < 25 %）。 */
const isLow=(left:number):boolean=>remainTone(left,false,false)==='warn'

/** 一格（以及面板里一根细条）的样子。cur 蓝：在跑或下一条用它 · ok 灰 · low 橙矮条 · lim 橙斜纹：限流中、线路故障 ·
 * out 空橙框：额度用完 · bad 空红框：要你处理的 · stale 灰：旧读数 · unknown 空灰框：还没读到用量。 */
export type CellKind='cur'|'ok'|'low'|'lim'|'out'|'bad'|'stale'|'unknown'

export interface QuotaWindow {
  key:string;name:string
  /** 0–100 的剩余；没读数时没有。 */
  left?:number
  text:string;kind:CellKind
  /** 这个号最紧的窗口（小条那一格的高度就是它）。 */
  tight:boolean
}

export interface QuotaAccount {
  route:LiveRoute;group:string;label:string;unnamed?:boolean
  /** 最紧窗口剩余 0–100（小条格子的高度）；没读数、已失效、余额不足时没有（不留上次的旧数）。 */
  left?:number
  kind:CellKind;health:Health;word?:{text:string;tone:Tone};busy:boolean
  /** 此账号正在处理的请求数。只有状态而缺读数时不猜数量。 */
  inFlight?:number;finishing?:true
  limit?:number;speed?:ReturnType<typeof accountSpeed>;cache?:ReturnType<typeof accountCache>
  idleReason?:LiveIdleReason;next:boolean;stale:boolean;overageHint?:string
  /** 与 columns 对齐，未读到用量显示 —，失效账号清空旧数据。 */
  windows:QuotaWindow[]
  /** 在跑，但用量一次也没读到：余量那一格写 UNREAD_CELL，状态词仍是在跑。 */
  unread?:true
  quotaNote?:string
  /** 按金额计的线：'$36.20' 和 '$50'（总额没有时只有前一个）。已失效、余额不足的号没有。 */
  money?:{now:string;of?:string;left?:number;kind:CellKind}
  /** 先用完的窗口。无法估算时省略。 */
  pace?:{text:string;warn:boolean;speech:string}
  speech:string
}

export interface QuotaLine {
  route:LiveRoute;name:string;short:string;mode:'windows'|'money';columns:string[]
  /** 已停用、未接入的号不在这里（管理页里有）。 */
  accounts:QuotaAccount[]
  /** 合计涉及的账号数和旧读数提醒。 */
  scope?:string
  /** 合计「余 x%」；没有能算的号时没有。 */
  pool?:number
  poolKind:CellKind
  /** 整条线没法按号说时的一个词：已停用 / 未接入 / 查不到额度。 */
  note?:{text:string;tone:Tone}
  /** 这条线上有号在跑，或下一个号在这条线（小条线名加深）。 */
  on:boolean
  pace:boolean;peak?:boolean
  peakEstimate?:boolean;peakExpired?:boolean
  /** 峰时到几点结束（HH:MM）。宿主没报或已经过了就没有。 */
  peakUntil?:string
  /** The home row can show the bundled schedule for this selected model. */
  planWindow?:{guide:string;model:string|undefined}
  shared?:boolean;speech:string
}

export const IDLE_LABEL:Record<LiveIdleReason,string>={
  get quota(){return WORDS.quota.word},get rate(){return WORDS.rate.word},get fault(){return t('线路不可用','Route unavailable')},
  get 'peak-2x'(){return t('避开峰时','Avoiding peak hours')},get slow(){return t('近期较慢','Recently slow')},
  get 'weight-0'(){return t('比例 0','Zero weight')},get order(){return t('排在后面','Lower priority')},
  get sticky(){return t('原号优先','Prefers original account')},get reserved(){return t('留给主对话','Reserved for main chat')},
}
/** 同一个原因的整句话，给读屏用。画面上只放得下几个字。 */
export const IDLE_WHY:Record<LiveIdleReason,string>={
  get quota(){return IDLE_LABEL.quota},get rate(){return IDLE_LABEL.rate},get fault(){return IDLE_LABEL.fault},
  get 'peak-2x'(){return t('现在用量按 2 倍算，先用别的线路','Usage counts double now, so other routes take priority')},
  get slow(){return t('最近比平时慢，先用别的账号','Slower than usual lately, so other accounts take priority')},
  get 'weight-0'(){return t('你把它的比例设成了 0','You set this account’s weight to zero')},
  get order(){return t('按你排的顺序，先用前面的账号','Accounts earlier in your list take priority')},
  get sticky(){return t('这个会话先用原来的账号','This chat prefers its original account')},
  get reserved(){return t('只剩最后一个空位，留给主对话','The last free slot is reserved for the main chat')},
}

export const UNREAD_CELL='余量待更新',NOT_READ='还没读到用量'
const notRead=()=>t(NOT_READ,'No usage data yet')

/** 要先核对清楚才用的套餐（MiniMax、Chutes），这一刻为什么没在用：读数过期，正在重读；或者账户里有余额之类，会多扣钱。 */
function notUsed(h:Health,account:LiveViewExt['accounts'][number]|undefined,quota:QuotaKind|undefined):Health {
  const text=(reason:string|undefined)=>PROBE_I18N[isEn()?'en':'zh'][`detail_${reason}` as ProbeI18nKey]
  if(h.code==='billing'&&account?.status?.billing)return {...h,note:text('SUBSCRIPTION_UNPROVEN')}
  if(account?.usable!==false)return h
  const {meter}=account,held=usageHold(h,meter,quota)
  if(!held&&h.code!=='unread'&&h.code!=='ok')return h
  const why=!held?undefined:text(meter?.reason)??(held==='usage-key'?t('查用量的管理密钥无效，请更换这个账号的管理密钥。','The management key for reading usage is invalid. Replace the management key of this account.')
    :held==='refused'?t('服务商拒绝了用量查询。请到服务商控制台核对账号状态和密钥权限。','The provider refused the usage check. Check the account status and key permissions in the provider console.'):undefined)
  if(held){const word=t('暂不使用','Not used for now');return {...healthOf(held,why??WORDS[held].word,'unavailable'),word,text:word}}
  return h.note?h:healthOf('unread',meter&&t('读数过期，正在重读','Out-of-date reading, reading it again'),'expired')
}
/** 一个账号现在怎样，主面板、管理页和读屏同用这一份：服务给的词，小字写恢复时刻和坏掉的其他密钥。
 * 关掉的官方余额还有请求没结束时也说出来：那几条照样扣费。 */
export function accountStatus(view:LiveViewExt,group:string,now:number):Health {
  const owner=view.groups?.find(g=>g.id===group)?.capacityGroup??group
  const account=quotaAccounts(view).find(a=>a.group===owner)
  const keys=view.endpoints.filter(e=>isRecord(e)&&(e.group===group||account?.endpointIds?.includes(e.id)))
  const status=account?.status??keys[0]?.status
  const h=notUsed(account?planHealth(account.route,status,account.meter,now):statusHealth(status,now),account,view.channels.find(c=>c.id===account?.route)?.quota)
  const flight=keys.reduce((n,e)=>n+(finite(e.inFlight)?e.inFlight:0),0)
  const paying=h.code==='off'&&flight>0&&isOfficialBalanceRoute(keys[0]?.route)
    ?t('已发出的 '+flight+' 条仍在扣费',`${flight} active ${flight===1?'request is':'requests are'} still billable`):undefined
  const note=[h.note,paying,brokenKeys(h.code,keys.map(e=>e.status))].filter(Boolean).join(' · ')
  return note?{...h,note}:h
}

/** 这条线的号，按方案里的账号顺序。宿主没单列账号（只有一个号的老样子）时，用整条线的读数当一个号。 */
function rowsOf(view:LiveViewExt,route:LiveRoute,now:number):AccountRemain[] {
  const own=(view.accounts??[]).filter(a=>a.route===route)
  if(own.length===0){
    const groups=view.endpointPlan.groups.filter(g=>isRecord(g)&&g.route===route)
    const one=groups.length===1?groups[0]:undefined
    const meter=view.meters[route],status=view.routeStatus?.[route]
    return accountsOf({...view,accounts:[{
      route,group:one?String(one.id):route,label:one?String(one.label):routeName(route,view),
      ...meter?{meter}:{},...status?{status}:{},limit:0,limitSource:'default',inFlight:0,usable:true,
    }]},route,now)
  }
  const planAt=new Map(view.endpointPlan.groups.filter(isRecord).map((g,i)=>[String(g.id),i]))
  const hostAt=new Map(own.map((a,i)=>[a.group,i]))
  const at=(g:string)=>planAt.get(g)??1000+(hostAt.get(g)??0)
  return accountsOf(view,route,now).sort((x,y)=>at(x.group)-at(y.group))
}

export const credentialProblem=(h:Health)=>h.code==='key'
const blockedAccount=(h:Health)=>h.tone==='bad'||h.code==='absent'||needsUsageCheck(h.code)

const cellKind=(h:Health,left:number|undefined,stale:boolean,busy:boolean,next:boolean):CellKind=>
  h.code==='absent'?'unknown':h.tone==='bad'?'bad':h.code==='quota'?'out':h.tone==='warn'?'lim'
    :!stale&&left!==undefined&&isLow(left)?'low':busy||next?'cur':stale?'stale':left===undefined?'unknown':'ok'

const barKind=(left:number|undefined,row:CellKind,stale:boolean,spent=false):CellKind=>
  left===undefined?'unknown':stale?'stale':left<=0||spent?'out':isLow(left)?'low':row==='lim'||row==='cur'?row:'ok'

function wordOf(a:AccountRemain,h:Health,kind:CellKind,next:boolean,resetDay:number|undefined):{text:string;tone:Tone}|undefined {
  const say=(...parts:(string|undefined)[])=>parts.filter(Boolean).join(' · ')
  if(kind==='low')return {text:say(WORDS.low.word,trOpt(a.reset)??dayText(resetDay),h.note),tone:WORDS.low.tone}
  if(h.code==='confirm')return {text:say(h.text,a.diag.quotaNote??t('确认后才会用它','Used only after you confirm it')),tone:h.tone}
  if(h.code==='ok'&&!h.note)return next?{text:WORDS.next.word,tone:WORDS.next.tone}:undefined
  return h.code==='none'?undefined:{text:say(h.text,h.note),tone:h.tone}
}

const shownHealth=(h:Health)=>h.code!=='off'&&h.code!=='unset'
/** 只用新读数预测每周、每月和金额窗口，未知周期不估。 */
function paceOf(a:AccountRemain,h:Health,mode:QuotaLine['mode'],resetDay:number|undefined,now:number):QuotaAccount['pace'] {
  if(a.diag.expired||blockedAccount(h)||h.code==='quota')return undefined
  const byDay=resetDay===undefined?undefined:cycleOfDay(resetDay,now)
  const pace=(name:'每周'|'每月',used:number|undefined,cycle:Cycle|undefined,day?:number)=>{
    const p=used===undefined||!cycle?undefined:windowPace(used,cycle,now)
    return p?[{...p,name,back:cycle!.resetAt,day}]:[]
  }
  const bal=a.diag.includedUsd,total=a.diag.allowanceUsd
  // 金额的月：服务商报的月底还没到就按它（比用户填的重置日优先）；已经过了或没报，按用户填的日子；都没有不估。
  const said=Date.parse(a.diag.resetsAt??'')
  const moneyCycle=said>now?cycleOfReset(said):byDay
  const moneyDay=said>now?undefined:resetDay
  const all=mode==='money'
    ?bal===undefined||!total?[]:pace('每月',Math.min(100,Math.max(0,(total-bal)/total*100)),moneyCycle,moneyDay)
    :a.diag.windows.filter(w=>!w.expired).flatMap(w=>{
      const said=w.resetAt!==undefined&&w.resetAt>now?w.resetAt:undefined
      return w.name===WINDOW.week?pace('每周',w.percent,said===undefined?undefined:weekOfReset(said))
        :w.name===WINDOW.month?said===undefined?pace('每月',w.percent,byDay,resetDay):pace('每月',w.percent,cycleOfReset(said)):[]
    })
  const shown=all.flatMap(p=>p.kind==='out'?[p]:[]).sort((x,y)=>x.at-y.at)[0]??all.find(p=>p.name==='每月')
  if(!shown)return undefined
  const back=shown.day?dayText(shown.day):backAt(shown.back,now)
  return paceWords(shown,now,shown.name,back,mode==='money'?total:undefined)
}

function windowFor(route:string,channel:LiveViewExt['channels'][number]|undefined,now:number,model?:string){
  // A custom name can look like a catalog ID. The host resolves custom guides from the approved address.
  const known=DEFAULT_REGISTRY.get(route)
  const guide=channel?.guideId??(known&&known.quota===channel?.quota?route:undefined)
  if(!guide||isUnverifiablePlan(guide))return
  if(isCoreBuiltinRoute(guide))return peakHoursFor(guide)?.length?{guide,model}:undefined
  const hours=planHours(guide,model)
  if(hours?.busy===2&&hours.windows.length&&!peakIsEstimate(guide,now,model))return {guide,model}
}

/** The account card and the next chat preview should describe the same schedule, even on a holiday. */
export function quotaTiming(line:QuotaLine,now:number){
  const schedule=line.planWindow
  const validity=schedule&&planRateWindow(schedule.guide,now)
  const timing=schedule&&validity&&now>=validity.since?planTime(schedule.guide,now,schedule.model):undefined
  const expired=validity?.expired??line.peakExpired
  const busy=timing?.busy??line.peak
  const estimate=schedule?!timing||expired||peakIsEstimate(schedule.guide,now,schedule.model):line.peakEstimate
  return {validity,timing,expired,busy,estimate}
}

/** A conservative routing weight alone cannot establish how much quota the plan deducts. */
export function nextQuotaNote(line:QuotaLine|undefined,now:number):string|undefined{
  if(!line)return
  const {expired,busy,estimate,timing}=quotaTiming(line,now)
  if(expired)return t('时段资料已过期，当前扣额待核实','Schedule expired. Current quota rate unconfirmed.')
  if(!busy)return
  if(estimate||timing?.multiplier!==2)return t('当前扣额倍率待核实','Current quota rate unconfirmed')
  return t('当前高峰，套餐额度预计按 2 倍计','Peak now, estimated 2× plan quota')
}

/** 这个会话自己的账号：还能用的话，它的下一条先去那里。 */
export const ownAccount=(view:LiveViewExt)=>view.pick==='auto'&&view.preferredEndpoint
  ?view.endpoints.find(e=>e.id===view.preferredEndpoint&&!isPaygRoute(view,e.route)&&['ready','expired','unknown'].includes(statusHealth(e.status).state))
  :undefined
/** 主面板和小条要显示的订阅线（官方余额等按量付费的线不在这里，它在底栏单独显示）。 */
export function quotaLines(view:LiveViewExt,now=Date.now(),cap?:CapacitySummary,selected=true):QuotaLine[] {
  const draft=routesOf(view).filter(r=>!isPaygRoute(view,r)).map(route=>{
    const diag=diagnoseRouteMeter(view,route,now)
    const rows=rowsOf(view,route,now).map(a=>{
      const listed=quotaAccounts(view).find(x=>x.route===route&&x.group===a.group)
      // 没单列的（整条线一个号，或几个号全停用）说这条线自己的状态。
      const health=listed?accountStatus(view,a.group,now):planHealth(route,a.diag.status,view.meters[route],now)
      // 复用线路详情的账号汇总。每把密钥会重复带同一份 groupInFlight，不再相加。
      const capGrp=cap?.routes[route]?.groups.find(g=>g.id===a.group)
      const grp=view.groups?.find(g=>g.id===a.group)
      const planGrp=view.endpointPlan.groups.find(g=>isRecord(g)&&String(g.id)===a.group)
      const intAt=(v:unknown,min:number)=>Number.isSafeInteger(v)&&(v as number)>=min?v as number:undefined
      const actual=view.capacity?.inProgress
      const inFlight=actual?(actual.find(x=>x.route===route&&x.group===(grp?.capacityGroup??a.group))?.count??0)
        :intAt((grp?.capacityGroup?listed?.inFlight:undefined)??capGrp?.inFlight??listed?.inFlight??grp?.inFlight,0)
      const limit=intAt(grp?.capacityLimit??capGrp?.limit??listed?.limit??grp?.limit??planGrp?.limit,1)
      const busy=(inFlight??0)>0||isBusy(health)
      return {a,health,busy,inFlight,limit,grp,idle:listed?.idleReason,resetDay:listed?.monthlyResetDay}
    // 一条线整个都没有这个模型：线名后面说一次，不再一个号一行。
    }).filter(r=>shownHealth(r.health)&&(r.health.code!=='absent'||diag.code!=='absent'))
    return {route,diag,rows}
  })
  const anyBusy=draft.some(l=>l.rows.some(r=>r.busy))
  const manualAccount=view.pick!=='auto'&&view.pickedEndpoint
    ?view.endpoints.find(e=>e.id===view.pickedEndpoint&&!isPaygRoute(view,e.route)&&['ready','expired','unknown'].includes(statusHealth(e.status).state))
    :undefined
  // 有自己的账号就标它，没有才标新对话会去的那个；手选线路时标实际会接单的那一个。
  const go=view.pick==='auto'?(ownAccount(view)??view.nextAuto):manualAccount
  const chosen=selected&&!anyBusy?(go?.group??(view.pick==='auto'?view.accounts?.find(a=>a.autoNext===true)?.group:undefined)):undefined
  const nextGroup=chosen&&(view.groups?.find(g=>g.id===chosen)?.capacityGroup??chosen)
  return draft.map(({route,diag,rows})=>{
    const mode:QuotaLine['mode']=quotaDisplayModeOf(route,diag.windows.length>0)
    // 表头只看还能显示数字的号：已失效、余额不足的号只剩旧窗口时不单独撑出一列。
    const names=new Set(rows.filter(r=>!blockedAccount(r.health)).flatMap(r=>r.a.meters.map(m=>m.name)))
    const columns=mode==='windows'?[...names].sort((x,y)=>windowRank(x)-windowRank(y)):[]
    // The route meter belongs to the last account checked. Only a shared reason belongs in the header.
    const firstNote=rows[0]?.a.diag.quotaNote
    const commonNote=firstNote&&rows.every(r=>r.a.diag.quotaNote===firstNote)?firstNote:undefined
    const accounts=rows.map(({a,health,busy,inFlight,limit,grp,idle,resetDay}):QuotaAccount=>{
      const stale=a.diag.expired
      // 已失效、余额不足：上次的金额、百分比和细条都不再画、不再念，只留名字和原因（小条那格本来就是空红框）。
      // 实时 429 判成额度用完（status.kind==='quota'，不含 $1 保护线 floor）而旧表仍是正数余量：清掉旧百分比和细条，按 0% 算合计。
      const blocked=blockedAccount(health)
      const liveExhausted=!blocked&&!a.diag.status?.usagePending&&a.diag.status?.kind==='quota'&&!a.meters.some(m=>m.spent||(m.left!==undefined&&m.left<=0))&&!(mode==='money'&&a.diag.includedUsd!==undefined&&a.diag.includedUsd<=0)
      const left=blocked?undefined:liveExhausted?0:a.low?.left
      const next=health.code!=='chat-denied'&&nextGroup!==undefined&&nextGroup===a.group&&(go===undefined||go.route===route)
      const kind=cellKind(health,left,stale,busy,next)
      const word=wordOf(a,health,kind,next,resetDay)
      const windows=columns.map((name):QuotaWindow=>{
        const m=a.meters.find(x=>x.name===name),wLeft=blocked||liveExhausted?undefined:m?.left
        return {key:m?.key??name,name,...wLeft!==undefined?{left:wLeft}:{},text:wLeft===undefined?'—':remainText(wLeft),
          kind:blocked?'bad':liveExhausted?'out':barKind(wLeft,kind,stale,m?.spent),tight:!blocked&&!liveExhausted&&m!==undefined&&m.key===a.low?.key}
      })
      const bal=a.diag.includedUsd,total=a.diag.allowanceUsd
      const money=mode==='money'&&bal!==undefined&&!blocked&&!liveExhausted
        ?{now:usd(bal)!,...total!==undefined?{of:usd(total)!.replace(/\.00$/,'')}:{},...left!==undefined?{left}:{},kind:barKind(left,kind,stale)}
        :undefined
      const speed=blocked?undefined:accountSpeed(grp?.speed)
      const cache=blocked?undefined:accountCache(grp?.cache)
      const zeroWeight=view.sharePolicy?.mode==='ratio'&&view.sharePolicy.weights?.[a.group]===0
      const inferred=zeroWeight?'weight-0':speed?.quality==='degraded'?'slow':undefined
      const idleReason:LiveIdleReason|undefined=busy?undefined:idle??(blocked||view.revision!==undefined?undefined:inferred)
      const unread=isBusy(health)&&a.meters.length===0&&!a.diag.quotaUnknown
      const said=unread?t(UNREAD_CELL,'Remaining quota pending'):liveExhausted?'':a.diag.quotaNote??a.meters.map(m=>tr(m.speech)).join(t('，',', '))
      const state=word?.text??(blocked?health.text:''),running=!inFlight?undefined:t('在跑 '+inFlight+' 条请求',`${inFlight} ${inFlight===1?'request':'requests'} running`)
      const sep=t('；','. '),label=a.label
      const activity=(running&&health.code==='running'&&kind!=='low'?[running,health.note]:[state,running]).filter(Boolean).join(sep)
      const speech=label+t('：',', ')+(blocked||liveExhausted||health.code==='confirm'?activity:(activity?activity+sep:'')+(said||notRead())+(stale?t(`（${WORDS.unread.word}）`,` (${WORDS.unread.word})`):''))
      const pace=paceOf(a,health,mode,resetDay,now)
      return {route,group:a.group,label,...a.unnamed?{unnamed:true}:{},...a.diag.overageHint?{overageHint:a.diag.overageHint}:{},...left!==undefined?{left}:{},kind,health,
        ...!commonNote&&a.diag.quotaNote&&!blocked&&!liveExhausted?{quotaNote:a.diag.quotaNote}:{},
        ...word?{word}:{},busy,...inFlight!==undefined?{inFlight}:{},...limit!==undefined?{limit}:{},...speed?{speed}:{},...cache?{cache}:{},...idleReason?{idleReason}:{},
        next,stale,windows,...unread?{unread}:{},...money?{money}:{},...pace?{pace}:{},speech}
    })
    const counted=accounts.filter(x=>x.left!==undefined)
    const liveOut=new Set(accounts.filter(x=>x.kind==='out'&&x.left===0&&x.windows.every(w=>w.left===undefined)&&x.money===undefined).map(x=>x.group))
    const raw=mode==='money'?rows.filter(r=>counted.some(c=>c.group===r.a.group)).map(r=>liveOut.has(r.a.group)?{...r.a.diag,includedUsd:0}:r.a.diag):[]
    const pool=!counted.length?undefined:mode==='money'&&raw.every(d=>d.includedUsd!==undefined&&(d.allowanceUsd??0)>0)
      ?Math.min(100,raw.reduce((s,d)=>s+d.includedUsd!,0)/raw.reduce((s,d)=>s+d.allowanceUsd!,0)*100)
      :counted.reduce((s,x)=>s+x.left!,0)/counted.length
    const on=accounts.some(x=>x.busy||x.next)
    // 合计照旧算；算进了旧读数就说出来。部分旧：灰掉粗条和数字，但真低于 25% 时仍是橙色快用完。
    const staleCount=counted.filter(x=>x.stale).length
    const allOld=staleCount>0&&staleCount===counted.length,old=!staleCount?undefined:allOld?WORDS.unread.word:t('部分'+WORDS.unread.word,'Some readings are out of date')
    const poolKind:CellKind=pool===undefined?'unknown':allOld?'stale':isLow(pool)?'low':old?'stale':on?'cur':'ok'
    const note=notSetUp(diag)?WORDS.unset.word
      :diag.state==='disabled'||accounts.length===0?WORDS[diag.code==='absent'||diag.code==='confirm'?diag.code:'off'].word
      :commonNote?commonNote
      :diag.quotaUnknown?diag.code==='ok'&&!DEFAULT_REGISTRY.get(route)?tr(diag.tag):t(QUOTA_UNKNOWN,'Quota unknown')
      :diag.status?.reading?WORDS.reading.word
      :pool===undefined&&accounts.some(a=>a.money)?t('剩余金额','Amount left'):undefined
    const name=routeName(route,view)
    const n=accounts.length
    const count=n<2?undefined:counted.length===n||pool===undefined?t(n+' 个账号合计',`${n} accounts in total`)
      :t(n+' 个账号，只算了 '+counted.length+' 个',`${counted.length} of ${n} accounts included`)
    const scope=[count,old].filter(Boolean).join(' · ')||undefined
    const ch=view.channels.find(c=>c.id===route)
    const modelId=view.model?.id
    const planWindow=selected&&accounts.length?windowFor(route,ch,now,modelId):undefined
    const shared=accounts.length>0&&hasSharedAccountCache(route)
    const ends=ch?.peakEndsAt
    const fresh=ch?.peakMultiplier!==undefined&&(!finite(ends)||ends>now)
    const scheduled=peakKeyFor(route,ch?.quota,now,modelId)
    const peak=accounts.length>0&&(fresh?ch.peakMultiplier===2:scheduled!==undefined)
    const peakKey=ch?.guideId??scheduled??route
    const validity=peak?planRateWindow(peakKey,now):undefined
    const peakExpired=validity?.expired
    const peakEstimate=peak&&(peakExpired||peakIsEstimate(peakKey,now,modelId))
    const peakUntil=peak&&peakKey&&finite(ends)&&ends>now&&(!validity||ends<validity.expires)?clock(ends):undefined
    const remaining=pool===undefined?note??notRead():isEn()?remainText(pool)+' left'+(old?' ('+old+')':''):'余 '+remainText(pool)+(old?'（'+old+'）':'')
    const speech=name+(count?' '+count:'')+' '+remaining
    // A row that can only finish existing work is not an account in the quota or slot totals.
    const ending=view.capacity?.inProgress?.find(x=>x.route===route&&x.group===undefined)?.count
    if(ending){
      const speech=t(`原账号还有 ${ending} 条请求正在收尾`,`${ending} ${ending===1?'request is':'requests are'} finishing on a previous account`)
      accounts.push({route,group:':finishing:'+route,label:speech,kind:'cur',health:healthOf('running'),busy:true,
        inFlight:ending,finishing:true,next:false,stale:false,windows:[],speech})
    }
    return {route,name,short:pickShort(route,view),mode,columns,accounts,...scope?{scope}:{},...pool!==undefined?{pool}:{},poolKind,
      ...note!==undefined?{note:{text:note,tone:'mute' as const}}:{},on,pace:accounts.some(x=>x.pace!==undefined),
      ...peak?{peak:true}:{},...peakEstimate?{peakEstimate:true}:{},...peakExpired?{peakExpired:true}:{},...peakUntil?{peakUntil}:{},
      ...planWindow?{planWindow}:{},...shared?{shared:true}:{},speech}
  })
}

/** 没这个模型的、等你确认的都还用不上，小条上不画。
 * 小条上画哪些线：自动画全部订阅线；选了某条线只画那条；选了官方余额一格也不画（小条另有「官方」字样）。 */
export const stripLines=(lines:readonly QuotaLine[],pick:LivePick):QuotaLine[]=>
  lines.map(l=>({...l,accounts:l.accounts.filter(a=>!a.finishing&&a.health.code!=='absent'&&a.health.code!=='confirm')})).filter(l=>l.accounts.length>0&&(pick==='auto'||l.route===pick))

/** 名字占几个半角宽；超过 8（四个汉字、「Ollama 1」）小条上就写「1 个…」，免得把字挤没（useFold 量到截断会收掉整段字）。 */
const wide=(s:string):number=>[...s].reduce((n,c)=>n+(c.charCodeAt(0)>255?2:1),0)

/** 小条出事时补的几个字（宽窗才显示）：要处理的 > 额度用完 > 线路故障 > 限流中 > 快用完；一个号写名字，几个号写个数。 */
export function chipWord(lines:readonly QuotaLine[]):{text:string;tone:Tone}|undefined {
  // Only alias an unnamed account to its line name when it is the sole account on that line,
  // or for an actionable red fault (key/permission/model) where knowing which provider failed helps.
  // For multi-account quota/rate/fault/low while sibling accounts exist, use count form so "Go 额度用完" never fires falsely.
  type ChipItem=QuotaAccount&{unnamedMulti?:true}
  const all:ChipItem[]=lines.flatMap(l=>l.accounts.map(a=>a.unnamed
    ?(l.accounts.length===1||a.kind==='bad'?{...a,label:l.short}:{...a,unnamedMulti:true as const})
    :a))
  const say=(hit:readonly ChipItem[],word:string,tone:Tone)=>hit.length===0?undefined
    :{text:hit.length===1&&!hit[0]!.unnamedMulti&&wide(hit[0]!.label)<=8?hit[0]!.label+' '+word:t(hit.length+' 个'+word,word+' × '+hit.length),tone}
  const bad=all.filter(a=>a.kind==='bad'),reds=healthCounts(bad.map(a=>a.health))
  if(bad.length)return say(bad,reds.length===1?reds[0]!.word:t('要处理','Needs attention'),'bad')
  for(const code of WARNING_ORDER){
    const hit=say(all.filter(a=>a.health.code===code),WORDS[code].word,'warn')
    if(hit)return hit
  }
  return say(all.filter(a=>a.kind==='low'),WORDS.low.word,'warn')
}

/** 小条的读屏句：每条线的合计，再一个号一句。 */
export const quotaSpeech=(lines:readonly QuotaLine[]):string=>
  lines.map(l=>l.speech+t('：','. ')+l.accounts.map(a=>a.speech).join(t('；','. '))).join(t('。','. '))

const officialOn=(e:{enabled?:unknown;paidApproved?:unknown})=>e.enabled===true&&e.paidApproved===true

/** Another conversation can take the last seat between this preview and the actual send. */
export function autoBalanceWarning(view:LiveViewExt):string|undefined {
  if(!view.autoMayBill||view.pick!=='auto'||view.manualPaymentFor||view.model)return
  return t('发送时如果订阅都忙或不可用，可能从官方余额扣费。','If subscriptions are busy or unavailable when you send, Auto may charge your official balance.')
}

/** 底栏「官方余额」那一格：开关跟方案走，任一行官方开着就是开；开着时后面写余额或出了什么事；方案里没有官方线时不画。
 * 关着就明说不扣费。关掉以前发出去的还没结束时，那几条照样扣，这时只说这件事。 */
export function officialRow(view:LiveViewExt,now=Date.now()):{id:string;on:boolean;text:string;tone:Tone}|undefined {
  // 方案里的官方行（通常一行；手工存过方案的可能有两行）。
  const rows=view.endpointPlan.endpoints.filter(e=>isRecord(e)&&isOfficialBalanceRoute(e.route))
  const ep=rows.find(officialOn)??rows[0]
  if(!ep)return undefined
  const id=String(ep.id),on=officialOn(ep),h=accountStatus(view,String(ep.group),now)
  const bal=formatOfficialBalance(view.meters?.[ep.route as LiveRoute])
  const [text,tone]:[string,Tone]=view.model?[t('只给 Flash 1214 用','Flash 1214 only'),'mute']
    :h.code==='balance'?[h.text,h.tone]
    :!on?[h.code==='off'&&h.note?t('没开 · ','Off · ')+h.note:t('没开，不扣费','Off, no charges'),'mute']
    :h.tone==='warn'||h.tone==='bad'||h.code==='unset'?[[t('开','On'),h.text,h.note].filter(Boolean).join(' · '),h.tone]
    :[bal?t('开 · ','On · ')+bal:t('开','On'),'mute']
  return {id,on,text,tone}
}
