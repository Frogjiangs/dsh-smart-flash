/** Session state and Host commands. Keep the existing client API through the re-exports below. */
import {useCallback,useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react'
import {isEn,t,useLocale} from './client-i18n.ts'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand,type LiveMeter,type LivePick} from './contracts.ts'
import {isOfficialBalanceRoute} from './channels.ts'
import {statusHealth} from './client-health.ts'
import {peakKeyFor} from './double-hours.ts'
import {watchLocalClock} from './client-clock.ts'
import {
  OtherVersion,errorText,finite,isPaygRoute,isRecord,pickShort,rawErrorText,sameAnswer,showError,type Channel,type LiveViewExt,
} from './client-live-helpers.ts'
import {sessionFacts} from './client-live-sections.tsx'
import type {Failure} from './client-live-issues.ts'

export * from './client-live-helpers.ts'
export * from './client-live-sections.tsx'
export * from './client-live-issues.ts'

// ── Cross-slot signals (same bundle, no DOM events) ──────────────────────────────────────────────

const bus=new EventTarget()
export function requestOpen(sessionId:string):void {bus.dispatchEvent(new CustomEvent<string>('open',{detail:sessionId}))}
export function onRequestOpen(sessionId:string,open:()=>void):()=>void {
  const handler=(event:Event)=>{if((event as CustomEvent<string>).detail===sessionId)open()}
  bus.addEventListener('open',handler)
  return ()=>bus.removeEventListener('open',handler)
}

/** 线路和它显示的名字：自定义订阅的名字只有带着视图才查得到，菜单里没有视图。 */
type PublishedPick={pick:LivePick;label:string}
const picks=new Map<string,PublishedPick>()
const pickListeners=new Set<()=>void>()
export function publishPick(sessionId:string,pick:LivePick|undefined,label=pick&&pickShort(pick)):void {
  const was=picks.get(sessionId)
  if(was?.pick===pick&&was?.label===label)return
  if(pick===undefined||label===undefined)picks.delete(sessionId)
  else picks.set(sessionId,{pick,label})
  for(const listener of pickListeners)listener()
}
const subscribePicks=(listener:()=>void)=>{pickListeners.add(listener);return ()=>{pickListeners.delete(listener)}}
/** The entry reads the wait. The line above the composer is another slot of the same session. */
const quotaWaits=new Map<string,string>()
export function publishQuotaWait(sessionId:string,text:string|undefined):void {
  if(quotaWaits.get(sessionId)===text)return
  if(text===undefined)quotaWaits.delete(sessionId)
  else quotaWaits.set(sessionId,text)
  for(const listener of pickListeners)listener()
}
export function useQuotaWait(sessionId:string):string|undefined {
  const get=useCallback(()=>quotaWaits.get(sessionId),[sessionId])
  return useSyncExternalStore(subscribePicks,get,get)
}
export function usePublishedPick(sessionId:string):PublishedPick|undefined {
  const get=useCallback(()=>picks.get(sessionId),[sessionId])
  useLocale()
  const published=useSyncExternalStore(subscribePicks,get,get)
  if(!published)return published
  const label=published.pick==='auto'||isOfficialBalanceRoute(published.pick)?pickShort(published.pick):published.label
  return label===published.label?published:{...published,label}
}

// ── Native model selection (read only) ───────────────────────────────────────────────────────────

export type ModelInfo={known:boolean;selected:boolean;switching:boolean;other?:string|undefined;label?:string;nameOf?:(provider:string,model:string)=>string|undefined}
type DirectoryState=ReturnType<ModelDirectory['store']['getSnapshot']>
const noop=()=>()=>{}

const modelText=(provider:string,name:string)=>provider!==LIVE_PROVIDER?name
  :isEn()?name.replace(/(^| · )智能订阅$/,'$1Smart Subscription'):name.replace(/(^| · )Smart Subscription$/,'$1智能订阅')

export function useModel(directory:ModelDirectory|undefined,load=true):ModelInfo {
  useLocale()
  const subscribe=useCallback((listener:()=>void)=>directory?directory.store.subscribe(listener):noop(),[directory])
  const get=useCallback(():DirectoryState|undefined=>directory?.store.getSnapshot(),[directory])
  const state=useSyncExternalStore(subscribe,get,get)
  useEffect(()=>{if(directory&&load)void directory.load().catch(()=>undefined)},[directory,load])
  if(!state)return {known:false,selected:false,switching:false}
  const current=state.current,switching=state.pending!==null
  if(!current)return {known:state.status==='ready',selected:false,switching}
  const group=state.groups.find(g=>g.id===current.provider)
  const model=group?.models.find(m=>m.id===current.model)
  const label=modelText(current.provider,group?.name??current.provider)+' · '+modelText(current.provider,model?.name??current.model)
  const nameOf=(provider:string,modelId:string):string|undefined=>{
    const found=state.groups.find(g=>g.id===provider)?.models.find(m=>m.id===modelId)
    const name=typeof found?.name==='string'?found.name.trim():''
    return name?modelText(provider,name):undefined
  }
  const selected=!switching&&current.provider===LIVE_PROVIDER
  return {known:true,switching,label,nameOf,selected,...selected&&current.model!==LIVE_MODEL?{other:(model?.name??current.model).replace(/ · (?:智能订阅|Smart Subscription)$/,'')}:{}}
}

// ── Host reads and commands ──────────────────────────────────────────────────────────────────────

export type Busy='pick'|'refresh'|'save'|null
export const RUN_BUSY='上一项还没完成，请等它结束再试。'
export type RunResult={ok:true;view:LiveViewExt}|{ok:false;error:string}
const SETTING_KINDS=['pick','rebuildEndpoints','setLimitMode','setTotalLimit','setKeepAwake','setKeepWarm','setCompactionPreset','setSharePolicy','setModel'] as const satisfies readonly LiveCommand['kind'][]
export type Mutation={kind:'refresh'}|{kind:'rebuildEndpoints'}|Extract<LiveCommand,{kind:typeof SETTING_KINDS[number]|'changePlan'|'setMonthlyResetDay'|'setOverageConsent'|'setOfficial'|'fillAccount'|'markDifferencesSeen'}>
const isCell=(kind:Mutation['kind']):boolean=>kind==='changePlan'||kind==='setMonthlyResetDay'||kind==='setOverageConsent'
export const AWAKE_FAILED='没能拦住电脑睡眠，请在系统电源设置中调整睡眠时间'
const FAILED:Record<Mutation['kind'],readonly [string,string]>={
  pick:['线路没换成，请稍后再试。','Could not switch routes. Try again later.'],
  refresh:['请稍后重试。','Try again later.'],changePlan:['请稍后再试。','Try again later.'],setMonthlyResetDay:['请稍后再试。','Try again later.'],
  setOverageConsent:['确认状态没有保存，请重试。','Could not update confirmation. Try again.'],
  setOfficial:['官方余额开关没有改动，请再点一次。','The official balance setting didn’t change. Click again.'],
  rebuildEndpoints:['没能恢复默认线路，原来的设置没变，请稍后再试。','Could not restore default routes. Your settings are unchanged. Try again later.'],
  setLimitMode:['上限没改成，请稍后再试。','Could not update the limit. Try again later.'],
  setTotalLimit:['合计上限没改成，请稍后再试。','Could not update the total limit. Try again later.'],
  setKeepAwake:['防睡眠没改成，请稍后再试。','Could not update Keep awake. Try again later.'],
  fillAccount:['没能补齐，账号没变，请稍后再试。','Could not fill in missing details. Your account is unchanged. Try again later.'],
  setKeepWarm:['没改成，开关保持原样，请稍后再试。','The switch setting didn’t change. Try again later.'],
  setCompactionPreset:['压缩档位没改成，保持原样，请稍后再试。','The compaction preset didn’t change. Try again later.'],
  setSharePolicy:['分配方式没改成，保持原样，请稍后再试。','The allocation method didn’t change. Try again later.'],
  setModel:['模型菜单没改成，保持原样，请稍后再试。','The model menu didn’t change. Try again later.'],
  markDifferencesSeen:['没标成看过，请稍后再试。','Could not mark as seen. Try again later.'],
}
/** RunResult.error stays in its canonical form so cell saves survive a locale switch. */
export function mutationError(kind:Mutation['kind'],raw:string):string {
  const fallback=FAILED[kind]
  return raw===fallback[0]?t(...fallback):showError(raw)
}
const OPEN_EVERY=5000,SELECTED_EVERY=15000,WAIT_EVERY=2000,READING_EVERY=1000,READ_STALE_MS=15000,DEFAULT_SAVED_MS=3500

const HOUR=3_600_000,PREVIEW_STALE_MS=2*60_000

function peakStatusChanged(view:LiveViewExt|undefined,from:number,to:number):boolean {
  if(!view||view.pick!=='auto'||Math.floor(from/HOUR)===Math.floor(to/HOUR))return false
  const model=view.model?.id
  return view.channels.some(({id,quota,enabled,billing})=>{
    if(!enabled||billing!=='subscription')return false
    const peak=(at:number)=>peakKeyFor(id,quota,at,model)!==undefined
    return peak(from)!==peak(to)
  })
}

function meterExpiredAt(meter:LiveMeter|undefined,now:number):boolean {
  if(!meter||meter.quotaUnknown===true||meter.stale===true||meter.readFailed===true||!finite(meter.checkedAt))return false
  if(Math.abs(now-meter.checkedAt)>PREVIEW_STALE_MS)return true
  if(meter.windows?.some(w=>{const at=Date.parse(w.resetsAt??'');return Number.isFinite(at)&&at<=now}))return true
  if(!meter.windows?.length&&meter.resetsAt){
    const at=Date.parse(meter.resetsAt)
    if(Number.isFinite(at)&&at>meter.checkedAt&&at<=now)return true
  }
  return false
}

function hasPinnedAccount(view:LiveViewExt):boolean {
  if(!view.preferredEndpoint)return false
  return view.endpoints.some(e=>e.id===view.preferredEndpoint&&!isPaygRoute(view,e.route)
    &&['ready','expired','unknown'].includes(statusHealth(e.status).state))
}

function nextPreviewExpired(view:LiveViewExt|undefined,from:number,now:number):boolean {
  if(!view||view.pick!=='auto'||!view.nextAuto||view.projection?.waiting!==undefined||hasPinnedAccount(view))return false
  const expired=(m:LiveMeter|undefined)=>meterExpiredAt(m,now)&&!meterExpiredAt(m,from)
  const listedRoutes=new Set<string>()
  for(const account of view.accounts??[]){
    if(isPaygRoute(view,account.route))continue
    if(account.meter)listedRoutes.add(account.route)
    const kind=account.status?.kind
    if(kind==='off'||kind==='unset'||kind==='login'||kind==='gone'||kind==='absent')continue
    if(expired(account.meter))return true
  }
  for(const [route,meter] of Object.entries(view.meters??{})){
    if(listedRoutes.has(route)||isPaygRoute(view,route))continue
    if(!view.endpoints.some(e=>e.route===route&&e.enabled&&e.state!=='disabled'))continue
    if(expired(meter))return true
  }
  return false
}

function hidePeakPreview(view:LiveViewExt):LiveViewExt {
  const {preferredEndpoint,nextAuto,accounts,...facts}=view
  return {...facts,accounts:accounts.map(account=>{
    const {autoNext,idleReason,...rest}=account
    const oldReason=idleReason==='peak-2x'||idleReason==='sticky'
    if(!autoNext&&!oldReason)return account
    return {...rest,...idleReason&&!oldReason?{idleReason}:{}}
  })}
}

function hideNextPreview(view:LiveViewExt):LiveViewExt {
  const {nextAuto,accounts,...facts}=view
  return {...facts,accounts:accounts.map(account=>{
    if(!account.autoNext)return account
    const {autoNext,...rest}=account
    return rest
  })}
}

export interface LiveState {
  view:LiveViewExt|undefined;viewAt:number;error:string;busy:Busy;refreshing:boolean
  pendingPick:LivePick|undefined;failure:Failure;settling:boolean;peakPreviewStale:boolean;nextPreviewStale:boolean
  read:()=>Promise<void>;reread:()=>void;run:(command:Mutation)=>Promise<RunResult>
}

export function useLive(channel:Channel,{open,selected,chosen,running:turnRunning=false,submitting:turnSubmitting=false,attempted:turnAttempted=false}:{
  open:boolean;selected:boolean;running?:boolean;submitting?:boolean;attempted?:boolean;chosen?:boolean|undefined
}):LiveState {
  useLocale()
  const [shown,setShown]=useState<{view?:LiveViewExt;at:number}>({at:0})
  // What is on screen and when the Host last said it: `at` moves on with every equal answer, without drawing again.
  const latest=useRef(shown)
  const was=useRef(chosen),choice=useRef<{at:number;confirming:boolean}|null>(null)
  const [settling,setSettling]=useState(false)
  const [peakReadAfter,setPeakReadAfter]=useState<number>()
  const [nextReadAfter,setNextReadAfter]=useState<number>()
  const [readError,setReadError]=useState<{cause:unknown}>()
  const error=readError?errorText(readError.cause,t('暂时查不到线路状态','Route status is temporarily unavailable')):''
  const [pending,setPending]=useState<{kind:'save'}|Extract<Mutation,{kind:'pick'}>>()
  const [refreshing,setRefreshing]=useState(false)
  const [lastFailure,setFailure]=useState<{kind:'pick'|'refresh';cause:unknown}|null>(null),refreshFailedAt=useRef(Infinity)
  const failure=lastFailure&&{kind:lastFailure.kind,text:errorText(lastFailure.cause,t(...FAILED[lastFailure.kind]))}
  const channelRef=useRef(channel)
  const issued=useRef(0),applied=useRef(0),inFlightRead=useRef<{ticket:number;at:number}|null>(null),alive=useRef(true),lastRead=useRef(0)
  const running=useRef(new Set<Mutation['kind']>())
  const endReadPending=useRef(false),watching=useRef(false)
  useEffect(()=>{channelRef.current=channel},[channel])
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[])

  // Hide the previous default before paint. Each selection owns its own reads, even on a quick reselect.
  useLayoutEffect(()=>{
    if(chosen&&was.current===false){
      choice.current={at:Date.now(),confirming:false}
      setSettling(true)
    }else if(!chosen){
      choice.current=null
      setSettling(false)
    }
    was.current=chosen
  },[chosen])

  /** Reads, refreshes and settings all end here. A failed one never does: the last good view stays on screen. */
  const accept=useCallback((ticket:number,next:LiveViewExt):boolean=>{
    if(!alive.current||ticket<=applied.current)return false
    applied.current=ticket
    // 刷新没成以后又读到了用量，那句话就过时了。没读成的那次也带着时刻，不算。
    if([...Object.values(next.meters),...(next.accounts??[]).map(a=>a.meter)].some(m=>m&&!m.readFailed&&m.checkedAt>refreshFailedAt.current)){
      refreshFailedAt.current=Infinity
      setFailure(f=>f?.kind==='refresh'?null:f)
    }
    const now=Date.now(),{view,at}=latest.current
    if(view&&sameAnswer(view,next,at,now))latest.current={view,at:now}
    else setShown(latest.current={view:next,at:now})
    setPeakReadAfter(stale=>stale!==undefined&&ticket>stale?undefined:stale)
    setNextReadAfter(stale=>stale!==undefined&&ticket>stale?undefined:stale)
    setReadError(undefined)
    return true
  },[])

  const expirePeakPreview=useCallback((now:number):boolean=>{
    if(!peakStatusChanged(latest.current.view,lastRead.current,now))return false
    // A reply requested before this change can still carry the old route.
    setPeakReadAfter(issued.current)
    return true
  },[])

  const expireNextPreview=useCallback((now:number):boolean=>{
    if(!nextPreviewExpired(latest.current.view,latest.current.at,now))return false
    // Display-only guard: capture ticket eagerly before an upcoming read increments issued.
    const mark=issued.current
    setNextReadAfter(stale=>stale??mark)
    return true
  },[])

  const read=useCallback(async function read():Promise<void>{
    if(!alive.current||(endReadPending.current&&(!watching.current||document.hidden)))return
    const now=running.current,ts=Date.now(),cur=inFlightRead.current
    expirePeakPreview(ts)
    expireNextPreview(ts)
    const readBusy=cur!==null&&ts-cur.at>=0&&ts-cur.at<READ_STALE_MS
    if(readBusy||now.has('setOfficial')||SETTING_KINDS.some(k=>now.has(k)))return
    const mine=++issued.current,pending=choice.current
    inFlightRead.current={ticket:mine,at:ts}
    lastRead.current=ts
    try{
      const snapshot=async()=>{endReadPending.current=false;return channelRef.current({kind:'read'})}
      const view=await snapshot().catch(async(e:unknown)=>{
        if(mine!==1||!isRecord(e)||e.code!=='smart-flash/session-unavailable')throw e
        await new Promise(resolve=>setTimeout(resolve,450))
        if(!alive.current||issued.current!==mine||document.hidden||(endReadPending.current&&!watching.current))return
        return snapshot()
      })
      if(!view||endReadPending.current||inFlightRead.current?.ticket!==mine)return
      if(!accept(mine,view)){
        if(pending&&pending===choice.current)endReadPending.current=true
        return
      }
      if(!pending||pending!==choice.current)return
      const model=view.defaultModel
      const isDefault=model?.provider===LIVE_PROVIDER&&(model.model===LIVE_MODEL||view.models?.some(m=>m.on&&m.id===model.model))
      if(isDefault||pending.confirming){
        choice.current=null
        setSettling(false)
      }else if(Date.now()-pending.at>=DEFAULT_SAVED_MS){
        // A slow first read can predate DSH's save. Only the next read can confirm a mismatch.
        pending.confirming=true
        endReadPending.current=true
      }
    }catch(e){
      if(!endReadPending.current&&alive.current&&mine>applied.current&&mine===issued.current){
        if(e instanceof OtherVersion)latest.current={at:0}
        setShown(latest.current)
        setReadError({cause:e})
      }
    }finally{
      if(inFlightRead.current?.ticket===mine){inFlightRead.current=null;if(endReadPending.current)void read()}
    }
  },[accept,expireNextPreview,expirePeakPreview])

  const reread=useCallback(()=>{endReadPending.current=true;void read()},[read])
  const waitingNow=shown.view?.projection.waiting!==undefined
  const inFlightNow=shown.view?sessionFacts(shown.view).inFlight!==undefined:false
  const turnLive=turnRunning||turnSubmitting
  const readingNow=shown.view?.endpoints.some(e=>e.status?.reading||e.status?.rereading)===true
  const every=!(open||selected)?0:readingNow||(settling&&!error)?READING_EVERY:waitingNow||turnLive?WAIT_EVERY:open?OPEN_EVERY:SELECTED_EVERY

  const prevRunning=useRef(false),prevSubmitting=useRef(false),prevAttempted=useRef(false)
  const wakeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  useEffect(()=>{
    watching.current=open||selected
    const started=(turnRunning&&!prevRunning.current)||(turnSubmitting&&!prevSubmitting.current)||(turnAttempted&&!prevAttempted.current)
    const stopped=!turnRunning&&(prevRunning.current||(!turnSubmitting&&prevSubmitting.current))
    prevRunning.current=turnRunning;prevSubmitting.current=turnSubmitting;prevAttempted.current=turnAttempted
    if(!(started||stopped))return
    if(wakeTimer.current!==undefined)clearTimeout(wakeTimer.current)
    if(stopped)endReadPending.current=true
    if(!watching.current)return
    if(!document.hidden)void read()
    if(stopped&&!waitingNow&&!inFlightNow&&!started)return
    wakeTimer.current=setTimeout(()=>{wakeTimer.current=undefined;if(alive.current&&watching.current&&!document.hidden)void read()},stopped?400:1000)
  },[turnRunning,turnSubmitting,turnAttempted,waitingNow,inFlightNow,open,selected,read])
  useEffect(()=>()=>{if(wakeTimer.current!==undefined)clearTimeout(wakeTimer.current)},[])

  useEffect(()=>{
    if(!every)return
    const since=Date.now()-lastRead.current
    if(endReadPending.current||since<0||since>1500)void read()
    let timer=setInterval(poll,every)

    function poll(){
      if(!refreshAtBoundary()&&!document.hidden)void read()
    }
    function refreshAtBoundary():boolean{
      const now=Date.now()
      if(!open||document.hidden||!expirePeakPreview(now))return false
      // Replace the upcoming poll. If an older read is in flight, request one fresh snapshot afterward.
      reread()
      clearInterval(timer)
      timer=setInterval(poll,every)
      return true
    }

    function onClock():void{
      if(!refreshAtBoundary()&&open&&!document.hidden)expireNextPreview(Date.now())
    }

    const stopClock=open?watchLocalClock(onClock):undefined
    const wake=()=>{if(document.hidden||refreshAtBoundary())return;const elapsed=Date.now()-lastRead.current;if(endReadPending.current||elapsed<0||elapsed>every/2)void read()}
    const onOnline=()=>{if(!document.hidden)void read()}
    document.addEventListener('visibilitychange',wake);window.addEventListener('focus',wake);window.addEventListener('online',onOnline)
    return ()=>{
      stopClock?.()
      clearInterval(timer)
      document.removeEventListener('visibilitychange',wake);window.removeEventListener('focus',wake);window.removeEventListener('online',onOnline)
    }
  },[every,expireNextPreview,expirePeakPreview,open,read,reread])

  const dispatch=useCallback(async(command:Mutation):Promise<RunResult>=>{
    const kind=command.kind,cell=isCell(kind),now=running.current
    if(!cell&&(now.has(kind)||(kind!=='refresh'&&kind!=='setOfficial'&&SETTING_KINDS.some(k=>now.has(k)))))return {ok:false,error:RUN_BUSY}
    if(!cell)now.add(kind)
    if(kind==='refresh')setRefreshing(true)
    else if(!cell&&kind!=='setOfficial')setPending(command.kind==='pick'?command:{kind:'save'})
    if(kind==='pick'||kind==='refresh')setFailure(f=>f?.kind===kind?null:f)
    const mine=++issued.current
    let again=false
    try{
      const next=await channelRef.current(command)
      if(!accept(mine,next))again=true
      return {ok:true,view:next}
    }catch(e){
      const text=rawErrorText(e,FAILED[kind][0])
      if(kind==='refresh')refreshFailedAt.current=Date.now()
      if(alive.current&&(kind==='pick'||kind==='refresh'))setFailure({kind,cause:e})
      again=true
      return {ok:false,error:text}
    }finally{
      now.delete(kind)
      if(alive.current){
        if(kind==='refresh')setRefreshing(false)
        else if(!cell&&kind!=='setOfficial')setPending(undefined)
        if(again||endReadPending.current)void read()
      }
    }
  },[accept,read])

  // A slider can be released by unmounting the editor. Wait for the actual save, even after unmount.
  const saving=useRef<Promise<RunResult>|null>(null)
  const run=useCallback(async(command:Mutation):Promise<RunResult>=>{
    if(command.kind==='setSharePolicy'||command.kind==='markDifferencesSeen'){
      while(saving.current)await saving.current
    }
    if(isCell(command.kind)||command.kind==='refresh'||command.kind==='setOfficial'||saving.current)return dispatch(command)
    const job=saving.current=dispatch(command)
    try{return await job}finally{saving.current=null}
  },[dispatch])

  const peakPreviewStale=peakReadAfter!==undefined&&shown.view?.pick==='auto'
  const nextPreviewStale=!peakPreviewStale&&nextReadAfter!==undefined&&shown.view?.pick==='auto'
    &&shown.view.projection?.waiting===undefined&&!hasPinnedAccount(shown.view)
  let view=shown.view
  if(view&&peakPreviewStale)view=hidePeakPreview(view)
  else if(view&&nextPreviewStale)view=hideNextPreview(view)
  if(settling&&view?.defaultModel)view={...view,defaultModel:undefined}
  return {view,viewAt:shown.at,error,busy:pending?.kind??null,refreshing,pendingPick:pending?.kind==='pick'?pending.value:undefined,failure,settling,peakPreviewStale,nextPreviewStale,read,reread,run}
}
