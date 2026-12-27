import {useEffect,useId,useLayoutEffect,useRef,useState,type CSSProperties,type JSX,type KeyboardEvent,type MouseEvent} from 'react'
import {LIVE_MODEL,LIVE_PROVIDER,SIGN_IN,type LivePick} from './contracts.ts'
import {
  AWAKE_FAILED,LIVE_MODEL_NAME,OFFICIAL_BALANCE_ROUTE,accountShort,accountsOf,accountsStatus,autoSpeedInfo,calloutIssue,
  formatWaitingText,isOfficialBalanceRoute,isPaygRoute,noneAdded,pickName,pickShort,pickStatus,picksOf,plainRoute,
  remainNow,remainText,routeAccountsStatus,routeName,safeText,sessionFacts,toldRoute,
  type ActionableIssue,type CapacitySummary,type IssueAction,type LiveViewExt,
} from './client-live.tsx'
import type {Diags,HomePosition,OpenManage,PanelProps} from './client-panel-types.ts'
import {usesShortNameInPickedNote} from './profiles/builtin.ts'
import {openAddAccount} from './client-accounts.tsx'
import {DifferenceCard,LOGIN_NOTICE_SUMMARY,isLoginNotice} from './client-differences.tsx'
import {NotSaved} from './client-cells.tsx'
import {goneEndpointsOf} from './client-endpoints.tsx'
import {TopologyView,revealDetails} from './client-line-details.tsx'
import {BackgroundCount,backgroundSpend,type BackgroundSwitch} from './client-manage.tsx'
import {openDshModelSettings,type SettingsPage} from './client-open-settings.ts'
import {IDLE_LABEL,IDLE_WHY,NOT_READ,UNREAD_CELL,credentialProblem,officialRow,ownAccount,quotaLines,type CellKind,type QuotaLine} from './client-quota.ts'
import {SessionAccount,ReceiptList,SentFacts,type IssueJump,type ReceiptSets} from './client-receipts.tsx'
import {shareModeLabel} from './client-share.tsx'
import {ChevronIcon,SrOnly,Switch} from './client-ui.tsx'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'

export function pickedNote(view:{pick:string;picked?:{by?:'t3'|'user';at:number};channels?:readonly {id:string;name:string}[]}):string{
  const p=view.picked
  if(!p||typeof p.at!=='number'||!Number.isFinite(p.at)||p.at<=0)return ''
  const valid=plainRoute(view.pick)
  const routeLabel=usesShortNameInPickedNote(view.pick)?pickShort(view.pick):view.channels?.find(c=>c.id===view.pick)?.name??routeName(view.pick)
  const to=view.pick==='auto'?t('「自动」','Auto'):!valid?undefined:t('只用 '+routeLabel,`${tr(routeLabel)} only`)
  if(to===undefined)return ''
  const d=new Date(p.at)
  const hm=[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':')
  const sameDay=d.toDateString()===new Date().toDateString()
  if(isEn()){
    const day=sameDay?'':`${d.getMonth()+1}/${d.getDate()} `
    return p.by==='t3'?`Automation switched route to ${to} at ${day}${hm}`
      :p.by==='user'?`You switched route to ${to} at ${day}${hm}`:`Switched route to ${to} at ${day}${hm}`
  }
  const day=sameDay?'':`${d.getMonth()+1}月${d.getDate()}日 `
  return `${p.by==='t3'?'自动任务':p.by==='user'?'你':''}在 ${day}${hm} 把线路改成了${to}`
}

export const PICK_REACH='换线路时，这个会话和它派出的任务一起换，已发出的消息不变'

interface ScopePart {text:string;warn?:true}
/** 主会话换线时，跟随任务的账号和可能费用。 */
export function pickScope(view:LiveViewExt):ScopePart[]|undefined {
  const f=view.followers
  if(!f)return undefined
  const en=isEn(),who=en?`${f.total} ${f.total===1?'task':'tasks'}`:`${f.total} 个任务`
  if(isOfficialBalanceRoute(view.pick))return [{text:en?`${who} will also use Official Balance (billed).`:`${who}也会用官方余额，同样扣费。`,warn:true}]
  const offShort=tr(pickShort(OFFICIAL_BALANCE_ROUTE,view))
  const cost:ScopePart[]=!view.model&&officialRow(view)?.on
    ?[{text:en?` Choosing Auto or ${offShort} may also bill tasks.`:`选「自动」或「${offShort}」，任务也可能扣费。`,warn:true}]:[]
  const at=(f.accounts??[]).flatMap(({group,count}):{count:number;part:ScopePart}[]=>{
    const a=view.accounts?.find(x=>x.group===group)
    // Switched off, its account is no longer listed, yet a request already out still pays.
    const route=a?.route??view.endpointPlan.groups.find(g=>g.id===group)?.route
    if(route!==undefined&&isOfficialBalanceRoute(route))return [{count,part:{text:en?'using Official Balance (billed)':'正在用官方余额，会扣费',warn:true}}]
    return a?[{count,part:{text:en?`on ${tr(accountShort(view,a))}`:`在「${accountShort(view,a)}」`}}]:[]
  })
  if(f.accounts&&f.waiting>0)at.push({count:f.waiting,part:{text:en?'queued':'在排队'}})
  if(!at.length)return [{text:en?`${who}${f.waiting>0?` (${f.waiting} queued)`:''} will switch together.`:`${who}${f.waiting>0?`（${f.waiting} 个在排队）`:''}，换线路时一起换。`},...cost]
  const open=f.total-at.reduce((n,x)=>n+x.count,0)
  if(open>0)at.push({count:open,part:{text:en?'unassigned':'还没定账号'}})
  if(at.length===1)return en?[{text:`${who} ${f.total>1?'are all ':'is '}`},at[0]!.part,{text:'; switches together.'},...cost]
    :[{text:who+(f.total>1?'都':'')},at[0]!.part,{text:'，换线路时一起换。'},...cost]
  return en?[{text:`${who}: `},...at.flatMap(({count,part},i)=>[{text:(i?', ':'')+count+' '},part]),{text:'. Switches together.'},...cost]
    :[{text:who+'：'},...at.flatMap(({count,part},i)=>[{text:(i?'，':'')+count+' 个'},part]),{text:'。换线路时一起换。'},...cost]
}

export function PickScope({view,id}:{view:LiveViewExt;id:string}):JSX.Element|null {
  useLocale()
  const scope=pickScope(view)
  return scope?<p id={id} className="sfl-note sfl-auto-next" data-sfl="pick-scope">
    {scope.map((p,i)=>p.warn?<span key={i} className="sfl-warn-text">{p.text}</span>:p.text)}</p>:null
}

export function Main(props:PanelProps&{view:LiveViewExt;diags:Diags;cap:CapacitySummary;issue:ActionableIssue|undefined;now:number;homePosition:HomePosition;wait:WaitLine|undefined;receipts:ReceiptSets
  background:readonly BackgroundSwitch[];openManage:OpenManage;issueJump:IssueJump}):JSX.Element {
  useLocale()
  const {view,diags,now,busy,refreshing,model,onPick,onRefresh,onRetry,onOpenSettings,onClose,openManage,pendingPick,failure,background,homePosition,wait}=props
  const firstSection=useRef<HTMLElement>(null)
  const detailsRef=useRef<HTMLDetailsElement>(null)
  const restoring=useRef(false)
  useLayoutEffect(()=>{
    const body=firstSection.current?.closest<HTMLElement>('.sfl-body')
    if(!body)return
    for(const det of body.querySelectorAll<HTMLDetailsElement>('details[data-sfl]')){
      if(!homePosition.details.includes(det.dataset.sfl!))continue
      if(det===detailsRef.current)restoring.current=true
      det.open=true
    }
    body.scrollTop=homePosition.top
  },[homePosition])
  const onDetailsToggle=(det:HTMLDetailsElement)=>{
    if(det.open&&!restoring.current)revealDetails(det)
    restoring.current=false
  }
  const [settingsFallback,setSettingsFallback]=useState<SettingsPage>()
  const [openingSettings,setOpeningSettings]=useState(false)
  const mountedRef=useRef(true)
  const openAbortRef=useRef<AbortController|null>(null)
  useEffect(()=>{
    mountedRef.current=true
    return ()=>{mountedRef.current=false;openAbortRef.current?.abort()}
  },[])
  const picks=picksOf(view)
  const routes=picks.filter(p=>p!=='auto')
  const session={view,facts:sessionFacts(view)}
  const {cap,issue}=props
  const scopeId=useId()
  const noneSetUp=noneAdded(diags,view)
  const needsModel=model.known&&!model.selected&&!model.switching
  const goneEps=goneEndpointsOf(view.endpointPlan,view.endpoints)
  const pinned=ownAccount(view)
  const pinnedLabel=pinned&&safeText(pinned.label,48)
  const preferred=pinned&&pinnedLabel?{...pinned,label:pinnedLabel}:undefined
  const callout=(noneSetUp&&!(issue?.route&&isPaygRoute(view,issue.route)))||(wait?.resting&&issue?.route&&diags[issue.route]!.tone==='warn')?undefined:calloutIssue(issue)
  const calloutRoute=callout&&callout.kind!=='all-disabled'?(callout.route??(view.pick!=='auto'?view.pick:undefined)):undefined
  const nextLine=view.nextAuto&&callout?.kind!=='payg-fallback'?nextAutoText(view.nextAuto,view):undefined
  const hostNote=view.message===view.keepWarm?.offUnsaved?undefined:safeText(view.message,240)
  const defaultModel=view.defaultModel
  const resolvedDefaultName=defaultModel
    ?model.nameOf?.(defaultModel.provider,defaultModel.model)?.replace(/\s+/g,' ').trim().slice(0,80)
    :undefined
  const defaultIsLive=defaultModel?.provider===LIVE_PROVIDER&&(defaultModel.model===LIVE_MODEL||view?.models?.some(m=>m.on&&m.id===defaultModel.model)===true)
  const liveModelName=t(LIVE_MODEL_NAME,'Flash 1214 · Smart Subscription')
  const modelImpact=needsModel&&!defaultIsLive
    ?<span data-sfl="default-selection-note">{t('以后的新会话也会默认用它。',' New chats will also use it by default.')}</span>:null
  const [useFailed,setUseFailed]=useState(false)
  const useModelPrimary=needsModel&&!noneSetUp&&!callout
  const useModelButton=needsModel&&props.onUseModel&&<>
    <button type="button" className={useModelPrimary?'sfl-btn sfl-btn-primary':'sfl-btn'} data-sfl="use-model" onClick={()=>{
      setUseFailed(false)
      void props.onUseModel!().then(ok=>{if(!ok&&mountedRef.current)setUseFailed(true)})
    }}>{t('选用','Select')}</button>
    {useFailed&&<span className="sfl-warn-text" role="status" data-sfl="use-model-failed">{t('没选上，请到输入栏右下角的模型菜单选。','Could not switch. Select it from the model menu at the bottom right of the composer.')}</span>}</>
  const showDefaultModelHint=model.selected&&!props.settling&&defaultModel!==undefined&&!defaultIsLive
  const showDefaultSubscription=model.known&&model.selected&&!model.switching&&defaultIsLive

  const cleaning=props.saves.of('gone')
  const cleanupGone=()=>{
    if(cleaning?.state!=='saving')void props.saves.save('gone',{kind:'changePlan',change:{remove:goneEps.map(e=>e.id),seen:goneEps.map(e=>e.providerRef??'')}},'')
  }

  const triggerOpenSettings=async(doc:Document,onFailed?:()=>void,page:SettingsPage='models')=>{
    if(busy!==null||openingSettings||openAbortRef.current)return
    setSettingsFallback(undefined)
    setOpeningSettings(true)
    const ac=new AbortController()
    openAbortRef.current=ac
    let opened=false
    try {
      opened=await (onOpenSettings?onOpenSettings():openDshModelSettings(doc,{page,signal:ac.signal}))
    } catch { /* Show the manual path at the entry the user chose. */ }
    if(!mountedRef.current||ac.signal.aborted)return
    openAbortRef.current=null
    setOpeningSettings(false)
    if(opened)(props.onSettingsOpened??onClose)()
    else if(onFailed)onFailed()
    else setSettingsFallback(page)
  }

  const runIssueAction=(action:IssueAction,e:MouseEvent<HTMLButtonElement>)=>{
    if(action.kind==='refresh'){if(!refreshing)onRefresh()}
    else if(action.kind==='endpoints')openManage(undefined,e)
    else if(action.kind==='settings')triggerOpenSettings(e.currentTarget.ownerDocument,undefined,action.page)
    else if(action.kind==='pick-auto'){if(model.selected&&busy===null)onPick('auto')}
    else if(action.kind==='official-off'){if(props.onSetOfficial&&props.officialPending===undefined)props.onSetOfficial(false)}
    else if(action.kind==='retry')onRetry()
  }

  const onRoutesKeyDown=(e:KeyboardEvent<HTMLDivElement>)=>{
    if(e.nativeEvent.isComposing||e.keyCode===229)return
    if(e.key!=='ArrowDown'&&e.key!=='ArrowUp'&&e.key!=='ArrowRight'&&e.key!=='ArrowLeft'&&e.key!=='Home'&&e.key!=='End')return
    const buttons=[...e.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-sfl-route]')]
    if(buttons.length===0)return
    const idx=buttons.indexOf(e.target as HTMLButtonElement)
    if(idx<0)return
    e.preventDefault()
    let next=idx
    if(e.key==='Home')next=0
    else if(e.key==='End')next=buttons.length-1
    else if(e.key==='ArrowDown'||e.key==='ArrowRight')next=(idx+1)%buttons.length
    else next=(idx-1+buttons.length)%buttons.length
    buttons[next]?.focus()
  }

  const unreadDiffs=view.differences??[]
  const otherReady=(line:string)=>routes.some(r=>r!==line&&!isPaygRoute(view,r)&&diags[r]?.state==='ready')
  const loginOnly=unreadDiffs.length===1&&isLoginNotice(unreadDiffs[0]!)
  const repairKey=callout?.action?.kind==='settings'&&callout.tone==='bad'&&calloutRoute!==undefined&&
    !isPaygRoute(view,calloutRoute)&&diags[calloutRoute]?.status?.kind==='key'
  const official=loginOnly?officialRow(view,now):undefined
  const quietLoginNotice=loginOnly&&!isOfficialBalanceRoute(view.pick)&&props.officialPending===undefined&&!props.officialError&&
    !official?.on&&official?.tone!=='bad'
  const foldDiff=Boolean(unreadDiffs.length>0&&(callout||quietLoginNotice))
  const differenceCard=unreadDiffs.length>0&&<DifferenceCard secondary={foldDiff||useModelPrimary} items={unreadDiffs} view={view}
    otherReady={otherReady} draftHost={props.draftHost} onAck={props.onAckDiffs} onClose={onClose}/>
  const picked=pickedNote(view)
  const awakeFailed=view.keepAwake?.enabled&&view.keepAwake.state==='failed'
  const moreNotices=Boolean(foldDiff||goneEps.length||awakeFailed)
  const moreNoticesSummary=callout&&differenceCard?t(`另有 ${unreadDiffs.length} 项变化`,`${unreadDiffs.length} more change${unreadDiffs.length===1?'':'s'}`)
    :goneEps.length?t('有账号已删除','Removed accounts')
    :awakeFailed?t('防休眠未生效','Keep-awake inactive')
    :t(LOGIN_NOTICE_SUMMARY,'Official Balance unconfirmed · safe to ignore if using subscriptions only')
  const calloutBlocked=callout?.action?.kind==='official-off'
    ?!props.onSetOfficial||props.officialPending!==undefined
    :busy!==null||(callout?.action?.kind==='refresh'&&refreshing)||(callout?.action?.kind==='settings'&&openingSettings)
  return <>
    {!noneSetUp&&<GlobalBar props={props} cap={cap}/>}
    {props.note?.tone==='error'&&<p className="sfl-field-error" role="alert" data-sfl="save-note">{tr(props.note.text)}</p>}
    <section ref={firstSection} className="sfl-section" aria-label={t('选择线路','Select route')} data-sfl="pick-section">
      <div className="sfl-route-meta">
        <div className="sfl-route-head">
          <div className="sfl-seg-row" data-sfl-base="">
            <span aria-hidden="true">{t('线路','Route')}</span>
            <div className="sfl-seg" role="group" aria-label={t('线路，'+PICK_REACH,'Route. Switching routes applies to this chat and its spawned tasks; already-sent messages are unchanged')} aria-describedby={view.followers?scopeId:undefined} data-sfl="pick-seg" onKeyDown={onRoutesKeyDown}>
              {picks.map(pick=><RouteChoice key={pick} pick={pick} view={view} diags={diags} now={now}
                description={pick==='auto'?autoSpeech(view,routes,nextLine):undefined}
                locked={!model.selected||busy!==null} pending={busy==='pick'&&pendingPick===pick} onPick={onPick}/>)}
            </div>
          </div>
          <PickScope view={view} id={scopeId}/>
        </div>
        {wait
          ?<p className="sfl-note sfl-auto-next" data-sfl="waiting"><span className="sfl-warn-text">{tr(wait.text)}</span></p>
          :<SessionAccount {...session} preferred={preferred}/>}
        {!wait&&!preferred&&view.pick==='auto'&&nextLine&&<p className="sfl-note sfl-auto-next" data-sfl="auto-next">{nextLine}</p>}
        {!noneSetUp&&<ShareMode view={view} openManage={openManage}/>}
      </div>
      {picked&&<p className="sfl-note" data-sfl="picked-note">{picked}</p>}
      {failure?.kind==='pick'&&<p className="sfl-field-error" role="alert" data-sfl="pick-error">{tr(failure.text)}</p>}
      {needsModel&&!noneSetUp&&<div className="sfl-note" data-sfl="not-selected">
        <span>{isEn()?`Select “${liveModelName}” in the model menu to activate these routes.`:`在模型菜单选「${LIVE_MODEL_NAME}」后，这里的线路才会生效。`}{modelImpact}</span>{useModelButton}
      </div>}
      {noneSetUp&&<div className="sfl-empty" data-sfl="setup-empty">
        <ol className="sfl-empty-steps">
          <li>
            <b>{t('添加一个订阅账号，填入 API 密钥。','Add a subscription account and enter its API key.')}</b>
            <button type="button" className="sfl-btn sfl-btn-primary" data-sfl="setup-add"
              aria-disabled={busy!==null||openingSettings||undefined} aria-busy={openingSettings||undefined}
              onClick={e=>{if(!openAddAccount())void triggerOpenSettings(e.currentTarget.ownerDocument)}}>{openingSettings?t('正在打开设置…','Opening settings…'):t('加账号','Add account')}</button>
            {settingsFallback==='models'&&<p className="sfl-note" role="status" data-sfl="setup-fallback">{t('请点左下角「更多 → 设置 → 模型」手动添加账号，保存后回到这里点右上角「刷新用量」。','Go to bottom-left “More → Settings → Models” to add an account, then return and click “Refresh usage” at top right.')}</p>}
          </li>
          {needsModel&&<li>{isEn()?<>Select <b>“{liveModelName}”</b> in the model menu.</>:<>在模型菜单选<b>「{LIVE_MODEL_NAME}」</b>。</>}{modelImpact}{useModelButton}</li>}
        </ol>
        <p className="sfl-note">{t('官方余额默认关着，打开后用到才扣费。开关在左下角。','Official Balance is off by default and billed only when used. Toggle at bottom left.')}</p>
        {background.length>0&&<p className="sfl-bg-entry" data-sfl="setup-background-row">
          {tr(backgroundSpend(background))}
          <button type="button" className="sfl-btn" data-sfl="setup-background" onClick={e=>openManage('background',e)}>
            <BackgroundCount list={background}/><ChevronIcon/></button>
        </p>}
      </div>}
    </section>
    {callout?<IssueCallout primary={quietLoginNotice&&repairKey} issue={callout} blocked={calloutBlocked}
      canPick={model.selected} onAction={runIssueAction}/>:!foldDiff&&differenceCard}
    {settingsFallback&&(settingsFallback==='account'||!noneSetUp)&&<p className="sfl-note" role="status" data-sfl="setup-fallback">{settingsFallback==='account'
      ?t(`没能自动打开，${SIGN_IN}。`,'Could not open automatically. Sign in to DeepSeek via bottom-left “More → Sign in”.')
      :t('请点左下角「更多 → 设置 → 模型」检查账号，改好回来点右上角「刷新用量」。','Go to bottom-left “More → Settings → Models” to check accounts, then click “Refresh usage” at top right.')}</p>}
    {hostNote&&<p className="sfl-note" role="status" data-sfl="host-note">{tr(hostNote)}</p>}
    {moreNotices&&<details className="sfl-topo-details" data-sfl="other-notices">
      <summary>{moreNoticesSummary}</summary>
      {foldDiff&&differenceCard}
      {goneEps.length>0&&<div className="sfl-note" data-tone="warn" role="status" data-sfl="gone-banner">
        <span>{t(`${goneEps.length} 个账号已在 DSH 里删除`,`${goneEps.length} account${goneEps.length===1?'':'s'} removed in DSH`)}</span>
        <button type="button" className="sfl-btn" data-sfl="cleanup-gone"
          aria-disabled={cleaning?.state==='saving'||undefined} onClick={cleanupGone}>{cleaning?.state==='saving'?t('清理中…','Cleaning…'):t('清理','Clean up')}</button>
        <NotSaved save={cleaning} again={cleanupGone}/>
      </div>}
      {awakeFailed&&<p className="sfl-warn-text sfl-awake-banner" role="status" data-sfl="keep-awake-failed">{t(AWAKE_FAILED,'Could not prevent PC sleep. Adjust sleep settings in Windows Settings.')}</p>}
    </details>}
    {!noneSetUp&&quotaLines(view,now,cap).map(line=>{
      const covered=callout?.action?.kind==='settings'&&calloutRoute===line.route
      const repair=covered||isPaygRoute(view,line.route)?undefined:{open:triggerOpenSettings,blocked:busy!==null||openingSettings}
      return <QuotaBlock key={line.route} line={line} repair={repair} openManage={openManage}/>
    })}
    {!noneSetUp&&<section className="sfl-section" aria-label={t('线路详情','Route details')} data-sfl="capacity-section">
      <TopologyView view={view} cap={cap} now={now} detailsRef={detailsRef} onToggle={onDetailsToggle}/>
    </section>}
    <section className="sfl-section" aria-label={t('本会话状态','This chat status')} data-sfl="session-facts">
      <div className="sfl-caption" data-sfl-base=""><span>{t('本会话','This chat')}</span>
        {showDefaultSubscription&&<span data-sfl="default-subscription">
          <SrOnly>{t('，',', ')}</SrOnly>{t('新会话默认也是智能订阅','Default for new chats')}</span>}</div>
      {showDefaultModelHint&&<p className="sfl-note" data-sfl="default-model-hint">
        {resolvedDefaultName
          ?t('新会话和自动化任务会用 '+resolvedDefaultName+'，不是智能订阅。',`New chats and automations use ${tr(resolvedDefaultName)} instead of Smart Subscription. `)
          :t('新会话和自动化任务默认不用智能订阅。','New chats and automations do not use Smart Subscription by default. ')}{t('想改，就在输入栏右侧的模型菜单选。','Change it in the composer model menu.')}
      </p>}
      <SentFacts {...session} waiting={wait!==undefined} told={toldRoute(callout)}/>
      <ReceiptList {...session} sets={props.receipts} jump={props.issueJump} position={homePosition}/>
    </section>
  </>
}

function IssueCallout({issue,blocked,canPick,onAction,primary}:{
  primary:boolean;issue:ActionableIssue;blocked:boolean;canPick:boolean;onAction:(action:IssueAction,e:MouseEvent<HTMLButtonElement>)=>void
}):JSX.Element {
  const act=issue.action
  const actionDisabled=blocked||(act?.kind==='pick-auto'&&!canPick)
  return <div className="sfl-callout" data-tone={issue.tone==='bad'?'bad':issue.tone==='warn'?'warn':'mute'}
    data-sfl="actionable-issue" data-sfl-kind={issue.kind} role={issue.tone==='bad'?'alert':'status'}>
    <div className="sfl-callout-text">
      <b>{tr(issue.summary)}</b>
      {issue.next&&<span>{tr(issue.next)}</span>}
    </div>
    {act&&<button type="button" className={primary?'sfl-btn sfl-btn-primary':'sfl-btn'} data-sfl={'issue-'+act.kind}
      aria-disabled={actionDisabled||undefined} onClick={e=>{if(!actionDisabled)onAction(act,e)}}>{tr(act.label)}</button>}
  </div>
}

// 月度余额的排序只包括本次可以接单的账号。保留其他选路原因的原文。
function nextAutoText(next:NonNullable<LiveViewExt['nextAuto']>,view:LiveViewExt):string {
  if(isPaygRoute(view,next.route))return t('新对话会用官方余额，会扣费：订阅账号都在忙或用不了','New chats will use Official Balance (billed): subscription accounts are busy or unavailable')
  const reason=next.reason.replace(/，(?:剩得最多|最多)$/,'，可用账号中最高')
  return isEn()?`New chats start with ${tr(accountShort(view,next))}: ${tr(reason).replace(/，可用账号中最高$/,', highest among available')}`:`新对话先用 ${accountShort(view,next)}：${reason}`
}

function autoSpeech(view:LiveViewExt,all:readonly string[],nextLine:string|undefined):string {
  // 没钱自动关掉的官方还列着，好让人看到原因，但不会用到它。
  const official=officialRow(view)?.on?all.filter(r=>isOfficialBalanceRoute(r)):[],subscriptions=all.filter(r=>!isOfficialBalanceRoute(r))
  const sep=t('、',', '),names=(rs:readonly string[])=>rs.map(r=>tr(routeName(r,view))).join(sep)
  const spd=autoSpeedInfo(view)
  const mode=tr(shareModeLabel(view.sharePolicy?.mode??'balance'))
  const base=official.length===0
    ?t(`${mode}，在 ${names(subscriptions)} 里自动选`,`${mode}; auto-select across ${names(subscriptions)}`)
    :t(`${mode}，先在 ${names(subscriptions)} 里选，都不够用才用 ${names(official)}，会扣费`,`${mode}; prefer ${names(subscriptions)}, fall back to ${names(official)} (billed)`)
  return [base,nextLine,trOpt(spd.note)].filter(Boolean).join(t('；','; '))
}

function RouteChoice({pick,view,diags,now,description,locked,pending,onPick}:{
  pick:LivePick;view:LiveViewExt;diags:Diags;now:number;description:string|undefined;locked:boolean;pending:boolean;onPick:(pick:LivePick)=>void
}):JSX.Element {
  const descId=useId()
  const diag=pick==='auto'?undefined:diags[pick]
  const status=(diag?routeAccountsStatus(diag,accountsOf(view,pick,now)):accountsStatus(view,now))??pickStatus(pick,diags,view)
  return <button type="button" className="sfl-seg-btn" data-sfl-route={pick} data-sfl-meter-state={diag?.state}
    aria-pressed={view.pick===pick} aria-disabled={locked||undefined} aria-busy={pending||undefined}
    aria-label={tr(pickName(pick,view))+t('：',': ')+tr(status.tag)} aria-describedby={pick==='auto'?descId:undefined}
    onClick={()=>{if(!locked)onPick(pick)}}>
    {tr(pickShort(pick,view))}{pending?'…':''}
    {pick==='auto'&&<SrOnly id={descId}>{description}</SrOnly>}
  </button>
}

function KindBar({kind,left=0}:{kind:CellKind;left?:number|undefined}):JSX.Element {
  return <span className="sfl-qbar" data-kind={kind} style={{'--sfl-fill':left.toFixed(1)+'%'} as CSSProperties} aria-hidden="true"><i/></span>
}

interface CredentialRepair {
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
      aria-label={t('去模型设置，检查'+account+'的密钥',`Open model settings to check ${tr(account)}’s key`)} aria-describedby={note?noteId:undefined}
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
/** 首字和速度各占一格，靠右对齐，每一行都落在同一个位置，竖着就能比。没测到的留空。第二格放得下「单路 230 tok/s」。 */
const SPEED={display:'grid',flex:'none',gridTemplateColumns:'4.6em 6.6em',columnGap:6,textAlign:'right',whiteSpace:'nowrap'} as const
/** 一个账号两行：上面是名字和余量，下面左边是在做什么、为什么没派活，右边是缓存、首字和速度。名字独占一格，点它去调这个账号。 */
function QuotaBlock({line,repair,openManage}:{line:QuotaLine;repair?:CredentialRepair;openManage:OpenManage}):JSX.Element {
  const cols={'--sfl-cols':Math.max(1,line.columns.length)} as CSSProperties
  const hasFirst=line.accounts.some(a=>a.speed?.first),hasSingle=line.accounts.some(a=>a.speed?.single)
  const speedStyle:CSSProperties=isEn()
    ?{...SPEED,gridTemplateColumns:hasFirst&&hasSingle?'auto auto':hasSingle?'0 auto':'auto 0',columnGap:hasFirst&&hasSingle?6:0}
    :hasFirst&&hasSingle?SPEED
    :hasSingle?{...SPEED,gridTemplateColumns:'0 6.6em',columnGap:0}
    :{...SPEED,gridTemplateColumns:'4.6em 0',columnGap:0}
  const [why,setWhy]=useState<string>()
  const peak=line.peak&&t('2× 峰时','2× Peak')+(line.peakUntil?t(' · 到 ',' · until ')+line.peakUntil:'')
  const peakTip=line.peak?t('2× 峰时：现在用量按 2 倍算','2× Peak: usage currently counts at 2×')+(line.peakUntil?t('，到 ',', until ')+line.peakUntil:''):undefined
  const sharedTip=line.shared?t('共享池：同线账号共用缓存，满了直接换另一个','Shared pool: accounts on this route share cache and fail over when full'):undefined
  return <div className="sfl-qline" role="group" aria-label={[tr(line.speech),peakTip,sharedTip].filter(Boolean).join(t('；','; '))} data-sfl-line={line.route} data-sfl-mode={line.mode} data-sfl-pace={line.pace?'true':undefined}>
    <div className="sfl-qhead" data-sfl-base="" aria-hidden="true">
      <b>{tr(line.name)}</b>
      {line.scope&&<span style={{...truncate,flex:'0 2 auto'}}>{tr(line.scope)}</span>}
      {peak&&<span className="sfl-peak" data-tone="warn" data-sfl="peak-badge" data-sfl-peak="2" data-sfl-tip={peakTip}>{peak}</span>}
      {line.shared&&<span className="sfl-shared" data-sfl="shared-pool" data-sfl-tip={sharedTip}>{t('共享池','Shared pool')}</span>}
      <span className="sfl-qpool" data-sfl="pool" data-kind={line.poolKind}>
        {line.pool!==undefined?<>{t('余 ','Left ')}<b>{remainText(line.pool)}</b></>:line.note?tr(line.note.text):t(NOT_READ,'No usage data yet')}</span>
    </div>
    {line.pool!==undefined&&<KindBar kind={line.poolKind} left={line.pool}/>}
    {line.accounts.length>0&&<ul className="sfl-qrows" style={cols} aria-label={line.accounts.some(a=>a.speed?.single)?t('各账号的单路速度按一条请求计算','Per-account single-stream speed is measured per request'):undefined}>
      {(line.columns.length>0||line.pace)&&<li className="sfl-qrow sfl-qcols" data-sfl-base="" aria-hidden="true"><span/>{line.columns.map(c=><span key={c} data-sfl-column={c}>{tr(c)}</span>)}{line.pace&&line.mode==='money'&&<span/>}{line.pace&&<span data-sfl="pace-head">{t('预计','Est.')}</span>}</li>}
      {line.accounts.map(a=>{
        const fix=credentialProblem(a.health)?repair:undefined
        const {inFlight:flightNum,limit,speed,cache,idleReason}=a
        const over=flightNum!==undefined&&limit!==undefined&&flightNum>limit
        const slow=speed?.quality==='degraded',rawWord=a.word?.text||a.health.text||'—',word=tr(rawWord),tone=a.word?.tone??a.health.tone
        const hasRunPrefix=/^(?:在跑|已满)/.test(rawWord)||/^(?:Running|Full)\b/.test(word),acctLabel=tr(a.label)
        // 前面的状态词已经说了额度用完、限流或故障，就不再说一遍。
        const idle=idleReason===a.health.code?undefined:idleReason
        const spoken=[tr(a.speech),idle?t('没派活，'+IDLE_WHY[idle],'Not dispatched: '+tr(IDLE_WHY[idle])):slow&&t('最近比平时慢','Slower than usual lately'),trOpt(speed?.speech),trOpt(a.pace?.speech)].filter(Boolean).join(t('，',', '))
        return <li key={a.group} className={fix?'sfl-qrow sfl-key-repair':'sfl-qrow'} data-sfl-account={a.group} data-sfl-base="" data-kind={a.kind} style={{minHeight:58,alignItems:fix?undefined:'baseline'}}
        data-sfl-left={a.left===undefined?'unknown':String(remainNow(a.left))}
        data-sfl-inflight={flightNum===undefined?undefined:String(flightNum)}
        data-sfl-limit={a.limit===undefined?undefined:String(a.limit)}>
        <span className="sfl-qname">
          <span style={{display:'flex',minWidth:0}}>{fix?<span style={truncate} aria-hidden="true">{acctLabel}</span>
            :<button type="button" className="sfl-acct-btn" data-sfl="adjust-account" style={{height:24,lineHeight:'24px'}}
              aria-label={t(`调整 ${a.label}`,`Configure ${acctLabel}`)} onClick={e=>openManage({group:a.group},e)}>{acctLabel}<span aria-hidden="true"
                style={{display:'inline-block',marginLeft:2,verticalAlign:-2,color:'var(--sfl-mute)'}}><ChevronIcon/></span></button>}</span>
        </span>
        <span className="sfl-qmetrics" style={{order:1,flex:'1 0 100%'}}>
          <span className="sfl-qname" style={{flex:'1 1 auto'}}>
            <b className="sfl-qword" aria-hidden="true" data-sfl="account-word" data-tone={tone} style={tone==='bad'?{color:'var(--sfl-bad-ink)'}:undefined}>{word}</b>
            {flightNum!==undefined&&limit!==undefined&&<span className={over?'sfl-qcap sfl-warn-text':'sfl-qcap'}
              data-sfl="account-cap" data-sfl-inflight={flightNum} data-sfl-limit={limit}>{hasRunPrefix?`${flightNum}/${limit}`:`${t('在跑','Running')} ${flightNum}/${limit}`}</span>}
            {over&&<span className="sfl-warn-text">{t(`等 ${flightNum-limit} 条结束`,`Waiting for ${flightNum-limit} to finish`)}</span>}
            {idle?<span data-sfl="idle-reason" data-sfl-idle-reason={idle} aria-hidden="true">{tr(IDLE_LABEL[idle])}</span>
              :slow&&<span className="sfl-warn-text" aria-hidden="true">{t('较慢','Slow')}</span>}
          </span>
          {(cache||speed)&&<span className="sfl-qright">
            {cache&&<span data-sfl="account-cache" data-sfl-samples={cache.samples} data-bleed={cache.low||undefined}
              data-tone={cache.low?'warn':undefined} style={cache.low&&hasFirst?{marginRight:-6}:undefined}>{tr(cache.text)}</span>}
            {(hasFirst||hasSingle)&&<span className={slow?'sfl-warn-text':undefined} style={speedStyle} data-sfl={speed?'account-speed':undefined}
              data-sfl-quality={speed?.quality} aria-hidden="true"><span>{trOpt(speed?.first)}</span><span>{trOpt(speed?.single)}</span></span>}
          </span>}
        </span>
        {fix?<CredentialSettings account={a.label} repair={fix}/>:<>
        {a.unread?<span className="sfl-qcell" data-sfl="remain-unread" style={{gridColumn:'span '+Math.max(1,line.columns.length),whiteSpace:'normal'}} aria-hidden="true">{t(UNREAD_CELL,'Quota pending')}</span>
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
        <SrOnly>{spoken}</SrOnly>
      </li>})}
    </ul>}
  </div>
}

/** 「正在用谁」后面跟着按什么规矩分，点它去改。 */
function ShareMode({view,openManage}:{view:LiveViewExt;openManage:OpenManage}):JSX.Element {
  const mode=view.sharePolicy?.mode??'balance'
  return <button type="button" className="sfl-foot-link" data-sfl="share-mode" data-sfl-share-mode={mode}
    onClick={e=>openManage('share',e)}>
    {t('分流：','Split: ')}{tr(shareModeLabel(mode))}<ChevronIcon/></button>
}

/** 两行小字：叫什么，现在怎样。字再长也只省略，旁边的按钮和开关不会被推走。 */
export const TWO_LINES={display:'grid',flex:'1 1 0',minWidth:0,lineHeight:'15px'} as const
/** 一格放并发，一格放保温，各占一半。窄窗装不下两格时一直是上下两行，和字数无关，所以到了上限也不会突然变高。 */
const BAR_CELL={display:'flex',flex:'1 1 180px',alignItems:'center',gap:8,flexWrap:'nowrap'} as const
function GlobalBar({props,cap}:{props:PanelProps&{view:LiveViewExt;openManage:OpenManage};cap:CapacitySummary}):JSX.Element {
  const {view,openManage,onSetKeepWarm}=props,warm=view.keepWarm
  const {totalInFlight:running,totalEffectiveLimit:limit,userTotalLimit,atTotalCap,queuedByTotalCap:queued}=cap
  const over=running>limit&&t(`等 ${running-limit} 条结束`,`Waiting for ${running-limit} to finish`)
  return <section className="sfl-global-bar" aria-label={t('全局控制','Global controls')} data-sfl="global-controls" data-sfl-base="" style={{minHeight:36,padding:'2px 10px',gap:'4px 14px'}}>
    <div className="sfl-global-cap" data-sfl="global-cap" style={BAR_CELL}>
      <span style={TWO_LINES}><b style={truncate}>{t('在跑','Running')} {running}/{limit}</b>
        {atTotalCap?<span className="sfl-warn-text" data-sfl="at-total-cap" style={truncate}>{[t('已达总上限','At total cap'),queued&&t(`${queued} 条排队`,`${queued} queued`),over].filter(Boolean).join(' · ')}</span>
          :over?<span className="sfl-warn-text" style={truncate}>{over}</span>
          :<span className="sfl-note" style={truncate}>{t('总上限','Total cap')} {userTotalLimit??t('自动','Auto')}</span>}</span>
      <button type="button" className="sfl-btn" data-sfl="adjust-total-limit" onClick={e=>openManage('total-limit',e)}>{t('调上限','Adjust cap')}</button>
    </div>
    {warm&&<div data-sfl="keep-warm-quick" style={BAR_CELL}>
      <span style={TWO_LINES}><b style={truncate}>{t('缓存保温','Cache keep-warm')}</b>
        <span className="sfl-note" style={truncate}>{!warm.on?t('没开','Off'):(warm.sessions>0?t(`照看 ${warm.sessions} 个会话`,`Warming ${warm.sessions} ${warm.sessions===1?'chat':'chats'}`):t('待机','Standby'))+t(' · 仅用订阅',' · Subscriptions only')}</span></span>
      <Switch checked={warm.on} busy={!onSetKeepWarm||props.busy!==null} label={t('缓存保温，仅用订阅','Cache keep-warm, subscriptions only')} onChange={on=>onSetKeepWarm?.(on)}/>
    </div>}
  </section>
}

interface WaitLine {text:string;spoken:string;resting:boolean}
/** 只在本会话没有在途请求时显示等待原因。 */
export function waitLine(view:LiveViewExt,now:number,suppressed=false):WaitLine|undefined {
  const waiting=suppressed||view.projection?.active?undefined:view.projection?.waiting
  if(!waiting)return undefined
  const text=tr(formatWaitingText(waiting,view.projection?.waitDetail,view,now))
  return {text,spoken:text.replace(isEn()?/\s*\([^)]*\)/g:/（[^）]*）/g,''),
    resting:waiting.reason==='rate_limited'||waiting.reason==='quota_reset'}
}
