/** Popover size, place, focus and keys (for client.tsx) + DSH Settings section (`SettingsInfo`).
 * Supports zero-session cold start (INV-10.3a): when `hub.currentDock() === undefined`, loads the
 * global Host view via `hub.call('', { kind: 'read' })` and exposes live global management controls. */
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type JSX,type KeyboardEvent as ReactKey,type MutableRefObject} from 'react'
import type {LiveCommand} from './contracts.ts'
import {
  LIVE_MODEL_NAME,UPDATED,accountsOf,accountsStatus,autoSpeedInfo,capacityOf,diagnoseRouteMeter,errorText,
  isPaygRoute,noneAdded,notSetUp,pickName,pickStatus,picksOf,remainSummary,remainText,routeAccountsStatus,routeName,routesOf,
  type AccountRemain,type LiveViewExt,
} from './client-live.tsx'
import {AccountDialogHost,openAddAccount} from './client-accounts.tsx'
import {ConcurrencyControl} from './client-channels.tsx'
import {PICK_REACH,PickScope} from './client-home.tsx'
import {isEn,setLocale,t,tr,trOpt,useLocale} from './client-i18n.ts'
import {accountRemain} from './client-manage.tsx'
import {openDshModelSettings} from './client-open-settings.ts'
import type {Note,Page} from './client-panel-types.ts'
import {SharePolicySection} from './client-share.tsx'
import {Tag,type Tone} from './client-ui.tsx'

export type ActiveDock={sessionId:string;open:(page?:Page)=>void}
export interface SettingsHub {
  currentDock:()=>ActiveDock|undefined
  subscribe:(listener:()=>void)=>()=>void
  registerDock:(sessionId:string,open:(page?:Page)=>void)=>()=>void
  call:(sessionId:string,command:LiveCommand)=>Promise<LiveViewExt>
}

// ── Popover size, place, focus & keyboard (for client.tsx LiveDock) ─────────────────────────────

const PANEL_WIDTH=468,EDITOR_WIDTH=596,HEAD=64
const NARROW=560,GUTTER=12,NARROW_GUTTER=8,GAP=8,ROOM=240,MIN_ROOM=160,SHORT=380
const FOCUSABLE='button,input,select,textarea,summary,[tabindex]'

function visibleFocusables(root:HTMLElement):HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el=>{
    if(el.matches(':disabled,[tabindex="-1"]')||el.closest('[hidden]'))return false
    const det=el.closest('details:not([open])')
    if(det&&el.tagName!=='SUMMARY'&&!el.closest('summary'))return false
    return true
  })
}

function inBodyView(el:HTMLElement):boolean {
  const body=el.closest<HTMLElement>('.sfl-body')
  if(!body)return true
  const b=body.getBoundingClientRect(),r=el.getBoundingClientRect()
  if(b.height===0||r.height===0)return true
  return r.top>=b.top-0.5&&r.bottom<=b.bottom+0.5
}

/** The composer row the trigger sits in: its nearest inline-size container. */
export function composerRow(trigger:HTMLElement,win:Window):HTMLElement|null {
  let row=trigger.parentElement
  while(row&&!/inline-size/.test(win.getComputedStyle(row).containerType??''))row=row.parentElement
  return row
}

/** The shortest useful height of this page: the fixed head, the fixed foot when the page has one, the body's padding, and the
 * blocks marked `data-sfl-base` with the gaps between them; undefined while the page marks none. Added up from the blocks
 * alone, never read from the panel, the stretched body or `scrollHeight`, so nothing opened, warned about or once shown can
 * hold room open. */
function baseHeight(panel:HTMLElement,win:Window):number|undefined {
  const body=panel.querySelector<HTMLElement>('.sfl-body')
  if(!body)return undefined
  const px=(el:HTMLElement,...names:string[])=>{
    const style=win.getComputedStyle(el)
    return names.reduce((sum,name)=>sum+(Number.parseFloat(style.getPropertyValue(name))||0),0)
  }
  const tall=(name:string)=>panel.querySelector(`[data-sfl="${name}"]`)?.getBoundingClientRect().height??0
  const flow=body.querySelector<HTMLElement>('.sfl-flow')??body
  let sum=0,last:HTMLElement|undefined
  for(const el of body.querySelectorAll<HTMLElement>('[data-sfl-base]')){
    const {height}=el.getBoundingClientRect()
    if(height===0||el.parentElement?.closest('[data-sfl-base]'))continue
    if(last)sum+=px(el.parentElement===last.parentElement?el.parentElement!:flow,'row-gap')
    sum+=height+px(el,'margin-top','margin-bottom')
    last=el
  }
  return last&&Math.ceil((tall('header')||HEAD)+tall('panel-foot')
    +px(panel,'border-top-width','border-bottom-width')+px(body,'padding-top','padding-bottom')+sum)
}

/** Popover placement and size, focus restoration, IME/Esc/Tab and outside click.
 *
 * The size follows the window, the composer row and `structure` (which lines and accounts the page lists) and nothing
 * else: readings, notices, folds and saves scroll inside it. It is the page's own height or the room there is, whichever is
 * less; no other cap, or a tall window would leave accounts hidden above empty screen. Every pass writes fresh values, so it
 * can shrink as well as grow. Without a `structure` (first read, nothing set up, an error, another version) the page keeps
 * its own height.
 *
 * Returns the key handler for the panel element. It has to be a React one: a native listener on the panel runs before
 * every React handler inside it, so Esc in a field would leave the page before the field could take its edit back. */
export function usePopoverBehavior({open,trigger,panel,page,structure,composing,setPage,close}:{
  open:boolean;trigger:HTMLButtonElement|null;panel:HTMLDivElement|null;page:Page;structure:string|undefined
  composing:MutableRefObject<boolean>;setPage:(p:Page)=>void;close:(restoreFocus:boolean)=>void
}):(e:ReactKey<HTMLDivElement>)=>void {
  /** How far left of its row's right edge the trigger ended when the popover opened. */
  const inset=useRef<number|undefined>(undefined)
  useLayoutEffect(()=>{
    if(!open||!trigger||!panel){inset.current=undefined;return}
    const doc=trigger.ownerDocument,win=doc.defaultView
    if(!win)return
    const editing=page==='endpoints',row=composerRow(trigger,win),style=panel.style
    const put=(name:string,value:string)=>{if(style.getPropertyValue(name)!==value)style.setProperty(name,value)}
    const mark=(name:string,on:boolean)=>{if(panel.dataset[name]!==String(on))panel.dataset[name]=String(on)}
    let measuredFor='',base:number|undefined
    const place=()=>{
      const layoutW=doc.documentElement.clientWidth||win.innerWidth,layoutH=doc.documentElement.clientHeight||win.innerHeight
      const vv=win.visualViewport,vx=vv?.offsetLeft??0,vy=vv?.offsetTop??0,vw=vv?.width??layoutW,vh=vv?.height??layoutH
      const chip=trigger.getBoundingClientRect(),dock=trigger.parentElement?.getBoundingClientRect()
      const anchorTop=dock&&dock.height>0&&dock.height<80?Math.min(chip.top,dock.top):chip.top
      // The chip's words change with every read, and its width with them. Only a moving row moves the popover.
      const rowRight=row?.getBoundingClientRect().right||layoutW
      const anchorRight=rowRight-(inset.current??=rowRight-chip.right)
      const narrow=vw<NARROW,gutter=narrow?NARROW_GUTTER:GUTTER
      const width=Math.min(Math.max(0,vw-2*gutter),narrow?Infinity:editing?EDITOR_WIDTH:PANEL_WIDTH)
      const left=Math.max(vx+gutter,Math.min(anchorRight-width,vx+vw-gutter-width))
      const topSafe=vy+(doc.location.protocol==='dsh-app:'?52:GUTTER),bottomSafe=vy+vh-gutter
      const aboveEdge=Math.min(anchorTop-GAP,bottomSafe),belowEdge=Math.max(chip.bottom+GAP,topSafe)
      const up=aboveEdge-topSafe,down=bottomSafe-belowEdge
      const above=up>=ROOM||(up>=MIN_ROOM&&up>=down),below=!above&&down>=MIN_ROOM
      const room=Math.max(0,Math.floor(above?up:below?down:bottomSafe-topSafe)),short=room<SHORT
      put('left',left+'px');put('width',width+'px')
      put('top',above?'auto':(below?belowEdge:topSafe)+'px');put('bottom',above?(layoutH-aboveEdge)+'px':'auto')
      put('--room',room+'px');put('max-height',room+'px')
      mark('sflNarrow',narrow);mark('sflShort',short);mark('sflCompact',width<EDITOR_WIDTH)
      const key=[width,narrow,short].join()
      if(key!==measuredFor){measuredFor=key;base=structure===undefined?undefined:baseHeight(panel,win)}
      if(base===undefined)style.removeProperty('--canvas')
      else put('--canvas',Math.min(room,base)+'px')
    }
    let frame:number|undefined
    const schedule=()=>{frame??=win.requestAnimationFrame(()=>{frame=undefined;place()})}
    const remeasure=()=>{measuredFor='';schedule()}
    const onScroll=(e:Event)=>{if(!e.composedPath().includes(panel))schedule()}
    // Rows the user filtered away take no room; clearing the filter gives it back.
    const onFilter=(e:Event)=>{if((e.target as Element).matches('[data-sfl="account-filter"]'))remeasure()}
    place()
    win.addEventListener('resize',schedule)
    win.addEventListener('scroll',onScroll,{capture:true,passive:true})
    win.visualViewport?.addEventListener('resize',schedule);win.visualViewport?.addEventListener('scroll',schedule)
    doc.fonts?.addEventListener?.('loadingdone',remeasure)
    panel.addEventListener('input',onFilter,true);panel.addEventListener('keydown',onFilter,true)
    // Never the panel itself: its height is what `place` writes.
    const observer=win.ResizeObserver?new win.ResizeObserver(schedule):undefined
    observer?.observe(trigger);if(row)observer?.observe(row)
    return ()=>{
      if(frame!==undefined)win.cancelAnimationFrame(frame)
      win.removeEventListener('resize',schedule);win.removeEventListener('scroll',onScroll,true)
      win.visualViewport?.removeEventListener('resize',schedule);win.visualViewport?.removeEventListener('scroll',schedule)
      doc.fonts?.removeEventListener?.('loadingdone',remeasure)
      panel.removeEventListener('input',onFilter,true);panel.removeEventListener('keydown',onFilter,true)
      observer?.disconnect()
    }
  },[open,trigger,panel,page,structure])

  const focused=useRef<string>(''),editorFromHome=useRef(false)
  useLayoutEffect(()=>{
    const key=open&&panel?page:''
    if(key&&focused.current!==key&&panel){
      const back=focused.current==='endpoints'
      let target:HTMLElement|null=null
      if(page==='endpoints'){editorFromHome.current=focused.current==='main';target=panel.querySelector<HTMLElement>('button[data-sfl="back"]')}
      else if(back&&editorFromHome.current){target=panel.querySelector<HTMLElement>('button[data-sfl="endpoints"]')}
      else{
        target=panel.querySelector<HTMLElement>('button[data-sfl-route][aria-pressed="true"]')??panel.querySelector<HTMLElement>('button[data-sfl-route]')
        if(back&&target&&!inBodyView(target))target=panel.querySelector<HTMLElement>('[data-sfl="header"] button:not([aria-disabled="true"])')
      }
      ;(target??panel).focus({preventScroll:true})
    }
    focused.current=key
  },[open,panel,page])

  useEffect(()=>{
    if(!open||!panel)return
    const onCompStart=()=>{composing.current=true},onCompEnd=()=>{composing.current=false}
    panel.addEventListener('compositionstart',onCompStart,true);panel.addEventListener('compositionend',onCompEnd,true)
    return ()=>{
      composing.current=false
      panel.removeEventListener('compositionstart',onCompStart,true);panel.removeEventListener('compositionend',onCompEnd,true)
    }
  },[open,panel,composing])

  const onKeyDown=(e:ReactKey<HTMLDivElement>)=>{
    // The account form is drawn in <body> but reaches here through React's tree; its keys are its own.
    if(!panel?.contains(e.target as Node))return
    const esc=e.key==='Escape'
    // Taken by a field or a question first, or by the input method: nothing left to do, and DSH must not hear the Esc.
    if(e.defaultPrevented||composing.current||e.nativeEvent.isComposing||e.keyCode===229){if(esc)e.stopPropagation();return}
    const active=panel.ownerDocument.activeElement
    if(esc){
      e.preventDefault();e.stopPropagation()
      const openDetails=active&&panel.contains(active)?active.closest('details[open]'):null
      if(openDetails&&panel.contains(openDetails)){openDetails.removeAttribute('open');openDetails.querySelector<HTMLElement>('summary')?.focus({preventScroll:true})}
      else if(page==='endpoints')setPage('main')
      else close(true)
    }else if(e.key==='Enter'&&e.target instanceof HTMLInputElement)e.preventDefault()
    else if(e.key==='Tab'){
      const items=visibleFocusables(panel)
      if(items.length===0)return
      const idx=active instanceof HTMLElement?items.indexOf(active):-1
      if(e.shiftKey){if(idx<=0){e.preventDefault();items[items.length-1]?.focus()}}
      else if(idx===items.length-1){e.preventDefault();items[0]?.focus()}
    }
  }

  useEffect(()=>{
    if(!open||!panel)return
    const doc=panel.ownerDocument
    const lost=()=>{const a=doc.activeElement;return a===null||a===doc.body||a===doc.documentElement}
    const onFocusOut=(e:FocusEvent)=>{if(e.relatedTarget===null)queueMicrotask(()=>{if(panel.isConnected&&lost())panel.focus({preventScroll:true})})}
    const onDocKey=(e:KeyboardEvent)=>{
      if(e.key!=='Escape'||!lost()||composing.current||e.isComposing||e.keyCode===229)return
      e.preventDefault();e.stopPropagation()
      if(page==='endpoints'){setPage('main');panel.focus({preventScroll:true});return}
      close(true)
    }
    panel.addEventListener('focusout',onFocusOut);doc.addEventListener('keydown',onDocKey,true)
    return ()=>{panel.removeEventListener('focusout',onFocusOut);doc.removeEventListener('keydown',onDocKey,true)}
  },[open,panel,page,close,setPage,composing])

  useEffect(()=>{
    if(!open||!trigger||!panel)return
    const doc=trigger.ownerDocument
    const onDown=(e:Event)=>{
      const path=typeof e.composedPath==='function'?e.composedPath():[],target=e.target
      const insidePanel=path.includes(panel)||(target instanceof Node&&panel.contains(target))
      const insideTrigger=path.includes(trigger)||(target instanceof Node&&trigger.contains(target))
      const insideForm=target instanceof Element&&target.closest('.sfl-acc-scrim')!==null
      if(!insidePanel&&!insideTrigger&&!insideForm)close(false)
    }
    doc.addEventListener('pointerdown',onDown,true)
    return ()=>doc.removeEventListener('pointerdown',onDown,true)
  },[open,trigger,panel,close])

  return onKeyDown
}

// ── DSH Settings section (`SettingsInfo`) ───────────────────────────────────────────────────────

function showSubscriptionReading(d:AccountRemain['diag']):boolean {
  return !d.expired&&d.tone!=='bad'&&(d.state==='ready'||d.state==='exhausted')
}

function accountFact({diag:d,low}:AccountRemain):{text:string;tone:Tone} {
  const tag=tr(d.tag),status={text:tag,tone:d.tone}
  if(!low||!showSubscriptionReading(d))return status
  const included=isEn()?`Plan ${tr(low.value.replace(/^剩余\s*/,'left '))}`:low.name+low.value
  const left=low.left!==undefined?accountRemain(low,false).text:low.key==='included'?included:undefined
  if(!left)return status
  return d.status?.kind==='ok'?{text:left,tone:low.tone}:{text:tag+' · '+left,tone:d.tone}
}

const ROUTE_NEXT:Partial<Record<string,readonly [string,string]>>={
  key:['到「设置 → 模型」核对密钥，改好自动恢复','Check the API key in Settings → Models; recovers automatically once fixed'],
  model:['到「设置 → 模型」核对模型名','Check the model name in Settings → Models'],
  balance:['到服务商确认订阅或余额','Check your subscription or balance with the provider'],
  permission:['到服务商确认订阅权限','Verify subscription access with the provider'],
  signin:['到 DSH 左下角重新登录','Sign in again from the bottom-left corner of DSH'],
  gone:['点「管理线路和账号」换一个提供商，或删掉这个账号','Open Manage routes & accounts to switch providers or remove this account'],
  unread:['点「刷新用量」更新，或稍后自动查','Click Refresh usage or wait for the next automatic check'],
}
const routeNext=(code:string):string|undefined=>{const p=ROUTE_NEXT[code];return p?t(p[0],p[1]):undefined}
const routeLabel=(r:string,v?:LiveViewExt)=>r==='deepseek-api'?t(routeName(r,v),'DeepSeek Official Balance'):tr(routeName(r,v))
const pickLabel=(p:LiveViewExt['pick'],v?:LiveViewExt)=>p==='auto'?t(pickName(p,v),'Auto'):routeLabel(p,v)
const acctLabel=(s:string)=>isEn()&&s==='默认账号'?'Default account':tr(s)
const enSum=(s:string|undefined):string|undefined=>!s||!isEn()?s:tr(s)
  .replace(/5 小时/g,'5h').replace(/会话/g,'Session').replace(/本周/g,'Week').replace(/本月/g,'Month')
  .replace(/套餐/g,'Plan').replace(/剩余/g,'left').replace(/余额/g,'Balance').replace(/不查额度/g,'Quota not queried')

function SettingsGuide({keepWarm}:{keepWarm:boolean}):JSX.Element {
  return <div className="sfl-guide" data-sfl="settings-guide">
    <ul className="sfl-guide-key">
      <li data-sfl="guide-model"><b>{t('模型','Model')}</b><span>{isEn()
        ?<>Select “{t(LIVE_MODEL_NAME,'Flash 1214 · Smart Flash')}” in the composer model menu to make it the default for new sessions. Add accounts in Settings → Models; DSH stores your keys.</>
        :<>在输入栏的模型菜单选「{LIVE_MODEL_NAME}」，以后的新会话也会默认用它。在「设置 → 模型」加账号，密钥由 DSH 保存。</>}</span></li>
      <li data-sfl="guide-route"><b>{t('线路','Routing')}</b><span>{t('点闪电按钮，选「自动 / Go / Ollama」，本会话和它派出的任务从后续请求起一起换。发送后到「本会话」核对实际线路。','Click the lightning button and pick Auto / Go / Ollama—future requests in this session and its spawned tasks switch together. Check “This session” after sending to verify the actual route.')}</span></li>
      <li data-sfl="guide-cost" data-tone="warn"><b>{t('费用','Cost')}</b><span>{isEn()
        ?<>DeepSeek Official Balance is off by default; enabling it may incur charges when subscriptions cannot cover a request.{keepWarm&&' Cache keep-warm also uses subscription quota when enabled.'}</>
        :<>DeepSeek 官方余额默认关闭，开启后订阅不够用时可能走官方并扣费。{keepWarm&&'缓存保温开着时，也会用订阅额度。'}</>}</span></li>
      <li data-sfl="guide-exit"><b>{t('退出','Uninstall')}</b><span>{t('先新开一个会话选回原模型（新会话的默认也随之改回），再逐个换回用过它的会话，最后到「插件」页停用或卸载。DSH 不会自动换回旧会话的模型，漏掉的旧会话发消息会报错。','Open a new session and switch back to your original model first (this resets the default for new sessions), switch back any older sessions that used it, then disable or uninstall under Plugins. DSH does not auto-revert old sessions, so missed ones will fail on send.')}</span></li>
    </ul>
  </div>
}

/** 宿主先回话、后台再查用量：还在查，就过这么久静静再读一次。 */
const READING_AGAIN_MS=1500

export function SettingsInfo({hub,close}:{hub?:SettingsHub;close?:()=>void}={}):JSX.Element {
  const locale=useLocale()
  const [dock,setDock]=useState<ActiveDock|undefined>(()=>hub?.currentDock())
  const [view,setView]=useState<LiveViewExt|null>(null)
  const [loading,setLoading]=useState<'read'|'refresh'|null>(null)
  const [saving,setSaving]=useState(false)
  const [coldManage,setColdManage]=useState<boolean|null>(null)
  const [shareError,setShareError]=useState<string|undefined>(undefined)
  const [limitNote,setLimitNote]=useState<{tone:'ok'|'error';zh:string;en:string}|null>(null)
  const [hostError,setHostError]=useState<{raw:string;en?:string}|null>(null)
  const [feedback,setFeedback]=useState<{tone:'ok'|'bad';zh:string;en:string}|null>(null)
  const reqSeq=useRef(0),saveSeq=useRef(0)
  const navigation=useRef<AbortController|null>(null)
  const [openingModels,setOpeningModels]=useState(false)
  const scopeId=useId()

  useEffect(()=>{
    if(!hub)return
    const sync=()=>setDock(hub.currentDock())
    sync()
    return hub.subscribe(sync)
  },[hub])

  const sessionId=dock?.sessionId??''

  const load=useCallback(async(sid:string,kind:'read'|'refresh'='read')=>{
    if(!hub)return
    const seq=++reqSeq.current
    setLoading(kind)
    setHostError(null)
    try{
      const next=await hub.call(sid,{kind})
      if(reqSeq.current===seq){
        setView(next);setHostError(null)
        if(kind==='refresh')setFeedback({tone:'ok',zh:'已更新当前订阅用量。',en:'Subscription usage updated.'})
      }
    }catch(cause){
      if(reqSeq.current===seq){
        const fallback='暂时无法读取订阅线路状态。',text=errorText(cause,fallback)
        const enText=text===fallback?'Unable to read subscription route status.':text
        if(kind==='refresh'&&text!==UPDATED)setFeedback({tone:'bad',zh:'刷新失败：'+text,en:'Refresh failed: '+enText})
        else{setView(null);setHostError({raw:text,...text===fallback?{en:enText}:{}})}
      }
    }finally{
      if(reqSeq.current===seq)setLoading(null)
    }
  },[hub])

  useLayoutEffect(()=>{
    setView(null);setHostError(null);setFeedback(null);setShareError(undefined);setLimitNote(null)
    setLoading(null);setSaving(false);setOpeningModels(false)
    if(hub)void load(sessionId,'read')
    return ()=>{reqSeq.current++;saveSeq.current++;navigation.current?.abort();navigation.current=null}
  },[hub,sessionId,load])

  // 静静读：按钮不置灰，报错不清掉。保存和点出来的读取优先，它们一开始，还没回来的这次就作废。
  const again=!saving&&loading===null&&view?.endpoints.some(e=>e.status?.reading)===true
  useEffect(()=>{
    if(!hub||!again)return
    let live=true,timer:ReturnType<typeof setTimeout>|undefined
    const later=()=>{timer=setTimeout(async()=>{
      const seq=reqSeq.current,next=await hub.call(sessionId,{kind:'read'}).catch(()=>undefined)
      if(!live||reqSeq.current!==seq)return
      if(next)setView(next)
      later()
    },READING_AGAIN_MS)}
    later()
    return ()=>{live=false;clearTimeout(timer)}
  },[hub,sessionId,again])

  /** The same form as in the panel, with or without a session. Only where it cannot open does this look for DSH's page. */
  const addAccount=async(doc:Document)=>{
    if(navigation.current||openAddAccount())return
    const attempt=new AbortController()
    navigation.current=attempt
    setOpeningModels(true);setFeedback(null)
    const opened=await openDshModelSettings(doc,{signal:attempt.signal}).catch(()=>false)
    if(attempt.signal.aborted)return
    navigation.current=null;setOpeningModels(false)
    if(!opened)setFeedback({tone:'bad',zh:'未能自动打开。请手动进入「设置 → 模型」添加订阅账号，保存后回来点「刷新用量」。',en:'Could not open automatically. Go to Settings → Models to add a subscription account, save, then click Refresh usage.'})
  }

  // 有会话时可切线，无会话时可改全局设置。两边都只接收本次保存的回话，刷新另算。
  type Edit=Extract<LiveCommand,{kind:'pick'|'setSharePolicy'|'setLimitMode'|'setTotalLimit'}>
  const save=async(command:Edit,doneText?:readonly [string,string])=>{
    if(!hub||saving)return
    if(command.kind==='pick'){
      if(!dock||!view||view.pick===command.value||hub.currentDock()?.sessionId!==sessionId)return
      setFeedback(null)
    }else if(command.kind==='setSharePolicy')setShareError(undefined)
    else setLimitNote(null)
    const seq=++saveSeq.current
    setSaving(true)
    try{
      const updated=await hub.call(sessionId,command)
      if(seq!==saveSeq.current)return
      setView(updated)
      if(command.kind==='pick'){
        const enPick=command.value==='auto'?'Auto':command.value==='deepseek-api'?'DeepSeek Official Balance':routeName(command.value,updated)
        setFeedback({tone:'ok',
          zh:'已切换当前会话的下次选路为「'+pickName(command.value,updated)+'」。'+(updated.followers?updated.followers.total+' 个任务一起换，已发出的请求不变。':''),
          en:`Switched next route for this session to "${enPick}".`+(updated.followers?` ${updated.followers.total} ${updated.followers.total===1?'task switches':'tasks switch'} together; requests already sent are unaffected.`:'')})
      }else if(doneText)setLimitNote({tone:'ok',zh:doneText[0],en:doneText[1]})
    }catch(cause){
      if(seq!==saveSeq.current)return
      const fallback='请稍后再试。',text=errorText(cause,fallback)
      const enText=text===fallback?'Please try again later.':text
      if(command.kind==='setSharePolicy')setShareError(text)
      else if(command.kind!=='pick')setLimitNote({tone:'error',zh:text,en:enText})
      else if(text===UPDATED){setView(null);setHostError({raw:text})}
      else setFeedback({tone:'bad',zh:'未能切换：'+text,en:'Could not switch: '+enText})
    }finally{if(seq===saveSeq.current)setSaving(false)}
  }

  const now=Date.now(),routes=view?routesOf(view):[],picks=view?picksOf(view):[]
  const diags=view?Object.fromEntries(routes.map(r=>[r,diagnoseRouteMeter(view,r,now)])):undefined
  const cap=view?capacityOf(view):undefined,noneSetUp=Boolean(view&&diags&&noneAdded(diags,view)),showColdManage=coldManage??!noneSetUp
  const overall=view&&diags?(accountsStatus(view,now)??pickStatus('auto',diags,view)):undefined,speed=view?autoSpeedInfo(view):undefined,busy=saving||loading!==null
  const openPanel=(page:Page='main')=>{
    const target=hub?.currentDock()??dock
    if(!target){setColdManage(v=>!(v??!noneSetUp));return}
    try{close?.()}catch{/* ignore */}
    target.open(page)
  }
  const panelButton=dock&&<button type="button" className={noneSetUp?'sfl-btn':'sfl-btn sfl-btn-primary'} data-sfl="settings-open-panel" onClick={()=>openPanel('main')}>{t('打开线路面板','Open route panel')}</button>
  const en=locale==='en'
  const shownLimitNote:Note=limitNote?{tone:limitNote.tone,text:en?tr(limitNote.en):limitNote.zh}:null

  return <section className="sfl sfl-settings" data-sfl="settings-section">
    <h3>{t('Flash 1214 · 订阅线路','Flash 1214 · Subscription Routes')}</h3>
    <div className="sfl-settings-card" data-sfl="settings-live">
      {!hub?(
        <p className="sfl-note" data-sfl="settings-idle">{t('打开普通对话后，可在输入栏右侧的闪电按钮切换当前会话的线路。','Open a chat to switch routes for the current session from the lightning button in the input bar.')}</p>
      ):hostError?.raw===UPDATED?(
        <p className="sfl-note" role="status" data-sfl="updated">{t(UPDATED,'Smart Flash was just updated. Please restart DSH.')}</p>
      ):hostError!==null?(
        <>
          <p className="sfl-note" role="status" data-sfl="settings-host-error">{t('暂时拿不到订阅服务：','Subscription service unavailable: ')}{en?tr(hostError.en??hostError.raw):hostError.raw}</p>
          <div className="sfl-settings-actions">
            <button type="button" className="sfl-btn" disabled={loading==='read'} onClick={()=>void load(sessionId,'read')}>
              {loading==='read'?t('重试中…','Retrying…'):t('重试','Retry')}</button>
            {panelButton??<button type="button" className="sfl-btn" data-sfl="settings-open-endpoints" aria-disabled={openingModels||undefined}
                onClick={e=>void addAccount(e.currentTarget.ownerDocument)}>{t('加账号','Add account')}</button>}
          </div>
        </>
      ):!view?(
        <p className="sfl-note" role="status">{dock?t('正在读取当前会话的订阅线路状态…','Loading subscription route status for this session…'):t('正在读取订阅线路状态…','Loading subscription route status…')}</p>
      ):(
        <>
          <div className="sfl-settings-head">
            <div className="sfl-settings-status">
              {overall&&<Tag tone={overall.tone}>{tr(overall.tag)}</Tag>}
              <span className="sfl-mute">{dock?t('当前选路：','Current route: ')+pickLabel(view.pick,view):t('全局配置（当前无活跃会话）','Global settings (no active session)')}</span>
              {!noneSetUp&&cap&&<span className="sfl-mute">{t(`· 最多同时 ${cap.totalEffectiveLimit} 个请求`,`· Up to ${cap.totalEffectiveLimit} concurrent`)}</span>}
            </div>
            <div className="sfl-settings-actions">
              <button type="button" className="sfl-btn" data-sfl="settings-refresh" disabled={loading!==null} onClick={()=>void load(sessionId,'refresh')}>{loading==='refresh'?t('刷新中…','Refreshing…'):t('刷新用量','Refresh usage')}</button>
              {(!noneSetUp||!dock)&&<button type="button" className="sfl-btn" data-sfl="settings-open-endpoints" aria-expanded={!dock?showColdManage:undefined} onClick={()=>openPanel('endpoints')}>{t('管理线路和账号','Manage routes & accounts')}</button>}
              {panelButton}
              {noneSetUp&&<button type="button" className="sfl-btn sfl-btn-primary" data-sfl="settings-add-account" aria-disabled={openingModels||undefined} aria-busy={openingModels||undefined}
                onClick={e=>void addAccount(e.currentTarget.ownerDocument)}>{openingModels?t('正在打开…','Opening…'):t('加账号','Add account')}</button>}
            </div>
          </div>
          {noneSetUp&&<p className="sfl-note" data-sfl="settings-empty-hint">{isEn()
            ?<>Click “Add account” to paste an API key, then choose “{t(LIVE_MODEL_NAME,'Flash 1214 · Smart Flash')}” in the model menu to get started.</>
            :<>先点「加账号」贴入 API 密钥，再到模型菜单选「{LIVE_MODEL_NAME}」就能开始用。</>}</p>}
          {dock&&!noneSetUp&&<div className="sfl-settings-picks" role="group" aria-label={t('快捷切换线路，'+PICK_REACH,'Quick route switch; switching routes also updates tasks spawned by this session without affecting sent messages')} aria-describedby={view.followers?scopeId:undefined} data-sfl="settings-pick">
            <span className="sfl-mute">{t('本会话选路：','Session route:')}</span>
            <div className="sfl-seg sfl-settings-seg">{picks.map(p=><button key={p} type="button" className="sfl-seg-btn" data-sfl="settings-pick-btn" data-sfl-pick={p} aria-pressed={view.pick===p} disabled={saving} onClick={()=>void save({kind:'pick',value:p})}>{pickLabel(p,view)}</button>)}</div>
          </div>}
          {dock&&!noneSetUp&&<PickScope view={view} id={scopeId}/>}

          {diags&&<ul className="sfl-settings-routes" data-sfl="settings-routes">
            {routes.map(r=>{
              const d=diags[r]!,accts=accountsOf(view,r,now),st=routeAccountsStatus(d,accts)??d
              const subscription=!isPaygRoute(view,r),each=subscription&&!notSetUp(d)&&accts.length>1
              const showSum=!notSetUp(d)&&!each&&(!subscription||showSubscriptionReading(d))
              const sum=!showSum?undefined:accts.length>1
                ?accts.map(a=>acctLabel(a.label)+' '+(a.diag.expired?t('待刷新','Pending refresh'):a.low?.left!==undefined?t('剩 ','Left ')+remainText(a.low.left):tr(a.diag.tag))).join(' · ')
                :enSum(remainSummary(r,d,view))
              const next=!each&&!sum&&!notSetUp(d)?(routeNext(d.code)??(d.expired?routeNext('unread'):undefined)):undefined
              return <li key={r} className="sfl-settings-route">
                <b>{routeLabel(r,view)}</b>
                <Tag tone={st.tone}>{tr(st.tag)}</Tag>
                {sum?<span className="sfl-mute">{sum}</span>:next&&<span className="sfl-mute" data-sfl="settings-route-next">{next}</span>}
                {each&&<ul className="sfl-settings-accts" data-sfl="settings-accounts">
                  {accts.map(a=>{
                    const f=accountFact(a)
                    return <li key={a.group} data-sfl="settings-account">
                      <span className="sfl-settings-acct">{acctLabel(a.label)}</span>
                      <span className="sfl-settings-fact" data-tone={f.tone}>{f.text}</span>
                    </li>
                  })}
                </ul>}
              </li>
            })}
          </ul>}

          {!dock&&showColdManage&&<div className="sfl-editor" data-sfl="settings-cold-manage">
            <SharePolicySection view={view} busy={busy} error={en&&shareError==='请稍后再试。'?'Please try again later.':trOpt(shareError)}
              onChange={policy=>void save({kind:'setSharePolicy',policy})}/>
            {view.groups.length>0&&<ConcurrencyControl view={view} groups={view.groups} channels={view.channels}
              busy={busy} note={shownLimitNote}
              onSetLimitMode={(groupId,mode,limit)=>void save(
                {kind:'setLimitMode',groupId,mode,...(limit===undefined?{}:{limit})},mode==='auto'?['上限已改为自动调整。','Limit set to Auto.']:['上限已固定。','Limit set to Fixed.'])}
              onSetTotalLimit={limit=>void save(
                {kind:'setTotalLimit',limit},limit===null?['合计上限已改为自动。','Combined limit set to Auto.']:[`合计上限已设为 ${limit} 条。`,`Combined limit set to ${limit}.`])}/>}
          </div>}

          {speed?.note&&<p className="sfl-note" data-sfl="settings-speed">{tr(speed.note)}</p>}
          {feedback&&<p className={feedback.tone==='bad'?'sfl-field-error':'sfl-note'}
            role={feedback.tone==='bad'?'alert':'status'} data-sfl="settings-feedback">{en?tr(feedback.en):feedback.zh}</p>}
        </>
      )}
    </div>
    <div className="sfl-settings-card" data-sfl="locale-setting">
      <div className="sfl-settings-head">
        <b>{t('界面语言','Language')}</b>
        <div className="sfl-seg sfl-settings-seg" role="group" aria-label={t('界面语言','Language')}>
          <button type="button" className="sfl-seg-btn" data-sfl="locale-zh" aria-pressed={locale==='zh'} onClick={()=>setLocale('zh')}>简体中文</button>
          <button type="button" className="sfl-seg-btn" data-sfl="locale-en" aria-pressed={locale==='en'} onClick={()=>setLocale('en')}>English</button>
        </div>
      </div>
    </div>
    <SettingsGuide keepWarm={view?.keepWarm!==undefined}/>
    {hub&&<AccountDialogHost subscriptions onChanged={()=>void load(sessionId,view?'refresh':'read')}/>}
  </section>
}
