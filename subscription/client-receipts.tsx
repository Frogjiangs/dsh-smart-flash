/** 主页的「本会话」：现在用哪个账号、上次答得怎样、最近的请求和它的筛选。头部的「没成功 N」数的也是这里的记录。 */
import {useEffect,useId,useLayoutEffect,useRef,useState,type JSX,type KeyboardEvent} from 'react'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'
import type {HomePosition,ReceiptFilter} from './client-panel-types.ts'
import type {LiveRoute} from './contracts.ts'
import {
  accountName,clock,displayGroupLabel,isAuxiliaryReceipt,isOfficialBalanceRoute,isPaygRoute,isSettledState,isUnnamed,nonnegative,receiptHint,
  refusalName,refusalStands,refusalTone,retryAfterText,routeName,routeReasonName,stateText,stateTone,tokenLine,tokens,
  type DispatchFact,type LiveReceiptExt,type LiveViewExt,type SessionFacts,
} from './client-live.tsx'
import {reconcileReceiptKeys,receiptSets,type ReceiptKeyState,type ReceiptSets} from './client-receipt-keys.ts'
export {receiptSets,type ReceiptSets}
import {endpointLabel} from './client-cells.tsx'
import {recordedAccount} from './client-route-label.ts'
import {hasSharedAccountCache,knownModelId} from './profiles/builtin.ts'
import {allowanceReport,allowanceEstimate} from './receipt-allowance.ts'
import {balanceCapacity,type BalanceCapacity} from './receipt-balance.ts'
import {localBoundary,usePlanNow} from './client-plan-guide.tsx'
import {summarizeRequests} from './client-metrics.ts'
import {SrOnly,Tag,type Tone} from './client-ui.tsx'

/** Only the badge says 官方余额. Keep distinct account labels intact, even if they contain those words. */
function receiptDisplay(fact:DispatchFact,view:LiveViewExt) {
  const {route,endpointId,label,provider,state}=fact
  const official=isOfficialBalanceRoute(route)
  const name=official?'DeepSeek':routeName(route,view)
  const original=fact.defaultAccount?t('默认账号','Default account'):label&&endpointLabel(label,{route,id:endpointId})
  const current=!official&&state!=='unsent'&&fact.currentLabel&&fact.currentLabel!==label?fact.currentLabel:undefined
  const binding=fact.endpointRemoved&&state!=='unsent'?t('（已移除）',' (Removed)')
    :fact.bindingChanged===true&&state!=='unsent'?t('（换绑前）',' (Previous binding)')
    :current?t(`（现名 ${current}）`,` (now ${current})`):''
  const account=!official&&fact.guideId!==undefined?recordedAccount(fact.guideId,original)
    :official&&(label==='DeepSeek 官方余额'||label==='官方余额')?name:accountName(name,endpointId,original)
  return {
    name:account+binding,
    tip:[endpointId,provider].filter(Boolean).join(' · ')||undefined,
    showBadge:official&&state!=='unsent',
  }
}

/** Read out the account observed on the request, separately from the current route selector. */
export function activitySpeech(view:LiveViewExt,run:DispatchFact|undefined,last:DispatchFact|undefined,idle:string):string[]{
  const name=(fact:DispatchFact)=>isOfficialBalanceRoute(fact.route)?routeName(fact.route,view):receiptDisplay(fact,view).name
  const current=run?isEn()?`Using ${name(run)}${isOfficialBalanceRoute(run.route)?', billed':''}`
    :'正在用 '+name(run)+(isOfficialBalanceRoute(run.route)?'，会扣费':''):idle
  return last?[current,isEn()?`Last used ${name(last)}`:'上次用的是 '+name(last)]:[current]
}

export function FactName({fact,view}:{fact:DispatchFact;view:LiveViewExt}):JSX.Element {
  useLocale()
  const {name,tip,showBadge}=receiptDisplay(fact,view)
  return <><span title={tip}>{name}</span>{showBadge&&<> <Tag tone="warn" data-sfl="official-badge">{t('官方余额','Official Balance')}</Tag></>}</>
}

type SessionProps={view:LiveViewExt;facts:SessionFacts}
export function SessionAccount({view,facts,preferred}:SessionProps&{preferred:LiveViewExt['endpoints'][number]|undefined}):JSX.Element|null {
  useLocale()
  const {inFlight:run,lastUsed}=facts
  const last=lastUsed&&isSettledState(lastUsed.state)?lastUsed:undefined
  const line=preferred?routeName(preferred.route,view):''
  const showDefault=preferred&&preferred.id===preferred.route+'-1'&&preferred.label===line
    &&view.endpointPlan.groups.some(g=>g.id===preferred.group&&isUnnamed(g.label,g))
    &&view.endpointPlan.groups.some(g=>g.route===preferred.route&&g.id!==preferred.group)
  const isPreferred=(f:DispatchFact)=>preferred!==undefined&&f.endpointId===preferred.id&&f.route===preferred.route
    &&f.bindingChanged!==true&&(!f.provider||!preferred.providerRef||f.provider===preferred.providerRef)
  const why=trOpt(routeReasonName(run?.routeReason))
  const same=run!==undefined&&isPreferred(run)
  const follows=run!==undefined&&!isPaygRoute(view,run.route)
  const end=same?t('，',','):t('。','.'), space=t('',' ') // A space inside the inline-block name would collapse.
  const full=preferred&&hasSharedAccountCache(preferred.route)?t('已满，优先换同线空闲号。','At capacity. An available account on this route gets priority.')
    :t('已满，后面的消息要等空位。','At capacity. New messages will wait for a slot.')
  return <>
    {run&&<p className="sfl-note sfl-auto-next sfl-session-now" data-sfl="session-now">
      {t('本会话正在用 ','This session is using ')}<span className="sfl-session-name"><FactName fact={run} view={view}/>{why?'':end}</span>{why?t(`（${why}）${end}`,` (${why})${end}`):''}{space}{same?t('也是首选账号。','also the preferred account.'):''}</p>}
    {preferred&&!same&&<p className="sfl-note sfl-auto-next" data-sfl="session-account">
      {run?t('首选账号还是 ','The preferred account is still '):t('本会话首选 ','This session prefers ')}
      <span className="sfl-session-name">{accountName(line,preferred.id,showDefault?t('默认账号','Default account'):endpointLabel(preferred.label,preferred))}{follows?t('，','.'):t('。','.')}</span>{space}
      {run?follows&&t('这次成功后才换。','The preference changes only if this request succeeds.')
        :<>{last&&!isPreferred(last)&&<>{t('上次请求用的是 ','The last request used ')}<span className="sfl-session-name"><FactName fact={last} view={view}/>{t('。','.')}</span>{space}</>}
          {preferred.state==='full'?full:t('空闲时不占名额。','An idle session uses no slots.')}</>}</p>}
  </>
}

/** Told of a line that takes no level (flash-model.ts lineEffort); the second is what earlier versions wrote down. */
const LINE_DEFAULT=['思考：这条线路不能选强度，用它的默认值','思考：按这条线路自己的默认（它不能指定思考强度）']
const LEVELS:Record<string,string>={'不思考':'Off','极低':'Minimal','低':'Low','中':'Medium','高':'High','很高':'Extra high','最高':'Max'}
function effortText(note:string):string {
  if(!isEn())return note
  if(!note.startsWith('思考：'))return tr(note)
  if(note==='思考：不指定强度（这条线路按用量扣费，免得多扣钱）')return 'Reasoning: Unspecified to avoid extra usage charges on this route.'
  const level=(s:string)=>Object.hasOwn(LEVELS,s)?LEVELS[s]!:tr(s)
  const reduced=/^思考：降到(.+)（你选的是“(.+)”，这条线路最高只有“(.+)”）$/.exec(note)
  if(reduced)return `Reasoning: Reduced to ${level(reduced[1]!)} (requested ${level(reduced[2]!)}, route maximum ${level(reduced[3]!)})`
  const raised=/^思考：(.+)（这条线路没有“(.+)”）$/.exec(note)
  if(raised)return `Reasoning: ${level(raised[1]!)} (${level(raised[2]!)} unavailable on this route)`
  return 'Reasoning: '+level(note.slice(3))
}
function effortNote(effort?:string):JSX.Element|null {
  if(!effort)return null
  if(!LINE_DEFAULT.includes(effort))return <span>{effortText(effort)}</span>
  const detail=t(effort,'Reasoning: This route uses its default effort and does not support custom levels.')
  return <span><span title={detail} aria-hidden="true">{t('思考：线路默认','Reasoning: Route default')}</span><SrOnly>{detail}</SrOnly></span>
}

/** 这一步自己会接着来的几种；密钥、权限、地区、模型名、欠费要人动手，照旧写去哪儿处理。 */
function formatRequestTime(at?:number){
  const d=new Date(at??NaN)
  const stamp=Number.isFinite(d.getTime())?clock(at,true):undefined
  if(!stamp)return undefined
  const day=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')
  const now=new Date(Date.now()),today=d.toDateString()===now.toDateString()
  const label=today?'':d.getFullYear()!==now.getFullYear()?day
    :isEn()?d.toLocaleDateString('en-US',{month:'short',day:'numeric'}):`${d.getMonth()+1}月${d.getDate()}日`
  return {d,stamp,day,label,text:label?`${label} ${stamp}`:stamp}
}

/** A receipt refers to the send, even when the slot was reserved before midnight. */
function RequestTime({at,inline=false}:{at?:number;inline?:boolean}):JSX.Element{
  const info=formatRequestTime(at)
  if(!info)return <span className="sfl-mute">—</span>
  const {d,stamp,day,label}=info
  return <time className={inline?'sfl-mute':'sfl-mute sfl-receipt-time'} dateTime={d.toISOString()} title={day+' '+stamp}>
    {label&&<>{label} {inline?null:<br/>}</>}{stamp}</time>
}

function ResultTag({fact}:{fact:DispatchFact}):JSX.Element {
  if(fact.state==='ok'&&fact.tokenLimit==='output')return <Tag tone="warn">{t('输出上限','Output limit')}</Tag>
  const tone=fact.state==='refused'?refusalTone(fact.refusal):stateTone(fact.state)
  return <Tag tone={tone}>{tr(stateText(fact.state))}</Tag>
}

/** The original message is deliberately absent. Both reasons belong to this same logical call. */
export function earlierRejectionHint(fact:DispatchFact|undefined,advice?:string):string|undefined {
  if(!fact?.earlierRejection||fact.state!=='refused'||!fact.refusal||fact.refusal==='request')return
  const reason=refusalName(fact.refusal,fact.provider)
  return t('先前有服务商拒绝了这条请求。','An earlier provider rejected this request. ')
    +(advice??t(`换线后仍未成功（${reason}）。`,`The latest attempt also failed (${reason}).`))
}

const GOES_ON:ReadonlySet<string|undefined>=new Set(['rate','quota','upstream','connect','request'])
/** 等待原因在选路区显示，这里只读本会话实际请求。 */
export function SentFacts({view,facts,waiting,told,inactive}:SessionProps&{waiting:boolean;told:LiveRoute|undefined;inactive?:boolean}):JSX.Element {
  useLocale()
  const run=facts.inFlight,last=facts.lastUsed,nextDiffers=run!==undefined&&facts.nextPick!=='auto'&&facts.nextPick!==run.route
  const lastLabel=last?.state==='ok'
    ?(inactive?t('上次智能订阅回复','Last Smart Subscription reply'):t('上次回答','Last reply'))
    :(inactive?t('上次智能订阅请求','Last Smart Subscription request'):t('上次对话请求','Last chat request'))
  const observed=view.projection?.lastReceipt
  const lastModel=last&&observed?.model&&last.endpointId===observed.endpointId&&last.provider===observed.provider
    &&last.at===observed.admittedAt?(knownModelId(observed.model)??(last.builtinModel?observed.model:t('未收录模型','Unlisted model'))):undefined
  // Do not tell the user to submit again while the router is already trying the next subscription.
  const refusal=last?.state==='refused'?trOpt(refusalName(last.refusal,last.provider,last.tokenLimit)):undefined
  const unanswered=last?.state==='refused'||last?.state==='unknown'
  const goesOn=last?.state==='unknown'||last?.state==='refused'&&GOES_ON.has(last.refusal)
  const doing=unanswered&&run?.routeReason==='retry'?t('正在换一条线路重试','Retrying on another route')
    :!goesOn?undefined:run?t('正在答','Answering'):waiting?t('正在排队','Queued'):undefined
  const advice=doing?(refusal?t(`上次被拒绝（${refusal}）。`,`Last request rejected (${refusal}). `):'')+doing+t('，不用重发。','. No need to resend.')
    :last&&last.route===told&&refusalStands(last,view)?undefined:trOpt(receiptHint(last,view))
  const hint=run||waiting?advice:earlierRejectionHint(last,advice)??advice
  const started=run?clock(run.at,true):undefined
  const hintTone:Tone=doing?'busy':last?.state==='refused'?refusalTone(last.refusal):'warn'
  const lastMissing=last!==undefined&&!nonnegative(last.input)&&!nonnegative(last.output)
  // The host can omit the main dispatch even when receipts or auxiliary requests are visible below.
  const showEmpty=!run&&!facts.auxiliaryInFlight&&!facts.auxiliaryLast&&view.receipts.length===0
  return <div className="sfl-facts">
    {!waiting&&<p data-sfl="in-flight" className={run?undefined:'sfl-sr'}>{run
      ?<><span className="sfl-fact-head"><span className="sfl-fact-main"><span className="sfl-fact-label">{t('正在用','In use')}</span> <FactName fact={run} view={view}/>
        {started&&<span className="sfl-mute">{t(`（${started} 开始）`,` (started at ${started})`)}</span>}</span>{' '}<Tag tone="busy">{t('在跑','Running')}</Tag></span>
        {(run.effort||nextDiffers)&&<>{' '}<span className="sfl-fact-meta">{effortNote(run.effort)}{run.effort&&nextDiffers?' ':null}{nextDiffers&&<span>{t('答完这条再换线路','Switching routes after this reply')}</span>}</span></>}</>
      :<span className="sfl-mute">{t('现在没有进行中的消息','No messages in progress')}</span>}</p>}
    {(last||showEmpty)&&<p data-sfl="last-used">{last
      ?<><span className="sfl-fact-head"><span className="sfl-fact-main"><span className="sfl-fact-label">{lastLabel}</span> <FactName fact={last} view={view}/></span>
        {last.state&&<>{' '}<ResultTag fact={last}/></>}</span>{' '}
        <span className="sfl-fact-meta"><span className={lastMissing?'sfl-mute':undefined}>{tr(tokenLine(last.input,last.output,last.cacheRead))}</span>
          {last.effort&&<>{' '}{effortNote(last.effort)}</>}
          {lastModel&&<span className="sfl-mute" data-sfl="last-sent"> · <RequestTime at={last.at} inline/> · <bdi>{lastModel}</bdi></span>}</span></>
      :<span className="sfl-mute">{view.earlierSubscription?t('这里仅列出本次打开对话后发出的请求。','This list only shows requests sent since you reopened this chat.'):t('还没有请求记录','No requests yet')}</span>}
      {hint&&<>{' '}<span className="sfl-fact-hint" data-tone={hintTone}>{hint}</span></>}</p>}
  </div>
}

/** 本地先筛选再分页，失败数同顶栏。 */
const RECEIPT_PAGE=10
const filterName=(key:ReceiptFilter)=>key==='all'?t('全部','All'):key==='main'?t('主请求','Main requests'):t('没成功','Unsuccessful')

type Source='jump-issues'|'jump-receipts'
export type IssueJump={current:((source:Source)=>void)|null}

function balanceChoice(r:LiveReceiptExt):string|undefined {
  if(!isOfficialBalanceRoute(r.route)||isAuxiliaryReceipt(r)||r.state==='unsent'||!Number.isFinite(r.sentAt))return undefined
  if(r.balancePick==='unavailable')return t('无可用订阅，自动选用余额','No eligible subscription. The balance was selected automatically.')
  if(r.balancePick==='full')return t('订阅没有可用空位，自动选用余额','No subscription slot was available. The balance was selected automatically.')
  if(r.balancePick==='specified')return t('按指定线路使用余额','The selected route uses this balance.')
  return undefined
}

/** 按本笔记录说明拒绝原因、等待时间、用量和选路原因。 */
function ReceiptDetail({receipt:r,context}:{receipt:LiveReceiptExt;context?:string}):JSX.Element|null {
  const missing=!nonnegative(r.input)&&!nonnegative(r.output),showUsage=!missing||isSettledState(r.state)
  const refusal=trOpt(refusalName(r.refusal,r.provider,r.tokenLimit)),reason=refusal?t('原因：','Reason: ')+refusal:r.state==='refused'?t('没记下原因','No reason recorded'):undefined
  const causeTone=r.state==='refused'?refusalTone(r.refusal):'warn',wait=trOpt(retryAfterText(r)),choice=balanceChoice(r)
  const why=choice??trOpt(routeReasonName(r.routeReason))
  const model=r.state==='unsent'?undefined:knownModelId(r.model)??(r.builtinModel===true?r.model:undefined)
  const estimate=allowanceEstimate(r,isEn()?'en':'zh')
  if(!showUsage&&!reason&&!wait&&!why&&!model)return null
  return <div className="sfl-receipt-tokens">
    {model&&<span className="sfl-mute" data-sfl="receipt-model">{t('模型','Model')} · <bdi>{model}</bdi></span>}
    {(reason||wait)&&<span className="sfl-receipt-cause">
      {reason&&<span className={causeTone==='bad'?'sfl-bad-text sfl-receipt-reason':'sfl-warn-text sfl-receipt-reason'}>{reason}</span>}
      {reason&&wait?' ':null}{wait&&<span className="sfl-receipt-retry" data-sfl="retry-after">{wait}</span>}</span>}
    {(reason||wait)&&(showUsage||why)?' ':null}
    {(showUsage||why)&&<span className="sfl-receipt-meta">
      {showUsage&&<span className={missing?'sfl-mute':undefined}>{tr(tokenLine(r.input,r.output,r.cacheRead))}</span>}
      {showUsage&&why?' ':null}{why&&<span className="sfl-receipt-why" data-sfl={choice?'balance-pick':'route-reason'}>{why}</span>}</span>}
    {estimate&&<details className="sfl-topo-details" data-sfl={estimate.detail?'receipt-estimate':'receipt-unpriced'}>
      <summary aria-label={context?`${estimate.summary} · ${context}`:undefined}>{estimate.summary}</summary>
      <span>{estimate.basis}</span>
    </details>}
  </div>
}

/** 只在点击时聚焦，下一帧若用户已滚动则不再补位。 */
function revealReceipts(list:HTMLElement|null,title:HTMLElement|null):void {
  const body=list?.closest<HTMLElement>('.sfl-body')
  if(!list||!title||!body)return
  let placed:number|undefined
  const place=()=>{
    const r=list.getBoundingClientRect(),b=body.getBoundingClientRect()
    if(r.width===0&&r.height===0)return
    if(r.top>=b.top&&r.bottom<=b.bottom)return
    body.scrollTop=Math.max(0,body.scrollTop+r.top-b.top-8)
    placed=body.scrollTop
  }
  place()
  title.focus({preventScroll:true})
  const doc=title.ownerDocument
  doc.defaultView?.requestAnimationFrame?.(()=>{
    if(title.isConnected&&doc.activeElement===title&&(placed===undefined||body.scrollTop===placed))place()
  })
}

type SummaryProps={rows:LiveReceiptExt[];position:HomePosition;view:LiveViewExt}

/** Use only the matching account's latest measured allowance. Never replace the typed amount. */
function Reading({value,fmt,en}:{value:BalanceCapacity;fmt:Intl.NumberFormat;en:boolean}):JSX.Element {
  const {label,checkedAt,remaining,allowance,plan:p}=value
  const money=(n:number)=>n>0&&n<0.01?'<US$0.01':'US$'+n.toFixed(2).replace(/\.00$/,'')
  return <div data-sfl="allowance-reading" className="sfl-rows" style={{overflowWrap:'anywhere',minWidth:0}}>
    <b>{p.plan} · {label}</b>
    <span>{t('本期剩余 ','Remaining ')}<b>{money(remaining)}</b>
      {allowance!==undefined&&t('，本期总额 '+money(allowance),' of '+money(allowance)+' this period')}
      {' · '}<time className="sfl-note" dateTime={new Date(checkedAt).toISOString()}>{t('查于 ','Checked ')}{clock(checkedAt,true)}</time>
    </span>
    {remaining===0?<span>{t('本期套餐额度已用完。','This period’s included allowance is used up.')}</span>:
      <span>{t('闲时约 ','Off-peak ≈ ')}<b>{fmt.format(remaining*p.standard)}</b>
        {t('，高峰约 ',' · Peak ≈ ')}<b>{fmt.format(remaining*p.peak)}</b>{en?' tokens':' token'}</span>}
    <small className="sfl-note">
      {t(`仅按本会话该账号的 ${p.samples} 条请求试算，未计入加购额度。`,
        `Based on ${p.samples} requests to this account in this chat. Excludes purchased credit.`)}
      {p.assumedMisses>0&&t('缺少缓存读数时按未命中估算。',' Missing cache counts are treated as misses.')}
    </small>
  </div>
}

function rateDate(date:string):JSX.Element {
  return <time dateTime={date} style={{whiteSpace:'nowrap'}}>{date}</time>
}

/** The clock stops on collapse. The draft lives only while this chat's panel stays open. */
function Capacity({rows,position,view}:SummaryProps):JSX.Element|null {
  const en=useLocale()==='en',now=usePlanNow(),inputId=useId()
  const [amount,setAmount]=useState(position.allowance?.amount??'1')
  const [includeAux,setIncludeAux]=useState(position.allowance?.includeAux??false)
  useLayoutEffect(()=>{position.allowance={amount,includeAux}},[position,amount,includeAux])
  const combined=rows.some(isAuxiliaryReceipt)?allowanceReport(rows,now,'with-auxiliary'):undefined
  const canInclude=combined?.plans.some(p=>p.auxiliarySamples>0)
  const {plans,expired}=includeAux&&canInclude&&combined?combined:allowanceReport(rows,now)
  const accounts=(view.accounts??[]).map(account=>({...account,label:displayGroupLabel(account.label,account)}))
  const readings=balanceCapacity({...view,accounts},rows,now,!!(includeAux&&canInclude))
  // A reading can expire between the minute ticks used by the rate schedule.
  const nextExpiry=Math.min(...readings.map(r=>r.expiresAt))
  const [,refresh]=useState(0)
  useEffect(()=>{
    if(!Number.isFinite(nextExpiry))return
    const timer=setTimeout(()=>refresh(i=>i+1),Math.max(0,nextExpiry-Date.now()))
    return ()=>clearTimeout(timer)
  },[nextExpiry])
  const outdated=expired.length?<p className="sfl-note" role="status" data-sfl="allowance-expired">
    {expired.join(en?', ':'、')} · {t('单价资料已过期，暂停试算。请更新插件或查看供应商价格。','Rate data expired. Estimates are paused. Update the plugin or check the provider’s rates.')}
  </p>:null
  if(!plans.length)return outdated
  const value=amount.trim(),valid=/^(?:[0-9]{1,9}(?:\.[0-9]{0,2})?|\.[0-9]{1,2})$/.test(value)&&Number(value)>0
  const fmt=new Intl.NumberFormat(en?'en-US':'zh-CN',{notation:'compact',maximumSignificantDigits:3})
  const total=(unit:number)=>fmt.format(unit*Number(value))
  const asOf=plans.every(p=>p.asOf===plans[0]!.asOf)?plans[0]!.asOf:undefined
  const partial=plans.some(p=>p.samples<p.eligible)
  return <div data-sfl="allowance-capacity" className="sfl-rows" style={{marginTop:8}}>
    {readings.map(value=><Reading key={value.group} value={value} fmt={fmt} en={en}/>)}
    <label className="sfl-topo-ep">
      <b>{readings.length?t('自填额度试算（US$）','Manual estimate (US$)'):t('试算套餐额度（US$）','Plan allowance (US$)')}</b>
      <input className="sfl-input" style={{width:96}} id={inputId} value={amount} inputMode="decimal" autoComplete="off"
        onChange={e=>setAmount(e.currentTarget.value)} aria-invalid={!valid} aria-describedby={inputId+'-note'}
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.stopPropagation()}}}/>
    </label>
    {canInclude&&<label className="sfl-note" style={{display:'flex',alignItems:'start',gap:5}}>
      <input type="checkbox" id={inputId+'-aux'} checked={includeAux} onChange={e=>setIncludeAux(e.currentTarget.checked)}/>
      {t('计入同套餐、同型号的辅助请求（标题和摘要等）','Include titles and summaries for the same plan and model')}
    </label>}
    {valid?<output htmlFor={canInclude?inputId+' '+inputId+'-aux':inputId} className="sfl-rows">
      {plans.map(p=><span key={p.plan}>
        <b>{p.plan}</b> · {p.busy?t('当前高峰','Peak now'):t('当前闲时','Off-peak now')}<br/>
        {t('闲时约 ','Off-peak ≈ ')}<b>{total(p.standard)}</b>{t('，高峰约 ',' · Peak ≈ ')}<b>{total(p.peak)}</b> token{en?'s':''}
        {p.nextAt!==undefined&&<><br/><time className="sfl-note" data-sfl="allowance-change" dateTime={new Date(p.nextAt).toISOString()}>
          {en?(p.busy?'Peak ends ':'Peak starts ')+localBoundary(p.nextAt,true)
            :'本地 '+localBoundary(p.nextAt,false)+(p.busy?' 恢复闲时':' 进入高峰')}
        </time></>}
        <br/><span className="sfl-note" title={tokens(p.total)+' tokens'}>
          {en?`Based on ${p.samples}/${p.eligible} Flash requests · ${fmt.format(p.total)} tokens`
            :`采用 ${p.samples}/${p.eligible} 条 Flash 记录，共 ${fmt.format(p.total)} token`}
          {p.auxiliarySamples>0&&t(`，含 ${p.auxiliarySamples} 条辅助请求`,
            `, including ${p.auxiliarySamples} auxiliary ${p.auxiliarySamples===1?'request':'requests'}`)}
          {p.assumedMisses>0&&t(`。其中 ${p.assumedMisses} 条缺少缓存读数，按未命中估算。`,
            `. Assumed no cache hits for ${p.assumedMisses} ${p.assumedMisses===1?'request':'requests'} with no cache reading.`)}
          {!asOf&&<>{t(' · 参考价 ',' · Rates ')}{rateDate(p.asOf)}</>}
        </span>
      </span>)}
    </output>:<p role="status" className="sfl-bad-text">{t('请填正数，最多两位小数。','Enter a positive amount with up to two decimal places.')}</p>}
    {outdated}
    <p className="sfl-note" id={inputId+'-note'}>
      {includeAux&&canInclude?t('按本会话的输入、缓存命中和输出比例估算。','Based on this chat’s input, cache hits and output. ')
        :t('按本会话的输入、缓存命中和输出比例估算，未计入标题和摘要。','Based on this chat’s input, cache hits and output, excluding titles and summaries. ')}
      {t('套餐额度与实付月费不同，仍受时段限额约束。','Plan allowance differs from the fee paid. Usage limits still apply.')}
      {partial&&t('用量不全或计数存疑的记录未计入。',' Records with incomplete or inconsistent usage are excluded.')}
      {asOf&&<>{t('参考价日期 ',' Rates dated ')}{rateDate(asOf)}</>}
    </p>
  </div>
}

function SessionMetrics({rows,view,position}:SummaryProps):JSX.Element|null {
  const m=summarizeRequests(rows,view.channels)
  return m.completed<2&&!m.limited?null:<SessionSummary view={view} rows={rows} metrics={m} position={position}/>
}

function SessionSummary({rows,metrics:m,position,view}:SummaryProps&{metrics:ReturnType<typeof summarizeRequests>}):JSX.Element {
  const [open,setOpen]=useState(false)
  const partial=m.reported<m.measured
  const cache=m.percent===undefined?t('没有缓存数据','No cache data')
    :m.percent===0&&m.hits>0?t(tokens(m.hits)+' 个 token 来自缓存',`${tokens(m.hits)} cached ${m.hits===1?'token':'tokens'}`)
    :(partial?t('至少 ','At least '):'')+m.percent+t('% 来自缓存','% cached')
  return <details className="sfl-topo-details" data-sfl="session-metrics" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{t('订阅对话','Subscription chat')} · {cache}{m.limited>0?t(` · 限流 ${m.limited} 次`,` · Rate limited ${m.limited} ${m.limited===1?'time':'times'}`):''}</summary>
    <p className="sfl-note">
      {isEn()?<>
        {m.capped?<>In the last 30 requests, subscriptions returned {m.completed} replies excluding titles and summaries. {m.capped} reached the output limit.</>
          :<>Subscriptions completed {m.completed} of the last 30 requests, excluding titles and summaries.</>}
        {m.measured>0&&<>{' '}Input tokens across {m.measured} {m.measured===1?'request':'requests'}: {tokens(m.input)}. Cache data was available for {m.reported}{m.reported>0?', with '+tokens(m.hits)+' tokens read from cache':''}.</>}
        {partial&&<> Cache use is unknown for requests without cache data.</>}
        {m.limited>0&&<> Only provider rejections count toward rate limits. Queued requests are excluded.</>}
      </>:<>
      {m.capped?<>最近 30 条记录里，订阅返回了 {m.completed} 条回答，其中 {m.capped} 条达到输出上限，不算标题和摘要。</>
        :<>最近 30 条记录里，订阅答完了 {m.completed} 条，不算标题和摘要。</>}
      {m.measured>0&&<>其中 {m.measured} 条共输入 {tokens(m.input)} 个 token，{m.reported} 条有缓存数据{m.reported>0?'，从缓存读了 '+tokens(m.hits)+' 个':''}。</>}
      {partial&&<>没有缓存数据的，不知道用没用上缓存。</>}
      {m.limited>0&&<>限流只算被服务商拒绝的，排队不算。</>}
      </>}
    </p>
    {open&&<Capacity rows={rows} view={view} position={position}/>}
  </details>
}

/** 进管理页前保留筛选和展开，只在用户主动点击入口时跳到标题。 */
export function ReceiptList({view,facts,sets,jump,position}:SessionProps&{sets:ReceiptSets;jump:IssueJump;position:HomePosition}):JSX.Element {
  useLocale()
  const [filter,setFilter]=useState<ReceiptFilter>(position.filter)
  const [expanded,setExpanded]=useState(position.more)
  const [request,setRequest]=useState<{source:Source}>()
  useLayoutEffect(()=>{position.filter=filter;position.more=expanded},[filter,expanded,position])
  const listId=useId()
  const rootRef=useRef<HTMLDivElement>(null)
  const titleRef=useRef<HTMLParagraphElement>(null)
  const focusTitle=useRef(false)
  const landed=useRef<Source|null>(null)
  useLayoutEffect(()=>{
    if(!focusTitle.current)return
    focusTitle.current=false
    titleRef.current?.focus()
  })
  useLayoutEffect(()=>{
    const go=(source:Source)=>{
      if(source==='jump-issues'){setFilter('issues');setExpanded(false)}
      setRequest({source})
    }
    jump.current=go
    return ()=>{if(jump.current===go)jump.current=null}
  },[jump])
  useLayoutEffect(()=>{
    if(!request)return
    revealReceipts(rootRef.current,titleRef.current)
    landed.current=titleRef.current?.ownerDocument.activeElement===titleRef.current?request.source:null
  },[request])
  const {all,mainRows,issueRows}=sets
  const keyStateRef=useRef<ReceiptKeyState>({entries:[],seq:0})
  const reconciled=reconcileReceiptKeys(keyStateRef.current,all)
  useLayoutEffect(()=>{keyStateRef.current=reconciled.state},[reconciled.state])
  const offerMain=mainRows.length>0&&mainRows.length<all.length
  const offerIssues=issueRows.length>0&&issueRows.length<all.length
  const showFilters=all.length>0&&(offerMain||offerIssues||filter!=='all')
  const matched=filter==='main'?mainRows:filter==='issues'?issueRows:all
  const rows=expanded?matched:matched.slice(0,RECEIPT_PAGE)
  const rest=matched.length-RECEIPT_PAGE
  const aux=facts.auxiliaryInFlight??facts.auxiliaryLast
  const auxAlreadyListed=aux!==undefined&&all.slice(0,RECEIPT_PAGE).some(r=>isAuxiliaryReceipt(r)&&r.endpointId===aux.endpointId)
  const showAuxBanner=aux!==undefined&&!auxAlreadyListed
  const choose=(next:ReceiptFilter)=>{
    if(next===filter)return
    if(next==='all'&&!offerMain&&!offerIssues)focusTitle.current=true
    setFilter(next)
    setExpanded(false)
  }
  const filterButton=(key:ReceiptFilter,count?:number)=><button type="button" className="sfl-btn sfl-receipt-filter"
    data-sfl={'receipt-filter-'+key} aria-pressed={filter===key} onClick={()=>choose(key)}>
    {filterName(key)}{count!==undefined&&<> <span className="sfl-receipt-filter-n" data-tone={key==='issues'&&count>0?'warn':undefined}>{count}</span><SrOnly>{t(' 条',count===1?' request':' requests')}</SrOnly></>}
  </button>
  // 标题获得焦点后 Shift+Tab 直接返回刚才的入口。
  const backToJump=(e:KeyboardEvent<HTMLParagraphElement>)=>{
    if(!landed.current||e.key!=='Tab'||!e.shiftKey||e.nativeEvent.isComposing)return
    const btn=e.currentTarget.closest('.sfl-panel')?.querySelector<HTMLElement>(`button[data-sfl="${landed.current}"]`)
    if(!btn)return
    e.preventDefault()
    btn.focus()
  }
  return <div className="sfl-receipts" ref={rootRef} data-sfl="receipts" data-sfl-filter={filter}>
    <div className="sfl-receipts-head" data-sfl-base="">
      <p className="sfl-receipts-title" ref={titleRef} tabIndex={-1} data-sfl="receipts-title"
        onFocus={e=>{e.currentTarget.tabIndex=0}} onBlur={e=>{e.currentTarget.tabIndex=-1;landed.current=null}}
        onKeyDown={backToJump}>
        {t('最近的请求','Recent requests')}{rows.length>0?t(`（显示 ${rows.length} 条）`,` (showing ${rows.length})`):''}{filter!=='all'&&<SrOnly>{t('，只看',', filtered by ')}{filterName(filter)}</SrOnly>}</p>
      {showFilters&&<div className="sfl-receipt-filters" role="group" aria-label={t('筛选最近的请求','Filter recent requests')} data-sfl="receipt-filters">
        {filterButton('all',all.length)}
        {(offerMain||filter==='main')&&filterButton('main')}
        {(offerIssues||filter==='issues')&&filterButton('issues',issueRows.length)}
      </div>}
    </div>
    {filter!=='issues'&&<SessionMetrics rows={all} view={view} position={position}/>}
    {showAuxBanner&&<p className="sfl-aux" data-sfl="auxiliary">
      {t('标题、摘要等：','Titles, summaries and more: ')}<FactName fact={aux} view={view}/>{t('，',', ')}
      {facts.auxiliaryInFlight?t('在跑','Running'):tr(stateText(aux.state))}{t('，不算对话',', excluded from chat totals')}</p>}
    {filter!=='all'&&all.length>0&&matched.length===0&&<p className="sfl-note" role="status" data-sfl="receipt-filter-empty">
      {t(`这一类没有记录。点「全部」看全部 ${all.length} 条。`,`No matching requests. Select All to see all ${all.length}.`)}</p>}
    {rows.length>0&&(()=>{
      const items=rows.map(r=>{
        const isAux=isAuxiliaryReceipt(r),disp=receiptDisplay(r,view),at=r.sentAt??r.at
        const base=[disp.name,formatRequestTime(at)?.text].filter(Boolean).join(' · ')
        return {r,isAux,disp,at,base}
      })
      const totals=new Map<string,number>(),seen=new Map<string,number>()
      for(const it of items)totals.set(it.base,(totals.get(it.base)??0)+1)
      return <ol id={listId}>{items.map(({r,isAux,disp:{name,tip,showBadge},at,base})=>{
        const nth=(seen.get(base)??0)+1
        seen.set(base,nth)
        const context=(totals.get(base)??0)>1?`${base} · ${t(`第 ${nth} 条`,`#${nth}`)}`:base
        return <li key={reconciled.keys.get(r)??r.rowKey} data-sfl="receipt-row" data-sfl-aux={isAux?'true':undefined}>
          <RequestTime at={at}/>
          <span className="sfl-receipt-summary">
            <span className="sfl-receipt-head" title={tip}>{isAux&&<span className="sfl-mute">{t('标题、摘要等 · ','Titles, summaries and more · ')}</span>}{name}</span>
            <span className="sfl-receipt-tags">{showBadge&&<> <Tag tone="warn" data-sfl="receipt-official">{t('官方余额','Official Balance')}</Tag></>}<ResultTag fact={r}/></span>
          </span>
          <ReceiptDetail receipt={r} context={context}/>
        </li>
      })}</ol>
    })()}
    {rest>0&&<button type="button" className="sfl-btn sfl-receipt-more" data-sfl="receipt-more"
      aria-expanded={expanded} aria-controls={listId} onClick={e=>{
        const btn=e.currentTarget
        // Folding the list moves this button up: keep it in view so focus is not left off screen.
        if(expanded)btn.ownerDocument.defaultView?.requestAnimationFrame?.(()=>btn.scrollIntoView?.({block:'nearest'}))
        setExpanded(!expanded)
      }}>{expanded?t('收起','Show less'):t('再显示 '+rest+' 条',`Show ${rest} more`)}</button>}
  </div>
}
