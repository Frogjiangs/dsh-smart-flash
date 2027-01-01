/** Presentational subcomponents extracted from `client-home.tsx` (QuotaBlock, GlobalBar, ShareMode, CredentialSettings). */
import {useId,useLayoutEffect,useRef,useState,type CSSProperties,type JSX,type MouseEventHandler} from 'react'
import {isEn,t,tr,trOpt} from './client-i18n.ts'
import {lineAccount,remainNow,remainText,shortWindow,type CapacitySummary,type LiveViewExt} from './client-live.tsx'
import type {OpenManage,PanelProps} from './client-panel-types.ts'
import {IDLE_LABEL,IDLE_WHY,NOT_READ,UNREAD_CELL,credentialProblem,quotaTiming,type CellKind,type QuotaLine} from './client-quota.ts'
import {shareModeLabel} from './client-share.tsx'
import {SUBSCRIPTION_PROVIDER_COUNT} from './profiles/builtin.ts'
import {ChevronIcon,Switch,useOverflowTitle} from './client-ui.tsx'
import {Savings} from './client-savings.tsx'
import {clock} from './client-health.ts'
import {localBoundary,usePlanNow} from './client-plan-guide.tsx'

function KindBar({kind,left=0}:{kind:CellKind;left?:number|undefined}):JSX.Element {
  return <span className="sfl-qbar" data-kind={kind} style={{'--sfl-fill':left.toFixed(1)+'%'} as CSSProperties} aria-hidden="true"><i/></span>
}

export interface CredentialRepair {
  open:(doc:Document,failed:()=>void)=>Promise<void>
  blocked:boolean
}

function CredentialSettings({account,repair}:{account:string;repair:CredentialRepair}):JSX.Element {
  const noteId=useId()
  const [manual,setManual]=useState(false)
  const helpRef=useRef<HTMLSpanElement>(null)
  useLayoutEffect(()=>{if(manual)helpRef.current?.scrollIntoView?.({block:'nearest'})},[manual])
  const [opening,setOpening]=useState(false)
  const openingRef=useRef(false)
  const disabled=repair.blocked||opening
  const note=manual
    ?t('请点左下角「更多 → 设置 → 模型」核对密钥，改好后自动恢复。','Go to bottom-left “More → Settings → Models” to check the key; recovery is automatic.'):undefined
  return <>
    <button type="button" className="sfl-btn" data-sfl="credential-settings"
      aria-label={t('去模型设置，检查'+account+'的密钥',`Open model settings to check ${account}’s key`)} aria-describedby={note?noteId:undefined}
      aria-disabled={disabled||undefined} aria-busy={opening||undefined}
      onClick={async e=>{
        // Two activations in the same frame must share the first attempt's busy state.
        if(disabled||openingRef.current)return
        openingRef.current=true
        const button=e.currentTarget
        setOpening(true)
        setManual(false)
        try {
          await repair.open(button.ownerDocument,()=>{
            if(!button.isConnected)return
            setManual(true)
            if(button.ownerDocument.activeElement===button.ownerDocument.body)button.focus()
          })
        } finally {openingRef.current=false;setOpening(false)}
      }}>{opening?t('正在打开…','Opening…'):t('去模型设置','Model settings')}</button>
    {note&&<span ref={helpRef} id={noteId} role="status" className="sfl-note" data-sfl="credential-help">{note}</span>}
  </>
}

const truncate={minWidth:0,overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis'} as const

function OverflowSpan({text,className,style,'data-sfl':marker,'aria-hidden':hidden}:{
  text:string;className?:string|undefined;style?:CSSProperties;'data-sfl'?:string|undefined;'aria-hidden'?:true
}):JSX.Element {
  const ref=useOverflowTitle<HTMLSpanElement>(text)
  return <span ref={ref} className={className} style={style} data-sfl={marker} aria-hidden={hidden}>{text}</span>
}

function AccountAdjustButton({label,ariaLabel,onClick}:{
  label:string;ariaLabel:string;onClick:MouseEventHandler<HTMLButtonElement>
}):JSX.Element {
  const ref=useOverflowTitle<HTMLButtonElement>(label)
  return <button ref={ref} type="button" className="sfl-acct-btn" data-sfl="adjust-account" style={{height:24,lineHeight:'24px'}}
    aria-label={ariaLabel} onClick={onClick}>{label}<span aria-hidden="true"
      style={{display:'inline-block',marginLeft:2,verticalAlign:-2,color:'var(--sfl-mute)'}}><ChevronIcon/></span></button>
}
/** 首字和速度各占一格，靠右对齐，每一行都落在同一个位置，竖着就能比。没测到的留空。第二格放得下「单路 230 tok/s」。 */
const SPEED={display:'grid',flex:'none',gridTemplateColumns:'4.6em 6.6em',columnGap:6,textAlign:'right',whiteSpace:'nowrap'} as const
/** 一个账号两行：上面是名字和余量，下面左边是在做什么、为什么没派活，右边是缓存、首字和速度。名字独占一格，点它去调这个账号。 */
export function QuotaBlock({line,repair,openManage}:{line:QuotaLine;repair?:CredentialRepair;openManage:OpenManage}):JSX.Element {
  const cols={'--sfl-cols':Math.max(1,line.columns.length)} as CSSProperties
  const hasFirst=line.accounts.some(a=>a.speed?.first),hasSingle=line.accounts.some(a=>a.speed?.single)
  const speedStyle:CSSProperties=isEn()
    ?{...SPEED,gridTemplateColumns:hasFirst&&hasSingle?'auto auto':hasSingle?'0 auto':'auto 0',columnGap:hasFirst&&hasSingle?6:0}
    :hasFirst&&hasSingle?SPEED
    :hasSingle?{...SPEED,gridTemplateColumns:'0 6.6em',columnGap:0}
    :{...SPEED,gridTemplateColumns:'4.6em 0',columnGap:0}
  const [why,setWhy]=useState<string>()
  const {planWindow}=line
  const now=usePlanNow(planWindow!==undefined)
  const {validity,timing,expired,busy,estimate}=quotaTiming(line,now)
  const next=timing?.nextAt
  const boundary=next!==undefined&&validity&&next<validity.expires?next:undefined
  const until=planWindow?(timing?.busy?clock(boundary):undefined):line.peakUntil
  const nextTime=boundary===undefined?undefined:<time dateTime={new Date(boundary).toISOString()}>{localBoundary(boundary,isEn())}</time>
  const nextChange=timing?.nextBusy?t('进入高峰','Peak starts'):t('恢复平时','Peak ends')
  const estimated=expired?t('时段资料已过期，自动避峰仍按 2 倍处理','Rate data expired. Peak avoidance still assumes 2×')
    :t('实际倍率待核实，避峰按 2 倍计算','Actual rate unconfirmed. Peak avoidance assumes 2×')
  const peakTip=busy?(estimate?estimated:t('2× 峰时：现在用量按 2 倍算','2× Peak: usage currently counts at 2×'))+(until?t('，到 ',', until ')+until:'')
    :expired?t('套餐时段资料已过期','Plan schedule is outdated'):undefined
  const peak=expired?t('套餐时段资料过期','Plan schedule outdated')
    :busy&&(estimate?t('预估 2×','Est. 2×'):planWindow?t('2× 峰时套餐扣额','2× plan quota (peak)'):t('2× 峰时','2× Peak'))+
      (!planWindow&&until?t(' · 到 ',' · until ')+until:'')
  const rate=peak||(timing?t(`平时 · 套餐扣额 ×${timing.multiplier}`,`Off-peak · ${timing.multiplier}× plan quota`):undefined)
  const rateRef=useRef<HTMLSpanElement>(null)
  useLayoutEffect(()=>{
    // Keep the focused note in the panel's Tab order until the user leaves it.
    const note=rateRef.current
    if(!peak&&note&&note.ownerDocument.activeElement===note)note.tabIndex=0
  },[peak])
  const rateNote=rate&&<span ref={rateRef} className={peak?'sfl-peak':undefined} tabIndex={peak?0:-1} role="note" aria-label={peakTip}
    data-tone={peak?'warn':undefined} data-sfl={peak?'peak-badge':'plan-rate'}
    data-sfl-peak={peak?(expired?'expired':'2'):undefined} data-sfl-tip={peakTip}
    onBlur={e=>{if(!peak)e.currentTarget.tabIndex=-1}}>{rate}</span>
  const sharedTip=line.shared?t('共享池：同线账号共用缓存，满了直接换另一个','Shared pool: accounts on this route share cache and fail over when full'):undefined
  return <div className="sfl-qline" role="group" aria-label={[line.speech,peakTip,sharedTip].filter(Boolean).join(t('；','; '))} data-sfl-line={line.route} data-sfl-mode={line.mode} data-sfl-pace={line.pace?'true':undefined}>
    <div className="sfl-qhead" data-sfl-base="">
      <b aria-hidden="true">{line.name}</b>
      {line.scope&&<OverflowSpan text={tr(line.scope)} aria-hidden={true} style={{...truncate,flex:'0 2 auto'}}/>}
      {!planWindow&&rateNote}
      {line.shared&&<span className="sfl-shared" tabIndex={0} role="note" aria-label={sharedTip} data-sfl="shared-pool" data-sfl-tip={sharedTip}>{t('共享池','Shared pool')}</span>}
      <span className="sfl-qpool" aria-hidden="true" data-sfl="pool" data-kind={line.poolKind}>
        {line.pool!==undefined?<>{t('余 ','Left ')}<b>{remainText(line.pool)}</b></>:line.note?tr(line.note.text):t(NOT_READ,'No usage data yet')}</span>
    </div>
    {planWindow&&<div className="sfl-note" data-sfl="plan-window"
      style={{position:'relative',display:'flex',alignItems:'baseline',flexWrap:'wrap',gap:'2px 8px',minWidth:0,overflowWrap:'anywhere'}}>
      {rateNote}
      {!timing&&!expired&&<span>{t('该模型的分时扣额待核实','Time-based quota for this model is unconfirmed')}</span>}
      {nextTime&&<span>{isEn()?<>{nextChange} {nextTime}</>:<>本地 {nextTime} {nextChange}</>}</span>}
    </div>}
    {line.pool!==undefined&&<KindBar kind={line.poolKind} left={line.pool}/>}
    {line.accounts.length>0&&<ul className="sfl-qrows" style={cols} aria-label={line.accounts.some(a=>a.speed?.single)?t('各账号的单路速度按一条请求计算','Per-account single-stream speed is measured per request'):undefined}>
      {(line.columns.length>0||line.pace)&&<li className="sfl-qrow sfl-qcols" data-sfl-base="" aria-hidden="true"><span/>{line.columns.map(c=><span key={c} data-sfl-column={c}>{shortWindow(c)}</span>)}{line.pace&&line.mode==='money'&&<span/>}{line.pace&&<span data-sfl="pace-head">{t('预计','Est.')}</span>}</li>}
      {line.accounts.map(a=>{
        if(a.finishing)return <li key={a.group} data-sfl="finishing" className="sfl-note" style={{gridColumn:'1 / -1'}}>{a.speech}</li>
        const fix=credentialProblem(a.health)?repair:undefined,ask=a.health.code==='confirm',review=a.health.code==='billing'
        const {inFlight:flightNum,limit,speed,cache,idleReason}=a
        const over=flightNum!==undefined&&limit!==undefined&&flightNum>limit
        const slow=speed?.quality==='degraded',rawWord=a.word?.text||a.health.text||'—',word=tr(rawWord),tone=a.word?.tone??a.health.tone
        const hasRunPrefix=/^(?:在跑|已满)/.test(rawWord)||/^(?:Running|Full)\b/.test(word),acctLabel=a.label
        // 前面的状态词已经说了额度用完、限流或故障，就不再说一遍。
        const idle=idleReason===a.health.code||a.health.code==='manual'?undefined:idleReason
        const idleWhy=idle==='peak-2x'&&line.peakEstimate?estimated:idle&&IDLE_WHY[idle]
        const cap=limit===undefined||flightNum===undefined?undefined:flightNum===0
          ?t('在跑 0 条，上限 '+limit+' 条','No requests running, limit '+limit):t('上限 '+limit+' 条','Limit '+limit)
        const waiting=over?t(`等 ${flightNum-limit} 条结束`,`Waiting for ${flightNum-limit} to finish`):undefined
        const spoken=[a.speech,cap,waiting,cache?.text,
          idleWhy?t('没派活，'+idleWhy,'Not dispatched: '+tr(idleWhy)):slow&&t('最近比平时慢','Slower than usual lately'),trOpt(speed?.speech),trOpt(a.pace?.speech)].filter(Boolean).join(t('，',', '))
        return <li key={a.group} className={fix||ask?'sfl-qrow sfl-key-repair':'sfl-qrow'} data-sfl-account={a.group} data-sfl-base="" data-kind={a.kind} style={{minHeight:58,alignItems:fix||ask?undefined:'baseline'}}
        data-sfl-left={a.left===undefined?'unknown':String(remainNow(a.left))}
        data-sfl-inflight={flightNum===undefined?undefined:String(flightNum)}
        data-sfl-limit={a.limit===undefined?undefined:String(a.limit)}>
        <span className="sfl-qname">
          <span style={{display:'flex',minWidth:0}}>{fix?<OverflowSpan text={acctLabel} style={truncate} aria-hidden={true}/>
            :<AccountAdjustButton label={acctLabel} ariaLabel={t(`调整 ${a.label}`,`Configure ${acctLabel}`)} onClick={e=>openManage({group:a.group},e)}/>}</span>
        </span>
        <span className="sfl-qmetrics" aria-hidden="true" style={{order:1,flex:'1 0 100%'}}>
          <span className="sfl-qname" style={{flex:'1 1 auto'}}>
            <b className="sfl-qword" aria-hidden="true" data-sfl="account-word" data-tone={tone} style={tone==='bad'?{color:'var(--sfl-bad-ink)'}:undefined}>{word}</b>
            {flightNum!==undefined&&limit!==undefined&&<span className={over?'sfl-qcap sfl-warn-text':'sfl-qcap'}
              data-sfl="account-cap" data-sfl-inflight={flightNum} data-sfl-limit={limit} data-separate={!hasRunPrefix||undefined}>{hasRunPrefix?`${flightNum}/${limit}`:`${t('在跑','Running')} ${flightNum}/${limit}`}</span>}
            {waiting&&<span className="sfl-warn-text">{waiting}</span>}
            {idle&&<span data-sfl="idle-reason" data-sfl-idle-reason={idle} aria-hidden="true">{tr(IDLE_LABEL[idle])}</span>}
          </span>
          {(cache||speed)&&<span className="sfl-qright">
            {cache&&<span data-sfl="account-cache" data-sfl-samples={cache.samples} data-bleed={cache.low||undefined}
              data-tone={cache.low?'warn':undefined}>{tr(cache.text)}</span>}
            {!idle&&slow&&<span className="sfl-warn-text" aria-hidden="true">{t('较慢','Slow')}</span>}
            {(hasFirst||hasSingle)&&<span className={slow?'sfl-warn-text':undefined} style={speedStyle} data-sfl={speed?'account-speed':undefined}
              data-sfl-quality={speed?.quality} aria-hidden="true"><span>{trOpt(speed?.first)}</span><span>{trOpt(speed?.single)}</span></span>}
          </span>}
        </span>
        {fix?<CredentialSettings account={a.label} repair={fix}/>:ask||review?<button type="button" className="sfl-btn" data-sfl={review?'review-billing':'confirm-account'}
          aria-label={review?t(`核对账号 ${acctLabel}`,`Review account ${acctLabel}`):t(`去确认 ${acctLabel}`,`Confirm ${acctLabel}`)}
          onClick={e=>openManage({group:a.group},e)}>{review?t('核对账号','Review account'):t('去确认','Confirm')}</button>:<>
        {a.unread||a.quotaNote?<span className="sfl-qcell" data-sfl="remain-unread" style={{gridColumn:'span '+Math.max(1,line.columns.length),whiteSpace:'normal'}} aria-hidden="true">{a.quotaNote??t(UNREAD_CELL,'Quota pending')}</span>
          :a.windows.map(w=><span key={w.key} className="sfl-qcell" data-sfl-window={w.key} data-tight={w.tight||undefined} data-label={tr(w.name)} data-kind={w.kind} aria-hidden="true">
          {w.kind!=='bad'&&<><b>{w.text}</b><KindBar kind={w.kind} left={w.left}/></>}</span>)}
        {a.money?<span className="sfl-qcell sfl-qmoney" data-sfl="money" data-tight="" data-kind={a.money.kind} aria-hidden="true">
          <span><b>{a.money.now}</b>{a.money.of?' / '+a.money.of:''}</span>{a.money.left!==undefined&&<KindBar kind={a.money.kind} left={a.money.left}/>}</span>
          :a.kind==='bad'&&line.mode==='money'&&<span aria-hidden="true"/>}
        {a.pace?.warn?<button type="button" className="sfl-qpace" data-sfl="pace" data-sfl-head={t('预计 ','Est. ')} data-warn="true" aria-label={t(a.label+' 预计 '+a.pace.text,`${acctLabel} est. ${tr(a.pace.text)}`)} aria-expanded={why===a.group}
          onClick={()=>setWhy(why===a.group?undefined:a.group)}>{tr(a.pace.text)}</button>
          :line.pace&&<span className="sfl-qpace" data-sfl="pace" data-sfl-head={a.pace&&t('预计本月重置时剩 ','Est. left at month reset ')} style={{paddingBottom:0}} aria-hidden="true">{a.pace?tr(a.pace.text):''}</span>}
        {a.pace?.warn&&why===a.group&&<span className="sfl-note sfl-qwhy" data-sfl="pace-why">{tr(a.pace.speech)}</span>}
        </>}
        {/* Already localized. Passing this account name through the global dictionary would change it. */}
        <span className="sfl-sr">{spoken}</span>
        {a.overageHint&&<span className="sfl-note sfl-warn-text" style={{gridColumn:'1/-1',order:2}} data-sfl="overage-hint">{a.overageHint}</span>}
      </li>})}
    </ul>}
  </div>
}

/** 账号卡片下面的一行。没接的服务商不再各占一张卡，都从这里加。 */
export function AddAccountRow({blocked,onAdd}:{blocked:boolean;onAdd:(doc:Document)=>void}):JSX.Element {
  return <div data-sfl="add-row" style={{display:'flex',flexWrap:'wrap',alignItems:'center',gap:'4px 8px'}}>
    <button type="button" className="sfl-btn" data-sfl="home-add-account" aria-disabled={blocked||undefined}
      onClick={e=>{if(!blocked)onAdd(e.currentTarget.ownerDocument)}}>{t('＋ 加账号','+ Add account')}</button>
    <span className="sfl-note">{t(`OpenCode Go、Ollama Cloud、NanoGPT 等 ${SUBSCRIPTION_PROVIDER_COUNT} 家`,`OpenCode Go, Ollama Cloud, NanoGPT and ${SUBSCRIPTION_PROVIDER_COUNT-3} more`)}</span>
  </div>
}

/** 「正在用谁」后面跟着按什么规矩分，点它去改。 */
export function ShareMode({view,openManage}:{view:LiveViewExt;openManage:OpenManage}):JSX.Element {
  const mode=view.sharePolicy?.mode??'balance'
  return <button type="button" className="sfl-foot-link" data-sfl="share-mode" data-sfl-share-mode={mode}
    onClick={e=>openManage('share',e)}>
    {t('分流：','Split: ')}{tr(shareModeLabel(mode))}<ChevronIcon/></button>
}

/** 两行小字：叫什么，现在怎样。字再长也只省略，旁边的按钮和开关不会被推走。 */
export const TWO_LINES={display:'grid',flex:'1 1 0',minWidth:0,lineHeight:'15px'} as const
/** 一格放并发，一格放保温，各占一半。窄窗装不下两格时一直是上下两行，和字数无关，所以到了上限也不会突然变高。 */
const BAR_CELL={display:'flex',flex:'1 1 180px',alignItems:'center',gap:8,flexWrap:'nowrap'} as const
export function GlobalBar({props,cap}:{props:PanelProps&{view:LiveViewExt;openManage:OpenManage};cap:CapacitySummary}):JSX.Element {
  const {view,openManage,onSetKeepWarm}=props,warm=view.keepWarm,inTools=warm?.tools?.sessions
  const {totalInFlight:running,totalEffectiveLimit:limit,userTotalLimit,atTotalCap,queuedByTotalCap:queued}=cap
  const over=running>limit?t(`等 ${running-limit} 条结束`,`Waiting for ${running-limit} to finish`):undefined
  const capSub=atTotalCap?[t('已达总上限','At total cap'),queued&&t(`${queued} 条排队`,`${queued} queued`),over].filter(Boolean).join(' · ')
    :over??`${t('总上限','Total cap')} ${userTotalLimit??t('自动','Auto')}`
  const warmNote=!warm?'':!warm.on?t('没开','Off'):warm.sessions>0?t(`照看 ${warm.sessions} 个会话 · ${inTools?`工具里 ${inTools} 个`:'仅用订阅'}`,`Warming ${warm.sessions} ${warm.sessions===1?'chat':'chats'} · ${inTools?`${inTools} in tools`:'Subscriptions only'}`):t('待机，说句话就接着续','Standby until you chat')
  return <section className="sfl-global-bar" aria-label={t('全局控制','Global controls')} data-sfl="global-controls" data-sfl-base="" style={{minHeight:36,padding:'2px 10px',gap:'4px 14px'}}>
    <div className="sfl-global-cap" data-sfl="global-cap" style={BAR_CELL}>
      <span style={TWO_LINES}><b style={truncate}>{t('在跑','Running')} {running}/{limit}</b>
        <OverflowSpan text={capSub} className={atTotalCap||over?'sfl-warn-text':'sfl-note'} data-sfl={atTotalCap?'at-total-cap':undefined} style={truncate}/></span>
      <button type="button" className="sfl-btn" data-sfl="adjust-total-limit" onClick={e=>openManage('total-limit',e)}>{t('调上限','Adjust cap')}</button>
    </div>
    {warm&&<div data-sfl="keep-warm-quick" style={BAR_CELL}>
      <span style={TWO_LINES}><b style={truncate}>{t('缓存保温','Cache keep-warm')}</b>
        <OverflowSpan text={warmNote} className="sfl-note" style={truncate}/></span>
      <Switch checked={warm.on} busy={!onSetKeepWarm||props.busy!==null} label={t('缓存保温，仅用订阅','Cache keep-warm, subscriptions only')} onChange={on=>onSetKeepWarm?.(on)}/>
    </div>}
    {view.savings&&<Savings data={view.savings} accountOf={a=>lineAccount(a,view)}/>}
  </section>
}
