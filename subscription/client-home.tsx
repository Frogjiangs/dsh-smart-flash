import {useEffect,useId,useLayoutEffect,useRef,useState,type JSX,type KeyboardEvent,type MouseEvent} from 'react'
import {isReusableDiscovered} from './channels.ts'
import {LIVE_MODEL,LIVE_PROVIDER,SIGN_IN,type LivePick} from './contracts.ts'
import {
  AWAKE_FAILED,LIVE_MODEL_NAME,OFFICIAL_BALANCE_ROUTE,accountShort,accountsOf,accountsStatus,autoSpeedInfo,calloutIssue,
  anotherAccountHelps,formatWaitingText,isOfficialBalanceRoute,isPaygRoute,noneAdded,notSetUp,pickHold,pickName,pickShort,pickStatus,picksOf,plainRoute,
  routeAccountsStatus,routeName,safeRawText,safeText,sessionFacts,toldRoute,
  type ActionableIssue,type CapacitySummary,type IssueAction,type LiveViewExt,type RouteMeterDiagnosis,
} from './client-live.tsx'
import type {Diags,HomePosition,OpenManage,PanelProps} from './client-panel-types.ts'
import {usesShortNameInPickedNote} from './profiles/builtin.ts'
import {selectedRouteName} from './client-route-label.ts'
import {openAddAccount} from './client-accounts.tsx'
import {DifferenceCard,LOGIN_NOTICE_SUMMARY,isLoginNotice} from './client-differences.tsx'
import {NotSaved} from './client-cells.tsx'
import {goneEndpointsOf} from './client-endpoints.tsx'
import {AddAccountRow,GlobalBar,QuotaBlock,ShareMode} from './client-home-parts.tsx'
import {TopologyView,revealDetails} from './client-line-details.tsx'
import {BackgroundCount,backgroundSpend,type BackgroundSwitch} from './client-manage.tsx'
import {openDshModelSettings,type SettingsPage} from './client-open-settings.ts'
import {autoBalanceWarning,nextQuotaNote,officialRow,ownAccount,quotaLines} from './client-quota.ts'
import {SessionAccount,ReceiptList,SentFacts,type IssueJump,type ReceiptSets} from './client-receipts.tsx'
import {shareModeLabel} from './client-share.tsx'
import {ChevronIcon,SrOnly} from './client-ui.tsx'
import {isEn,t,tr,useLocale} from './client-i18n.ts'

export {TWO_LINES} from './client-home-parts.tsx'

/** 手选的线路现在接不了：别的订阅会先接，不能再写「只用」。能接，或等恢复后仍由它接，就没有这一段。 */
function pickedAway(view:LiveViewExt,diag:RouteMeterDiagnosis|undefined):{why?:string}|undefined {
  const hold=view.pick==='auto'?'only':diag?.notPrepaid?'out':pickHold(view)
  if(hold==='only')return undefined
  if(hold==='first')return {}
  const why=diag?.notPrepaid?t('它未核实为预付费','It is not verified as prepaid'):diag?.code==='confirm'?t('它还没确认','It is not confirmed yet'):t('它现在用不了','It cannot be used now')
  if(!view.accounts.some(a=>a.usable&&a.route!==view.pick&&!isPaygRoute(view,a.route)))return {why}
  return {why:why+(isOfficialBalanceRoute(view.pick)?t('，先用订阅账号',', so subscriptions are used for now'):t('，先用别的订阅账号',', so other subscriptions are used for now'))}
}

export function pickedNote(view:{pick:string;picked?:{by?:'t3'|'user';at:number};channels?:readonly {id:string;name:string;guideId?:string}[]},away?:{why?:string},now?:number):string{
  const p=view.picked
  if(!p||typeof p.at!=='number'||!Number.isFinite(p.at)||p.at<=0)return ''
  const valid=plainRoute(view.pick)
  const routeLabel=usesShortNameInPickedNote(view.pick)?pickShort(view.pick):isOfficialBalanceRoute(view.pick)?routeName(view.pick)
    :selectedRouteName(view.channels?.find(c=>c.id===view.pick))??routeName(view.pick)
  const to=view.pick==='auto'?t('「自动」','Auto'):!valid?undefined:away?t('优先用 '+routeLabel,'prefer '+routeLabel):t('只用 '+routeLabel,`${routeLabel} only`)
  if(to===undefined)return ''
  const d=new Date(p.at),cur=now===undefined?new Date():new Date(now)
  const hm=[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':')
  const sameDay=d.toDateString()===cur.toDateString(),sameYear=d.getFullYear()===cur.getFullYear()
  if(isEn()){
    const day=sameDay?'':sameYear?`${d.getMonth()+1}/${d.getDate()} `:`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} `
    return (p.by==='t3'?`Automation switched route to ${to} at ${day}${hm}`
      :p.by==='user'?`You switched route to ${to} at ${day}${hm}`:`Switched route to ${to} at ${day}${hm}`)+(away?.why?'. '+away.why:'')
  }
  const day=sameDay?'':sameYear?`${d.getMonth()+1}月${d.getDate()}日 `:`${d.getFullYear()}年${d.getMonth()+1}月${d.getDate()}日 `
  return `${p.by==='t3'?'自动任务':p.by==='user'?'你':''}在 ${day}${hm} 把线路改成了${to}${away?.why?'；'+away.why:''}`
}

export const PICK_REACH='换线路时，这个会话和它派出的任务一起换，已发出的消息不变'

interface ScopePart {text:string;warn?:true;keep?:boolean}
/** 主会话换线时，跟随任务的账号和可能费用。 */
export function pickScope(view:LiveViewExt):ScopePart[]|undefined {
  const f=view.followers
  if(!f)return undefined
  const en=isEn(),who=en?`${f.total} ${f.total===1?'task':'tasks'}`:`${f.total} 个任务`
  if(isOfficialBalanceRoute(view.pick))return [{text:en?`${who} will also use Official Balance (billed).`:`${who}也会用官方余额，同样扣费。`,warn:true}]
  const offShort=pickShort(OFFICIAL_BALANCE_ROUTE,view)
  const cost:ScopePart[]=!view.model&&officialRow(view)?.on
    ?view.manualPaymentFor?[{text:en?` Choosing ${offShort} may also bill tasks.`:`选「${offShort}」，任务也可能扣费。`,warn:true}]
    :[{text:en?` Choosing Auto or ${offShort} may also bill tasks.`:`选「自动」或「${offShort}」，任务也可能扣费。`,warn:true}]:[]
  const at=(f.accounts??[]).flatMap(({group,count}):{count:number;part:ScopePart}[]=>{
    const a=view.accounts?.find(x=>x.group===group)
    // Switched off, its account is no longer listed, yet a request already out still pays.
    const route=a?.route??view.endpointPlan.groups.find(g=>g.id===group)?.route
    if(route!==undefined&&isOfficialBalanceRoute(route))return [{count,part:{text:en?'using Official Balance (billed)':'正在用官方余额，会扣费',warn:true}}]
    return a?[{count,part:{text:en?`on ${accountShort(view,a)}`:`在「${accountShort(view,a)}」`}}]:[]
  })
  if(f.accounts&&f.waiting>0)at.push({count:f.waiting,part:{text:en?'queued':'在排队',keep:true}})
  if(!at.length)return [{text:en?`${who}${f.waiting>0?` (${f.waiting} queued)`:''} will switch together.`:`${who}${f.waiting>0?`（${f.waiting} 个在排队）`:''}，换线路时一起换。`},...cost]
  const open=f.total-at.reduce((n,x)=>n+x.count,0)
  if(open>0)at.push({count:open,part:{text:en?'unassigned':'还没定账号',keep:true}})
  if(at.length===1)return en?[{text:`${who} ${f.total>1?'are all ':'is '}`},at[0]!.part,{text:'; switches together.'},...cost]
    :[{text:who+(f.total>1?'都':'')},at[0]!.part,{text:'，换线路时一起换。'},...cost]
  const items=at.flatMap(({count,part},i):ScopePart[]=>{
    const n=count+(en?' ':' 个')
    return [...i?[{text:en?', ':'，'}]:[],...part.keep?[{text:n+part.text,keep:true}]:[{text:n,keep:true},part]]
  })
  return [{text:who+(en?': ':'：'),keep:true},...items,{text:en?'. Switches together.':'。换线路时一起换。'},...cost]
}

export function PickScope({view,id}:{view:LiveViewExt;id:string}):JSX.Element|null {
  useLocale()
  const scope=pickScope(view)
  return scope?<p id={id} className="sfl-note sfl-auto-next" data-sfl="pick-scope">
    {scope.map((p,i)=>p.warn?<span key={i} className="sfl-warn-text">{p.text}</span>
      :p.keep?<span key={i} style={{whiteSpace:'nowrap'}}>{p.text}</span>:p.text)}</p>:null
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
  const {sessionOnly}=props
  const choices=picksOf(view)
  const routes=choices.filter(p=>p!=='auto')
  const picks=sessionOnly?choices.filter(p=>p==='auto'||(!isPaygRoute(view,p)&&view.channels.find(c=>c.id===p)?.billing!=='unknown')):choices
  const taskCost=sessionOnly&&!view.model&&officialRow(view,now)?.on
    ?isOfficialBalanceRoute(view.pick)
      ?t('当前线路是官方余额，用到会扣费。','The current route uses Official Balance and is billed.')
      :view.manualPaymentFor?t('「自动」不会使用官方余额。','Auto won’t use Official Balance.')
      :t('选「自动」时，订阅不够用可能会扣费。','Auto may bill Official Balance when subscriptions cannot cover the request.')
    :undefined
  const session={view,facts:sessionFacts(view)}
  const {cap,issue}=props
  const scopeId=useId()
  const noneSetUp=noneAdded(diags,view)
  const needsModel=model.known&&!model.selected&&!model.switching
  const goneEps=goneEndpointsOf(view.endpointPlan,view.endpoints)
  const pinned=ownAccount(view)
  const pinnedLabel=pinned&&safeRawText(pinned.label,48)
  const preferred=!needsModel&&pinned&&pinnedLabel?{...pinned,label:pinnedLabel}:undefined
  const callout=view.endpointsLocked?calloutIssue(issue)
    :(needsModel&&issue?.kind==='payg-fallback')||(noneSetUp&&!(issue?.route&&isPaygRoute(view,issue.route)))||(wait?.resting&&issue?.route&&diags[issue.route]!.tone==='warn')?undefined:calloutIssue(issue)
  const calloutRoute=callout&&callout.kind!=='all-disabled'?(callout.route??(view.pick!=='auto'?view.pick:undefined)):undefined
  const lines=noneSetUp?[]:quotaLines(view,now,cap,!needsModel)
  const next=view.nextAuto
  const costHint=next&&!isPaygRoute(view,next.route)?autoBalanceWarning(view):undefined
  const nextLine=!needsModel&&!sessionOnly&&next&&diags[next.route]?.state==='ready'&&callout?.kind!=='payg-fallback'
    ?[nextAutoText(next,view),nextQuotaNote(lines.find(l=>l.route===next.route),now)].filter(Boolean).join(' · '):undefined
  const hostNote=view.message===view.keepWarm?.offUnsaved?undefined:safeText(view.message,240)
  const settingsNotice=safeText(view.settingsNotice,240)
  const defaultModel=sessionOnly?undefined:view.defaultModel
  const resolvedDefaultName=defaultModel
    ?model.nameOf?.(defaultModel.provider,defaultModel.model)?.replace(/\s+/g,' ').trim().slice(0,80)
    :undefined
  const defaultIsLive=defaultModel?.provider===LIVE_PROVIDER&&(defaultModel.model===LIVE_MODEL||view?.models?.some(m=>m.on&&m.id===defaultModel.model)===true)
  const liveModelName=t(LIVE_MODEL_NAME,'Flash 1214 · Smart Subscription')
  const modelImpact=!sessionOnly&&needsModel&&!defaultIsLive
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
      opened=await (onOpenSettings?onOpenSettings():openDshModelSettings(doc,{page,signal:ac.signal,signedIn:page==='account'?false:undefined}))
    } catch { /* Show the manual path at the entry the user chose. */ }
    if(!mountedRef.current||ac.signal.aborted)return
    openAbortRef.current=null
    setOpeningSettings(false)
    if(opened)(props.onSettingsOpened??onClose)()
    else if(onFailed)onFailed()
    else setSettingsFallback(page)
  }

  const addAccount=(doc:Document)=>{if(!openAddAccount())void triggerOpenSettings(doc)}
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
  const picked=pickedNote(view,pickedAway(view,diags[view.pick]),now)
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
    {!sessionOnly&&!noneSetUp&&<GlobalBar props={props} cap={cap}/>}
    {props.note?.tone==='error'&&<p className="sfl-field-error" role="alert" data-sfl="save-note">{tr(props.note.text)}</p>}
    <section ref={firstSection} className="sfl-section" aria-label={t('选择线路','Select route')} data-sfl="pick-section">
      <div className="sfl-route-meta">
        <div className="sfl-route-head">
          <div className="sfl-seg-row" data-sfl-base="">
            <span aria-hidden="true">{t('线路','Route')}</span>
            <div className="sfl-seg" role="group" aria-label={sessionOnly?t('本任务的线路','Route for this task'):t('线路，'+PICK_REACH,'Route. Switching routes applies to this chat and its spawned tasks; already-sent messages are unchanged')}
              aria-describedby={(sessionOnly?taskCost:view.followers)?scopeId:undefined} data-sfl="pick-seg" onKeyDown={onRoutesKeyDown}>
              {picks.map(pick=><RouteChoice key={pick} pick={pick} view={view} diags={diags} now={now}
                description={pick==='auto'?autoSpeech(view,routes,nextLine):undefined}
                locked={!model.selected||busy!==null} pending={busy==='pick'&&pendingPick===pick} onPick={onPick}/>)}
            </div>
          </div>
          {sessionOnly
            ?taskCost&&<p id={scopeId} className="sfl-note sfl-warn-text" data-sfl="pick-scope">{taskCost}</p>
            :<PickScope view={view} id={scopeId}/>}
        </div>
        {wait
          ?<p className="sfl-note sfl-auto-next" data-sfl="waiting"><span className="sfl-warn-text">{wait.text}</span></p>
          :<SessionAccount {...session} preferred={preferred}/>}
        {!wait&&!preferred&&view.pick==='auto'&&nextLine&&<p className="sfl-note sfl-auto-next" data-sfl="auto-next">{nextLine}{costHint&&<span className="sfl-warn-text">{t('。','. ')}{costHint}</span>}</p>}
        {wait?.canAdd&&<button type="button" className="sfl-btn" data-sfl="wait-add-account" onClick={e=>addAccount(e.currentTarget.ownerDocument)}>{t('加账号','Add account')}</button>}
        {!sessionOnly&&!noneSetUp&&<ShareMode view={view} openManage={openManage}/>}
      </div>
      {picked&&<p className="sfl-note" data-sfl="picked-note">{picked}</p>}
      {failure?.kind==='pick'&&<p className="sfl-field-error" role="alert" data-sfl="pick-error">{tr(failure.text)}</p>}
      {needsModel&&(sessionOnly||!noneSetUp)&&<div className="sfl-note" data-sfl="not-selected">
        <span>{isEn()?`Select “${liveModelName}” in the model menu to activate these routes.`:`在模型菜单选「${LIVE_MODEL_NAME}」后，这里的线路才会生效。`}{modelImpact}</span>{useModelButton}
      </div>}
      {!sessionOnly&&noneSetUp&&<div className="sfl-empty" data-sfl="setup-empty">
        <ol className="sfl-empty-steps">
          <li>
            <b>{view.discovered?.some(isReusableDiscovered)
              ?t('DSH 里已有可接入的订阅账号，点「加账号」核对密钥后接入。','DSH already has a subscription account you can link. Click “Add account” to check its key and connect it.')
              :t('添加一个订阅账号，填入 API 密钥。','Add a subscription account and enter its API key.')}</b>
            <button type="button" className="sfl-btn sfl-btn-primary" data-sfl="setup-add"
              aria-disabled={busy!==null||openingSettings||undefined} aria-busy={openingSettings||undefined}
              onClick={e=>addAccount(e.currentTarget.ownerDocument)}>{openingSettings?t('正在打开设置…','Opening settings…'):t('加账号','Add account')}</button>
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
    {!sessionOnly&&<>
    {callout?<IssueCallout primary={view.endpointsLocked===true||(quietLoginNotice&&repairKey)} issue={callout} blocked={calloutBlocked}
      canPick={model.selected} onAction={runIssueAction}/>:!foldDiff&&differenceCard}
    {settingsNotice&&<p className="sfl-warn-text" role="status" data-sfl="settings-notice">{settingsNotice}</p>}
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
      {awakeFailed&&<p className="sfl-warn-text sfl-awake-banner" role="status" data-sfl="keep-awake-failed">{t(AWAKE_FAILED,'Could not prevent sleep. Adjust the sleep timeout in system power settings.')}</p>}
    </details>}
    {lines.filter(line=>!notSetUp(diags[line.route]!)).map(line=>{
      const covered=callout?.action?.kind==='settings'&&calloutRoute===line.route
      const repair=covered||isPaygRoute(view,line.route)?undefined:{open:triggerOpenSettings,blocked:busy!==null||openingSettings}
      return <QuotaBlock key={line.route} line={line} repair={repair} openManage={openManage}/>
    })}
    {!noneSetUp&&!view.endpointsLocked&&<AddAccountRow blocked={busy!==null||openingSettings} onAdd={addAccount}/>}
    {!noneSetUp&&<section className="sfl-section" aria-label={t('线路详情','Route details')} data-sfl="capacity-section">
      <TopologyView view={view} cap={cap} now={now} detailsRef={detailsRef} onToggle={onDetailsToggle}/>
    </section>}
    </>}
    <section className="sfl-section" aria-label={t('本会话状态','This chat status')} data-sfl="session-facts">
      <div className="sfl-caption" data-sfl-base=""><span>{t('本会话','This chat')}</span>
        {showDefaultSubscription&&<span data-sfl="default-subscription">
          <SrOnly>{t('，',', ')}</SrOnly>{t('新会话默认也是智能订阅','Default for new chats')}</span>}</div>
      {showDefaultModelHint&&<p className="sfl-note" data-sfl="default-model-hint">
        {resolvedDefaultName
          ?t('新会话和自动化任务会用 '+resolvedDefaultName+'，不是智能订阅。',`New chats and automations use ${resolvedDefaultName} instead of Smart Subscription. `)
          :t('新会话和自动化任务默认不用智能订阅。','New chats and automations do not use Smart Subscription by default. ')}{t('想改，就在输入栏右侧的模型菜单选。','Change it in the composer model menu.')}
      </p>}
      <SentFacts {...session} inactive={needsModel} waiting={wait!==undefined} told={toldRoute(callout)}/>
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
      <b>{issue.summary}</b>
      {issue.next&&<span>{issue.next}</span>}
    </div>
    {act&&<button type="button" className={primary?'sfl-btn sfl-btn-primary':'sfl-btn'} data-sfl={'issue-'+act.kind}
      aria-disabled={actionDisabled||undefined} onClick={e=>{if(!actionDisabled)onAction(act,e)}}>{act.label}</button>}
  </div>
}

// 月度余额的排序只包括本次可以接单的账号。保留其他选路原因的原文。
function nextAutoText(next:NonNullable<LiveViewExt['nextAuto']>,view:LiveViewExt):string {
  if(isPaygRoute(view,next.route))return t('新对话会用官方余额，会扣费：订阅账号都在忙或用不了','New chats will use Official Balance (billed): subscription accounts are busy or unavailable')
  const reason=next.reason.replace(/，(?:剩得最多|最多)$/,'，可用账号中最高')
  return isEn()?`New chats start with ${accountShort(view,next)}: ${tr(reason).replace(/，可用账号中最高$/,', highest among available')}`:`新对话先用 ${accountShort(view,next)}：${reason}`
}

function autoSpeech(view:LiveViewExt,all:readonly string[],nextLine:string|undefined):string {
  // 没钱自动关掉的官方还列着，好让人看到原因，但不会用到它。
  const official=!view.manualPaymentFor&&officialRow(view)?.on?all.filter(r=>isOfficialBalanceRoute(r)):[],subscriptions=all.filter(r=>!isOfficialBalanceRoute(r))
  const sep=t('、',', '),names=(rs:readonly string[])=>rs.map(r=>routeName(r,view)).join(sep)
  const spd=autoSpeedInfo(view)
  const mode=shareModeLabel(view.sharePolicy?.mode??'balance')
  const base=official.length===0
    ?t(`${mode}，在 ${names(subscriptions)} 里自动选`,`${mode}; auto-select across ${names(subscriptions)}`)
    :t(`${mode}，先在 ${names(subscriptions)} 里选，都不够用才用 ${names(official)}，会扣费`,`${mode}; prefer ${names(subscriptions)}, fall back to ${names(official)} (billed)`)
  return [base,nextLine,spd.note].filter(Boolean).join(t('；','; '))
}

function RouteChoice({pick,view,diags,now,description,locked,pending,onPick}:{
  pick:LivePick;view:LiveViewExt;diags:Diags;now:number;description:string|undefined;locked:boolean;pending:boolean;onPick:(pick:LivePick)=>void
}):JSX.Element {
  const descId=useId()
  const diag=pick==='auto'?undefined:diags[pick]
  const status=(diag?routeAccountsStatus(diag,accountsOf(view,pick,now)):accountsStatus(view,now))??pickStatus(pick,diags,view)
  return <button type="button" className="sfl-seg-btn" data-sfl-route={pick} data-sfl-meter-state={diag?.state}
    aria-pressed={view.pick===pick} aria-disabled={locked||undefined} aria-busy={pending||undefined}
    aria-label={pickName(pick,view)+t('：',': ')+tr(status.tag)} aria-describedby={pick==='auto'?descId:undefined}
    onClick={()=>{if(!locked)onPick(pick)}}>
    {pickShort(pick,view)}{pending?'…':''}
    {pick==='auto'&&<span id={descId} className="sfl-sr">{description}</span>}
  </button>
}

interface WaitLine {text:string;spoken:string;resting:boolean;canAdd:boolean}
/** 只在本会话没有在途请求时显示等待原因。 */
export function waitLine(view:LiveViewExt,now:number,{waitingSuppressed,sessionOnly}:Pick<PanelProps,'waitingSuppressed'|'sessionOnly'>):WaitLine|undefined {
  const waiting=waitingSuppressed||view.projection?.active?undefined:view.projection?.waiting
  if(!waiting)return undefined
  const text=formatWaitingText(waiting,view.projection?.waitDetail,view,now,sessionOnly)
  return {text,spoken:text.replace(isEn()?/\s*\((?!UTC[+-]\d+(?::\d{2})?\))(?:[^()]|\([^()]*\))*\)/g:/（[^）]*）/g,''),
    resting:waiting.reason==='rate_limited'||waiting.reason==='quota_reset',canAdd:anotherAccountHelps(waiting,view,sessionOnly)}
}
