/** Flash 1214 · subscription client (DSH web client entry).
 *
 * - conversation.input.right: 小条「每号一格」, one bar per account (client-quota.ts), click opens popover.
 * - One LiveDock per session (keyed by session id): no answer, reading or failure crosses sessions.
 * - conversation.input.model.options: one menu row that opens the same popover.
 * - conversation.input.dock: one line while the message waits for a quota.
 * - conversation.composer.dock: passive reminder for queued user input while idle.
 * - settings.section: SettingsInfo (re-exported from client-settings.tsx, supports zero-session cold start).
 * Requests go through src/client/remote.ts `request`; bundle with define __SMART_CSS__. */
import {Fragment,useCallback,useEffect,useId,useRef,useState,type CSSProperties,type FC,type JSX,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {ISessions} from '@deepseek-ai/dsh-api-session-controller/client'
import type {Context} from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {SessionStandardProps} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {ConnectionHandle} from '@deepseek-ai/dsh-client-connection/client'
import {request,simulationPackage} from '../src/client/remote.ts'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand,type LivePick} from './contracts.ts'
import {
  OFFICIAL_BALANCE_ROUTE,PAYS_NEXT,UPDATED,accountsOf,activePickIssue,asLiveView,capacityOf,clock,cutOffText,
  diagnoseRouteMeter,formatWaitingText,isOfficialBalanceRoute,isPaygRoute,isWaitingFault,mutationError,noneAdded,notSetUp,
  onRequestOpen,pickName,pickShort,pickStatus,publishPick,publishQuotaWait,quotaWaitText,requestOpen,routesOf,sessionFacts,stateTone,useLive,useModel,usePublishedPick,
  type Channel,type LiveViewExt,type Mutation,
} from './client-live.tsx'
import {dayClock} from './client-health.ts'
import {useDifferenceAck} from './client-differences.tsx'
import {useSaves} from './client-cells.tsx'
import {useOfficialSwitch} from './client-official.ts'
import type {SharePolicyInput} from './client-share.tsx'
import {PanelContent,type Note,type Page} from './client-panel.tsx'
import {BoltIcon,type Tone} from './client-ui.tsx'
import {accountInjections,connectHostUi,queueResumeAvailable} from './client/host-bridges.ts'
import {accountsPlugin} from './client-accounts.tsx'
import {activitySpeech} from './client-receipts.tsx'
import {PendingDock,QuotaWaitLine,leftOutText,limitedReplyText} from './client-pending.tsx'
import {autoBalanceWarning,chipWord,ownAccount,quotaLines,quotaSpeech,stripLines} from './client-quota.ts'
import {SettingsInfo,composerRow,usePopoverBehavior,type ActiveDock,type SettingsHub} from './client-settings.tsx'
import {isEn,t,tr,useLocale} from './client-i18n.ts'
import {connectOff} from './client-off.tsx'
export {SettingsInfo,type SettingsHub} from './client-settings.tsx'

declare const __SMART_CSS__:string

export const name=simulationPackage+'/client'
export const inject=['slots','remote','sessions','modelDirectories']

export type DraftHost={ready:()=>boolean;open:(prompt:string)=>Promise<boolean>}
type Seat=MenuSeat&{channel:Channel;gateway?:SettingsHub['gateway'];update?:(command:import('./update-contract.ts').UpdateAction)=>Promise<unknown>;sessionOnly?:boolean;registerDock?:SettingsHub['registerDock'];draftHost?:DraftHost}
type MenuSeat={id:string;directory?:ModelDirectory|undefined;readOnly:boolean}
type Kit={useDocumentPortal?:(()=>FC<{children?:ReactNode}>)|undefined}

// Docks currently mounted per session, so the model-menu row never opens nothing.
const docks=new Map<string,number>()
const dockListeners=new Set<()=>void>()
function markDock(id:string,delta:number):void {
  const n=(docks.get(id)??0)+delta
  if(n>0)docks.set(id,n);else docks.delete(id)
  for(const listener of dockListeners)listener()
}

/** Whether the entry is on screen: hidden/off-screen sessions pause snapshot polling. */
export function useShown(el:HTMLElement|null):boolean {
  const [shown,setShown]=useState(true)
  useEffect(()=>{
    const Observer=el?.ownerDocument.defaultView?.IntersectionObserver
    if(!el||!Observer)return
    const observer=new Observer(entries=>{
      const last=entries[entries.length-1]
      if(last)setShown(last.isIntersecting)
    })
    observer.observe(el)
    return ()=>observer.disconnect()
  },[el])
  return shown
}

/** Fold composer chip before DSH folds its own model name on a crowded composer row. */
export function useFold(trigger:HTMLElement|null,recheck?:unknown):boolean {
  const [fold,setFold]=useState(false)
  useEffect(()=>{
    const win=trigger?.ownerDocument.defaultView
    if(!trigger||!win?.ResizeObserver)return
    const box=composerRow(trigger,win)??trigger.parentElement
    if(!box)return
    const measure=()=>{
      const wasFold=trigger.dataset.sflFold,wasWaitCompact=trigger.dataset.sflWaitCompact
      if(wasFold!==undefined)delete trigger.dataset.sflFold
      if(wasWaitCompact!==undefined)delete trigger.dataset.sflWaitCompact
      const compact=box.hasAttribute('data-model-compact')
      if(compact)box.removeAttribute('data-model-compact')
      const style=win.getComputedStyle(box)
      const available=box.getBoundingClientRect().width-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0)
      const widths=Array.from(box.children,child=>child.getBoundingClientRect().width).filter(width=>width>0)
      const textEl=trigger.querySelector<HTMLElement>('.sfl-trigger-text')
      const clipped=textEl!==null&&textEl.scrollWidth>textEl.clientWidth+0.5
      if(compact)box.setAttribute('data-model-compact','')
      if(wasFold!==undefined)trigger.dataset.sflFold=wasFold
      if(wasWaitCompact!==undefined)trigger.dataset.sflWaitCompact=wasWaitCompact
      const needed=widths.reduce((sum,width)=>sum+width,0)+Math.max(0,widths.length-1)*(parseFloat(style.columnGap)||0)
      setFold(clipped||needed>available+0.5)
    }
    let frame:number|undefined
    const observer=new win.ResizeObserver(()=>{frame??=win.requestAnimationFrame(()=>{frame=undefined;measure()})})
    observer.observe(box)
    for(const child of box.children)observer.observe(child)
    measure()
    return ()=>{observer.disconnect();if(frame!==undefined)win.cancelAnimationFrame(frame)}
  },[trigger,recheck])
  return fold
}

type DockProps=Seat&Kit&{useSession?:SessionStandardProps['useSession']}

export function Dock(props:DockProps):JSX.Element|null {
  if(props.readOnly)return null
  const {useSession,...seat}=props
  return useSession
    ?<SessionDock key={seat.id} {...seat} useSession={useSession}/>
    :<LiveDock key={seat.id} {...seat}/>
}

function SessionDock({useSession,...seat}:Seat&Kit&{useSession:SessionStandardProps['useSession']}):JSX.Element {
  const running=useSession(s=>s.running)
  const submitting=useSession(s=>s.pendingSubmissions.length>0)
  const attempted=useSession(s=>s.promptAttempted)
  return <LiveDock {...seat} turnKnown turnRunning={running} turnSubmitting={submitting} turnAttempted={attempted}/>
}

function LiveDock({id,channel,sessionOnly,update,gateway,directory,useDocumentPortal,registerDock,draftHost,turnKnown=false,turnRunning=false,turnSubmitting=false,turnAttempted=false}:Seat&Kit&{
  turnKnown?:boolean;turnRunning?:boolean;turnSubmitting?:boolean;turnAttempted?:boolean
}):JSX.Element {
  const locale=useLocale()
  const Portal=useDocumentPortal?.()
  const model=useModel(directory)
  const [open,setOpen]=useState(false)
  const [page,setPage]=useState<Page>('main')
  const [note,setNote]=useState<Note>(null)
  const [limitNote,setLimitNote]=useState<Note>(null)
  const [shareError,setShareError]=useState<string|undefined>(undefined)
  const pendingShare=useRef<SharePolicyInput|null>(null)
  const shareRunning=useRef(false)
  const [trigger,setTrigger]=useState<HTMLButtonElement|null>(null)
  const [panel,setPanel]=useState<HTMLDivElement|null>(null)
  const shown=useShown(trigger)
  const live=useLive(channel,{open,selected:model.selected&&shown,chosen:model.known?model.selected:undefined,running:turnRunning,submitting:turnSubmitting,attempted:turnAttempted})
  const saves=useSaves(live.run,live.view&&{endpointPlan:live.view.endpointPlan,editEpochs:live.view.editEpochs})
  const panelId=useId()
  const view=live.view,updated=live.error===UPDATED
  const {officialError,officialPending,onSetOfficial,clearOfficialError}=useOfficialSwitch(live,saves,page==='main')
  /** The manage page shows the official balance's failure in the same place as a note: closing one closes both. */
  const changeNote=useCallback((next:Note)=>{setNote(next);if(next===null)clearOfficialError()},[clearOfficialError])
  const composing=useRef(false)

  useEffect(()=>{markDock(id,1);return ()=>markDock(id,-1)},[id])
  useEffect(()=>registerDock?.(id,(targetPage:Page='main')=>{setPage(targetPage);setOpen(true)}),[id,registerDock])
  useEffect(()=>onRequestOpen(id,()=>{setPage('main');setOpen(true)}),[id])
  const pickLabel=view&&pickShort(view.pick,view)
  useEffect(()=>{publishPick(id,view?.pick,pickLabel)},[id,view?.pick,pickLabel])
  useEffect(()=>()=>publishPick(id,undefined),[id])

  const close=useCallback((restoreFocus:boolean)=>{
    composing.current=false
    setOpen(false)
    if(restoreFocus)trigger?.focus({preventScroll:true})
  },[trigger])

  const onToggle=()=>{
    if(open){close(false);return}
    setPage('main')
    setOpen(true)
  }

  const onPick=async(pick:LivePick)=>{
    if(!view||live.busy!==null||!model.selected)return
    if(pick===view.pick&&(!sessionOnly||view.picked)){close(true);return}
    const result=await live.run({kind:'pick',value:pick})
    if(result.ok)close(true)
  }
  const onUseModel=async():Promise<boolean>=>{
    const row=directory?.store.getSnapshot().groups.find(g=>g.id===LIVE_PROVIDER)?.models.find(m=>m.id===LIVE_MODEL)
    if(!directory||!row)return false
    const effort=row.reasoning?.defaultEffort
    try{return (await directory.select({provider:LIVE_PROVIDER,model:LIVE_MODEL,...effort===undefined?{}:{reasoningEffort:effort}})).ok}
    catch{return false}
  }
  const onRefresh=()=>{if(view&&!live.refreshing)void live.run({kind:'refresh'})}
  const send=async(command:Mutation,done?:(view:LiveViewExt)=>Note,say=setNote)=>{
    setNote(null);setLimitNote(null)
    const result=await live.run(command)
    if(!result.ok)say({tone:'error',get text(){return mutationError(command.kind,result.error)}})
    else if(done)say(done(result.view))
  }
  const onSetSharePolicy=async(policy:SharePolicyInput)=>{
    pendingShare.current=policy
    if(shareRunning.current)return
    shareRunning.current=true;setShareError(undefined)
    try{
      while(pendingShare.current){
        const next=pendingShare.current
        pendingShare.current=null
        const result=await live.run({kind:'setSharePolicy',policy:next})
        setShareError(result.ok?undefined:result.error)
      }
    }finally{shareRunning.current=false}
  }
  const diffs=useDifferenceAck(live.run,view)

  const now=Date.now()
  const facts=view?sessionFacts(view):undefined
  const inFlight=facts?.inFlight,lastUsed=facts?.lastUsed
  const cap=view?capacityOf(view):undefined
  const routes=view?routesOf(view):[]
  const diags=view?Object.fromEntries(routes.map(r=>[r,diagnoseRouteMeter(view,r,now)])):undefined
  const pickIssue=view&&cap&&diags?activePickIssue(view,diags,cap,now):undefined
  // What the page lists: its lines, its accounts, and the settings this Host has. Readings, requests, folds and switches
  // are left out, so none of them can move the popover. Undefined: a page that keeps its own height.
  const structure=sessionOnly||!view||!diags||updated||noneAdded(diags,view)?undefined:JSON.stringify([
    view.endpointPlan.groups.map(g=>[g.route,g.id]),view.endpointPlan.endpoints.map(e=>e.id),
    [view.keepWarm,view.keepAwake,view.compaction,view.models,view.discovered].map(x=>x!==undefined),
  ])
  const onPanelKey=usePopoverBehavior({open,trigger,panel,page,structure,composing,setPage,close})

  const waitingSuppressed=turnKnown&&!turnRunning&&!turnSubmitting
  const waiting=model.selected&&!inFlight&&!waitingSuppressed?view?.projection?.waiting:undefined
  const waitDetail=waiting?view?.projection?.waitDetail:undefined
  const idle=!inFlight&&!waiting&&!turnRunning&&!turnSubmitting
  const quotaWait=view&&(quotaWaitText(waiting,view,now,sessionOnly)??(model.selected
    ?leftOutText(view,idle)??(idle?limitedReplyText(view,lastUsed):undefined):undefined))
  useEffect(()=>{publishQuotaWait(id,quotaWait)},[id,quotaWait])
  useEffect(()=>()=>publishQuotaWait(id,undefined),[id])
  const strip=model.selected&&view?stripLines(quotaLines(view,now,cap),view.pick):[]
  const word=strip.length?chipWord(strip):undefined
  const officialUsable=(r:string):boolean=>diags?.[r]?.state==='ready'
  const inFlightOfficial=Boolean(model.selected&&view&&inFlight&&isOfficialBalanceRoute(inFlight.route))
  const lastUsedOfficial=Boolean(model.selected&&view&&lastUsed&&lastUsed.state!=='unsent'&&isOfficialBalanceRoute(lastUsed.route))
  // 自己的账号满了是先等它，排着队也还没花钱：都不算「下一条就扣费」。
  const newPays=view?.pick==='auto'&&!inFlight&&!waiting&&!ownAccount(view)&&view.nextAuto!==undefined&&isPaygRoute(view,view.nextAuto.route)
  const nextOfficial=Boolean(model.selected&&view&&(pickIssue?.kind==='payg-fallback'||newPays||(view.pick!=='auto'&&isOfficialBalanceRoute(view.pick)&&officialUsable(view.pick))))
  const showOfficialBadge=inFlightOfficial||nextOfficial||(strip.length===0&&lastUsedOfficial&&lastUsed!==undefined&&officialUsable(lastUsed.route))
  const costHint=model.selected&&view&&!inFlight&&!waiting&&!showOfficialBadge?autoBalanceWarning(view):undefined
  const officialDiag=diags?.[OFFICIAL_BALANCE_ROUTE]
  const officialBadgeText=view&&isOfficialBalanceRoute(view.pick)
    ?(officialDiag?.balanceCny!==undefined?'¥'+officialDiag.balanceCny.toFixed(2)
      :officialDiag?.balanceUsd!==undefined?'$'+officialDiag.balanceUsd.toFixed(2):t('余额','Balance'))
    :t('官方','Official')
  const waitAt=waiting?.until!==undefined&&waiting.until-now>24*3_600_000?dayClock(waiting.until,now):clock(waiting?.until,false,now)
  // The entry has room for a day or an hour. The panel says both.
  const waitAtText=waitAt?tr(waitAt).replace(/ \d{1,2}:\d\d$/,''):undefined
  const waitFault=Boolean(waiting&&view&&isWaitingFault(waiting,view,waitDetail?.paysFrom===0&&!waitDetail.waitsFor))
  const waitText=!waiting?undefined:waitDetail?.quotaHolds?.billing?t('排队 · 计费待核对','Queued · check billing')
    :waitDetail?.quotaHolds?.unread?t('排队 · 查额度','Queued · checking'):waiting.reason==='quota_reset'?(waitAtText?t('用完了，等 '+waitAtText,'Used up, back '+waitAtText):t('用完了，等恢复','Used up, waiting'))
    :waiting.reason==='capacity'?t('排队 · 线路忙','Queued · busy'):waitFault?t('排队 · 线路故障','Queued · route error'):waiting.reason==='rate_limited'?t('排队 · 等线路恢复','Queued · cooling'):t('排队 · 查额度','Queued · checking')
  const pickDiag=view&&diags&&view.pick!=='auto'?diags[view.pick]:undefined
  const unset=view?.pick==='auto'?diags!==undefined&&noneAdded(diags,view):pickDiag!==undefined&&notSetUp(pickDiag)
  let text='',summary=''
  if(model.selected){
    if(!view){
      text=updated?t('请重开 DSH','Restart DSH'):live.error?t('未连接','Disconnected'):t('读取中','Loading')
      summary=updated?t(UPDATED,'Smart Flash was just updated. Please restart DSH.'):live.error?t('暂时查不到线路状态','Unable to read route status'):t('正在读取线路状态','Loading route status')
    }else{
      const pShort=pickShort(view.pick,view)
      if(inFlight){
        const fShort=pickShort(inFlight.route,view)
        if(inFlightOfficial)text=view.pick==='auto'||view.pick===inFlight.route?pShort:pShort+t(' · 官方回答中',' · Official replying')
        else text=view.pick==='auto'?pShort+' · '+fShort:view.pick!==inFlight.route?pShort+' · '+fShort+t(' 回答中',' replying'):pShort
      }else{
        const showLastRoute=view.pick==='auto'&&lastUsed&&!isOfficialBalanceRoute(lastUsed.route)
        text=showLastRoute?pShort+' · '+pickShort(lastUsed.route,view):pShort
      }
      if(unset&&!inFlight&&!waiting)text=pShort+' · '+(pickDiag?.status?.paymentSourceUnavailable?tr('付款来源待确认'):t('未接入','Not connected'))
      if(waitText)text=pShort+' · '+waitText
      const tag=diags?pickStatus(view.pick,diags,view).tag:undefined
      const chip=waiting&&waitDetail?.paysFrom!==undefined&&tag===PAYS_NEXT.tag?undefined:tag
      const chipText=chip?tr(chip):undefined,pName=pickName(view.pick,view)
      summary=[
        ...(live.error?[cutOffText(live.viewAt)]:[]),
        ...(strip.length?[quotaSpeech(strip)]:[]),
        isEn()?`Next: ${pName}${chipText?` (${chipText})`:''}`:'下次用 '+pName+(chipText?'（'+chipText+'）':''),
        ...activitySpeech(view,inFlight,lastUsed,waiting?formatWaitingText(waiting,waitDetail,view,now,sessionOnly):t('当前空闲','Idle')),
      ].join(t('；','; '))
    }
  }else{
    summary=model.switching?t('模型切换中','Switching model'):t('当前模型没用智能订阅，点开看怎么换','Smart Subscription is not active on this model. Click to switch.')
  }

  const repair=update&&!sessionOnly?view?.updates:undefined
  const [seenRepair,setSeenRepair]=useState(false)
  useEffect(()=>{if(!repair?.repairedVersion)setSeenRepair(false);else if(open)setSeenRepair(true)},[open,repair?.repairedVersion])
  const repairHint=repair?.notice==='repair'?t('安装记录待修复','Installation repair needed')
    :repair?.notice==='installing'&&repair.recovery?t('正在修复安装记录','Repairing installation record')
    :repair?.repairedVersion&&!seenRepair?t('安装记录已修复','Installation record repaired'):undefined
  const fold=useFold(trigger,[locale,text,waitText,word?.text,repairHint,costHint,showOfficialBadge].join('|'))
  const scopeRoutes=view?(view.pick==='auto'?routes.filter(r=>!isPaygRoute(view,r)):[view.pick]):[]
  const hasScopeBadFault=Boolean(view&&diags&&scopeRoutes.some(r=>{
    const d=diags[r]
    return d?.tone==='bad'||accountsOf(view,r,now).some(a=>a.diag.tone==='bad')
  }))
  let dot:Tone|undefined
  if(model.selected){
    if(live.error)dot=updated?'warn':'bad'
    else if(inFlight)dot='busy'
    else if(waiting)dot=waiting.reason==='quota_reset'&&strip.length?undefined:waiting.reason==='quota_reset'||waiting.reason==='rate_limited'?'warn':'busy'
    else if(pickIssue&&!unset&&pickIssue.tone==='bad')dot='bad'
    else if(!unset&&hasScopeBadFault)dot='bad'
    else if(lastUsed?.state&&stateTone(lastUsed.state)==='warn')dot='warn'
  }
  const diffN=sessionOnly?0:view?.differences?.length??0,hasDiff=diffN>0
  const labelParts=[summary,costHint,repairHint,hasDiff?t(`有 ${diffN} 处变化待查看`,`${diffN} change${diffN===1?'':'s'} to review`):''].filter(Boolean)
  const lineName=(model.other??'Flash 1214')+t(' 订阅线路',' Subscription Routes')
  const label=lineName+(labelParts.length?t('：',': ')+labelParts.join(t('；','; ')):'')

  const node=open?<div ref={setPanel} id={panelId} className="sfl sfl-panel" role="dialog" tabIndex={-1}
    aria-label={lineName} data-sfl="panel" data-sfl-page={page} onKeyDown={onPanelKey}>
    {updated?<p className="sfl-body" role="status" data-sfl="updated">{t(UPDATED,'Smart Flash was just updated. Please restart DSH.')}</p>:<PanelContent update={update} gateway={gateway} view={view} viewAt={live.viewAt} error={live.error} busy={live.busy} refreshing={live.refreshing}
      sessionOnly={sessionOnly} peakPreviewStale={live.peakPreviewStale} nextPreviewStale={live.nextPreviewStale} pendingPick={live.pendingPick} failure={live.failure} model={model} page={page} setPage={setPage}
      saves={saves} note={page==='main'&&diffs.error&&hasDiff?{tone:'error',text:mutationError('markDifferencesSeen',diffs.error)}:note} setNote={changeNote} limitNote={limitNote}
      onPick={pick=>void onPick(pick)} onRefresh={onRefresh} onUseModel={onUseModel} onRetry={live.reread} settling={live.settling}
      onRebuild={()=>void send({kind:'rebuildEndpoints'},rebuilt=>rebuilt.endpointsLocked
        ?{tone:'error',get text(){return t('没能恢复默认线路，原来的设置没变，请稍后再试。','Could not restore default routes. Previous settings are unchanged. Please try again later.')}}:{tone:'ok',get text(){return t('已恢复默认线路，原来的设置另存了一份。','Default routes restored. A backup of your previous settings was saved.')}})}
      onFill={providerId=>void send({kind:'fillAccount',providerId},()=>({tone:'ok',get text(){return t('已补齐，选的思考强度在这个账号上也会生效。','Model details filled. Selected reasoning effort now applies to this account too.')}}))}
      onSetTotalLimit={limit=>void send({kind:'setTotalLimit',limit},()=>({tone:'ok',get text(){return limit===null?t('合计上限已改为自动。','Total cap set to Auto.'):t(`合计上限已设为 ${limit} 条。`,`Total cap set to ${limit}.`)}}),setLimitNote)}
      onSetKeepAwake={enabled=>void send({kind:'setKeepAwake',enabled})}
      onSetKeepWarm={on=>void send({kind:'setKeepWarm',on})}
      onSetCompactionPreset={preset=>void send({kind:'setCompactionPreset',preset})}
      onSetModel={(mid,on)=>void send({kind:'setModel',id:mid,on})}
      onSetSharePolicy={policy=>void onSetSharePolicy(policy)} shareError={shareError&&mutationError('setSharePolicy',shareError)}
      onSetOfficial={(on,oid)=>void onSetOfficial(on,oid)} officialError={officialError&&mutationError('setOfficial',officialError)} officialPending={officialPending} onClearOfficialError={clearOfficialError}
      draftHost={draftHost} onAckDiffs={diffs.acknowledge}
      waitingSuppressed={waitingSuppressed}
      onSettingsOpened={()=>close(false)} onClose={()=>close(true)}/>}
  </div>:null
  const layer=node?Portal?<Portal>{node}</Portal>:trigger?createPortal(node,trigger.ownerDocument.body):null:null

  const waitPrefix=view?pickShort(view.pick,view)+' · ':''
  return <span className="sfl sfl-dock">
    <button ref={setTrigger} type="button" className="sfl-trigger" data-sfl="trigger"
      data-sfl-selected={model.selected?'true':'false'} data-sfl-pick={view?.pick}
      data-sfl-fold={fold&&!waiting?'true':undefined}
      data-sfl-wait-compact={fold&&waiting?'true':undefined}
      data-sfl-inflight={inFlight?inFlight.route:undefined}
      data-sfl-payg={showOfficialBadge?'true':undefined}
      data-sfl-waiting={waiting?waiting.reason:undefined}
      data-sfl-diff={hasDiff?'true':undefined}
      data-sfl-cells={strip.length?'true':undefined}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open?panelId:undefined}
      aria-label={label} title={repairHint??costHint} onClick={onToggle}
      onKeyDown={e=>{
        if(!open||e.key!=='Escape')return
        if(e.nativeEvent.isComposing||e.keyCode===229){e.stopPropagation();return}
        e.preventDefault();e.stopPropagation();close(true)
      }}>
      <span className="sfl-bolt-wrap"><BoltIcon/>
        {repairHint?<span className="sfl-diff-dot" data-sfl="repair-signal" aria-hidden="true"/>
          :hasDiff&&<span className="sfl-diff-dot" data-sfl="diff-dot" aria-hidden="true"/>}
      </span>
      {strip.length>0&&<span className="sfl-chip" data-sfl="cells" data-sfl-stale={live.error?'true':undefined} aria-hidden="true">
        {strip.map(l=><Fragment key={l.route}>
          <span className="sfl-chip-line" data-on={l.on?'true':undefined}>{l.short}</span>
          <span className="sfl-cells" data-sfl-line={l.route}>
            {l.accounts.map(a=><span key={a.group} className="sfl-cell" data-sfl-cell={a.group} data-kind={a.kind}
              style={{'--sfl-fill':(a.left??0).toFixed(1)+'%'} as CSSProperties}><i/></span>)}
          </span>
        </Fragment>)}
      </span>}
      {waiting&&waitText
        ?<span className="sfl-trigger-text" data-sfl="chip-word" data-tone={waiting.reason==='quota_reset'||waiting.reason==='rate_limited'?'warn':undefined}>
          {strip.length?null:<span className="sfl-trigger-prefix">{waitPrefix}</span>}{waitText}</span>
        :strip.length>0
          ?word&&<span className="sfl-trigger-text" data-sfl="chip-word" data-tone={word.tone}>{word.text}</span>
          :text&&<span className="sfl-trigger-text" data-sfl="chip-text">{text}</span>}
      {costHint&&<span className="sfl-trigger-pct" data-sfl="entry-auto-cost" data-tone="warn" aria-hidden="true">{t('可能扣费','May charge')}</span>}
      {showOfficialBadge&&<span className="sfl-trigger-pct" data-sfl="entry-payg" data-tone="warn" aria-hidden="true">{officialBadgeText}</span>}
      {dot&&<span className="sfl-dot" data-sfl="chip-dot" data-tone={dot} aria-hidden="true"/>}
    </button>
    {layer}
  </span>
}

function useDockMounted(id:string):boolean {
  const [mounted,setMounted]=useState(()=>docks.has(id))
  useEffect(()=>{
    const update=()=>setMounted(docks.has(id))
    dockListeners.add(update);update()
    return ()=>{dockListeners.delete(update)}
  },[id])
  return mounted
}

/** One row in the native model menu. It opens the popover; it never changes the model. */
export function MenuEntry({id,directory,readOnly,dismiss}:MenuSeat&{dismiss:()=>void}):JSX.Element|null {
  useLocale()
  const model=useModel(directory,false)
  const pick=usePublishedPick(id)
  const mounted=useDockMounted(id)
  if(readOnly||!mounted)return null
  const value=model.selected?(pick?.label??t('已选用','Active')):t('未使用','Inactive')
  return <button type="button" role="menuitem" className="sfl sfl-menu-entry" data-sfl="menu-entry"
    onClick={()=>{dismiss();requestOpen(id)}}>
    <span className="sfl-menu-label"><BoltIcon/>{model.other??'Flash 1214'}{t(' 线路',' Routes')}</span>
    <span className="sfl-menu-value">{value}</span>
  </button>
}

function directoryOf(ctx:Context,sessionId:Parameters<Context['modelDirectories']['directoryFor']>[0]):ModelDirectory|undefined {
  try{return ctx.modelDirectories.directoryFor(sessionId)}catch{return undefined}
}

function sessionAccess(ctx: Context, sessionId: Parameters<ISessions['subagentAddress']>[0]) {
  const id = String(sessionId)
  try {
    const sessions: object | undefined = ctx.sessions
    if (sessions == null || !('subagentAddress' in sessions)) return { id, readOnly: false, sessionOnly: false }
    const lookup = sessions.subagentAddress
    const address: ReturnType<ISessions['subagentAddress']> | null =
      typeof lookup === 'function' ? lookup.call(sessions, sessionId) : null
    const sessionOnly = address?.mode === 'continuable'
    return { id, readOnly: address !== undefined && !sessionOnly, sessionOnly }
  } catch {
    return { id, readOnly: true, sessionOnly: false }
  }
}

export function createDraftHost(ctx:Context,sessionId:string):DraftHost {
  const get=(k:string)=>{try{return (ctx as unknown as {get(n:string):unknown}).get(k)}catch{return undefined}}
  const apis=()=>{
    const s=ctx.sessions as unknown as {create?:(o?:{workspaceId?:string})=>Promise<string>;binding?:(id:string)=>unknown}|undefined
    const ws=get('uiWorkspace') as {openSession?:(id:string)=>void}|undefined
    const conv=get('conversation') as {input?:{requestDraftInitialization?:(b:unknown,o:{prompt:string;whenDraftExists:'replace'})=>string}}|undefined
    return typeof s?.create==='function'&&typeof s?.binding==='function'&&typeof ws?.openSession==='function'&&typeof conv?.input?.requestDraftInitialization==='function'?{s,ws,conv}:undefined
  }
  return {ready:()=>apis()!==undefined,open:async(prompt:string)=>{
    const a=apis();if(!a)return false
    try{
      const wid=(get('workspaces') as {list?:{getSnapshot?:()=>{items?:{workspaceId?:string;sessionIds?:string[]}[]}}}|undefined)?.list?.getSnapshot?.().items?.find(w=>w.sessionIds?.includes(sessionId))?.workspaceId
      const sid=await a.s.create!(wid?{workspaceId:wid}:undefined);a.ws.openSession!(sid)
      const b=a.s.binding!(sid);return b!==undefined&&a.conv.input!.requestDraftInitialization!(b,{prompt,whenDraftExists:'replace'})==='applied'
    }catch{return false}
  }}
}

export function apply(ctx:Context):void {
  const activeDocks=new Map<string,ActiveDock>()
  const activeListeners=new Set<()=>void>()
  const notifyActive=()=>{for(const fn of activeListeners)fn()}
  const hub:SettingsHub={
    currentDock:()=>{let last:ActiveDock|undefined;for(const item of activeDocks.values())last=item;return last},
    subscribe:listener=>{activeListeners.add(listener);return ()=>{activeListeners.delete(listener)}},
    registerDock:(sessionId,openPanel)=>{
      const entry:ActiveDock={sessionId,open:openPanel}
      activeDocks.delete(sessionId);activeDocks.set(sessionId,entry);notifyActive()
      return ()=>{if(activeDocks.get(sessionId)===entry){activeDocks.delete(sessionId);notifyActive()}}
    },
    call:async(sessionId,command)=>asLiveView(await request(ctx,sessionId,command)),
    gateway:command=>request(ctx,'',command),
  }
  ctx.effect(()=>{
    const sheet=document.createElement('style')
    sheet.setAttribute('data-sfl-styles','')
    sheet.textContent=typeof __SMART_CSS__==='string'?__SMART_CSS__:''
    document.head.appendChild(sheet)
    const disconnect=connectHostUi(ctx,document)
    return ()=>{disconnect();sheet.remove();activeDocks.clear();activeListeners.clear()}
  },'smart-flash-live: styles')
  ctx.slots.inject('conversation.input.right',()=>ctx.slots.register({
    name:'conversation.input.right',id:'sf-live-route',order:95,
    inject:sessionId=>{
      const access=sessionAccess(ctx,sessionId)
      return {...access,directory:directoryOf(ctx,sessionId),
        channel:async(command:LiveCommand)=>asLiveView(await request(ctx,access.id,command)),
        ...access.readOnly||access.sessionOnly?{}:{update:command=>request(ctx,'',command),gateway:hub.gateway,
          registerDock:hub.registerDock,draftHost:createDraftHost(ctx,access.id)},
      } satisfies Seat
    },
  },Dock))
  ctx.slots.inject('conversation.input.model.options',()=>ctx.slots.register({
    name:'conversation.input.model.options',id:'sf-live-menu',
    inject:sessionId=>({...sessionAccess(ctx,sessionId),directory:directoryOf(ctx,sessionId)} satisfies MenuSeat),
  },MenuEntry))
  ctx.slots.inject('conversation.input.dock',()=>ctx.slots.register({
    name:'conversation.input.dock',id:'sf-quota-wait',order:90,
    inject:sessionId=>sessionAccess(ctx,sessionId),
  },QuotaWaitLine))
  ctx.slots.inject('conversation.composer.dock',()=>ctx.slots.register({
    name:'conversation.composer.dock',id:'sf-pending-notice',
    inject:sessionId=>({
      ...sessionAccess(ctx,sessionId),directory:directoryOf(ctx,sessionId),
      resumeQueue:queueResumeAvailable(ctx),
      connection:(ctx.get?.('connection') as ConnectionHandle|undefined)?.state,
    }),
  },PendingDock))
  ctx.plugin({...accountsPlugin,inject:accountInjections(ctx)})
  ctx.slots.inject('settings.section',()=>ctx.slots.register({
    name:'settings.section',id:'smart-flash-live',order:45,label:()=>t('Flash 1214 · 订阅线路','Flash 1214 · Subscription Routes'),inject:()=>({hub}),
  },SettingsInfo))
  connectOff(ctx,simulationPackage,()=>hub.call('',{kind:'read'}))
}
