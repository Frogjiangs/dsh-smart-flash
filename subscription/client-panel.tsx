/** 面板外壳。头部两行常驻，主页和管理页共用一个滚动区；主页下面还有一条固定底栏。 */
import {Component,createRef,useEffect,useId,useLayoutEffect,useRef,useState,type JSX,type MouseEvent,type ReactNode} from 'react'
import {
  activePickIssue,capacityOf,connectionIssue,diagnoseRouteMeter,noneAdded,routesOf,statusLine,toldRoute,
} from './client-live.tsx'
import type {Diags,HomePosition,ManageTarget,OpenManage,Page,PanelProps} from './client-panel-types.ts'
export type {Note,Page,PanelProps} from './client-panel-types.ts'
import {ToolsEntry} from './client-gateway-entry.tsx'
import {UpdatePanel} from './client-updates.tsx'
import {AccountDialogHost} from './client-accounts.tsx'
import type {AccountConsentTarget,ConsentClick} from './client-account-saved.tsx'
import {observedAccount} from './account-edit.ts'
import {switching} from './client-health.ts'
import {Main,TWO_LINES,waitLine} from './client-home.tsx'
import {Manage,backgroundSwitches} from './client-manage.tsx'
import {officialRow} from './client-quota.ts'
import {receiptSets,type IssueJump} from './client-receipts.tsx'
import {ChevronIcon,CloseIcon,RefreshIcon,Switch,useOverflowTitle} from './client-ui.tsx'
import {isEn,t,toggleLocale,tr,useLocale} from './client-i18n.ts'

type PanelTarget=ManageTarget|{group:string;consent:AccountConsentTarget}

function consentDestination(view:PanelProps['view'],{ref,receipt}:AccountConsentTarget){
  if(!view)return 'waiting' as const
  if(view.endpointsLocked)return
  const {endpoints}=view.endpointPlan
  if(endpoints.some(e=>e.id!==receipt.id&&e.providerRef===ref))return
  const row=endpoints.find(e=>e.id===receipt.id)
  const epoch=view.editEpochs?.[receipt.id]
  // An unreadable plan stamp is -1. Only a matching generation can identify the displayed account.
  if(!row||epoch===undefined||epoch===-1)return 'waiting' as const
  if(!Number.isSafeInteger(epoch)||epoch<0)return
  if(epoch<receipt.generation)return 'waiting' as const
  if(epoch!==receipt.generation||row.providerRef!==ref||!row.enabled)return
  const rule=view.channels?.find(c=>c.id===row.route)?.overageConsent
  if(!rule||rule.confirmed.includes(row.id)||rule.pending?.includes(row.id))return
  const status=view.endpoints.find(e=>e.id===row.id)?.status?.kind
  if(status==='gone'||status==='unset'||status==='login')return
  const observed=observedAccount({kind:'changePlan',change:{remove:[row.id]}},view)
  if(observed===receipt.observed)return row
}

/** 落点是标题或账号区域，连续按 Enter 不会误勾确认。 */
function revealTarget(body:HTMLElement|null,target:PanelTarget,view:PanelProps['view']):boolean {
  if(!body)return false
  let head:HTMLElement|null
  let endpoint:HTMLElement|undefined
  if(typeof target==='object'){
    const destination='consent' in target?consentDestination(view,target.consent):undefined
    const row=destination==='waiting'?undefined:destination
    if('consent' in target&&row?.group!==target.group)return false
    const group=[...body.querySelectorAll<HTMLElement>('[data-sfl-group-edit]')].find(el=>el.dataset.sflGroupEdit===target.group)
    head=group?.querySelector<HTMLElement>('[data-sfl="account-open"]')??null
    if(row&&group)endpoint=[...body.querySelectorAll<HTMLElement>('[data-sfl-endpoint]')]
      .find(el=>el.dataset.sflEndpoint===row.id&&group.contains(el))
    if(head?.getAttribute('aria-expanded')==='false')head.click()
  }else{
    const markers={'total-limit':'manage-total-limit',share:'share-policy',background:'background-settings'}
    const control=target==='total-limit'?body.querySelector<HTMLElement>('[data-sfl="total-limit-control"]'):null
    const section=control?.closest<HTMLElement>('[data-sfl="manage-total-limit"]')??control
      ??body.querySelector<HTMLElement>(`[data-sfl="${markers[target]}"]`)
    section?.closest('details')?.setAttribute('open','')
    head=section?.querySelector<HTMLElement>('h2,h3,header b,.sfl-group-head b,[data-sfl="total-limit-summary"]')??section
    if(head&&!head.hasAttribute('tabindex'))head.tabIndex=-1
  }
  if(!head)return false
  const place=(el:HTMLElement)=>{
    const rect=el.getBoundingClientRect()
    if(rect.height||rect.width)body.scrollTop+=rect.top-body.getBoundingClientRect().top-8
  }
  head.focus({preventScroll:true})
  place(head)
  const top=body.scrollTop,doc=head.ownerDocument
  doc.defaultView?.requestAnimationFrame?.(()=>{
    if(!head.isConnected||doc.activeElement!==head||body.scrollTop!==top)return
    if(endpoint?.isConnected&&!endpoint.closest('[hidden]')){
      endpoint.tabIndex=-1
      endpoint.focus({preventScroll:true})
      place(endpoint)
    }else place(head)
  })
  return true
}

type FlowProps={view:PanelProps['view'];page:Page;children:ReactNode}
type Reading={row:HTMLElement;offset:number}
/** React 在 DOM 改动前调用快照。只跟随仍在屏内的同一个账号或请求，不干预切页、展开和手动滚动。 */
class Flow extends Component<FlowProps,{},Reading[]|null> {
  private root=createRef<HTMLDivElement>()
  getSnapshotBeforeUpdate(prev:FlowProps):Reading[]|null {
    const flow=this.root.current,body=flow?.parentElement
    if(!flow||!body||prev.view===this.props.view||prev.page!==this.props.page||body.scrollTop<=0)return null
    const {top,bottom}=body.getBoundingClientRect(),rows:Reading[]=[]
    for(const row of flow.querySelectorAll<HTMLElement>('[data-sfl-account],[data-sfl="receipt-row"],[data-sfl-group-edit],[data-sfl="receipts-title"]')){
      const rect=row.getBoundingClientRect()
      if(rect.top>=bottom)break
      if(rect.bottom>top&&rect.height>0)rows.push({row,offset:rect.top-top})
    }
    return rows
  }
  componentDidUpdate(_prev:FlowProps,_state:{},saved?:Reading[]|null){
    const body=this.root.current?.parentElement,anchor=saved?.find(s=>s.row.isConnected)
    if(!body||!anchor)return
    const delta=anchor.row.getBoundingClientRect().top-body.getBoundingClientRect().top-anchor.offset
    if(Math.abs(delta)>=1)body.scrollTop+=delta
  }
  render(){return <div ref={this.root} className="sfl-flow">{this.props.children}</div>}
}

const headerButton={minHeight:32,minWidth:32}
const FOOT_CTRL='button,a[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'
type FootFocus={marker?:string;host?:string;role?:string;index:number;to:boolean}
function revealFootControl(body:HTMLElement|null,el:HTMLElement){
  el.scrollIntoView?.({block:'nearest',inline:'nearest'})
  if(!body)return
  const r=el.getBoundingClientRect(),b=body.getBoundingClientRect()
  if(r.height<=0||b.height<=0)return
  // 留出 4px 余量，避免子像素取整裁边或切掉 focus-visible 外框。
  if(r.bottom>b.bottom-4){
    const pad=Math.min(Math.ceil(r.bottom-b.bottom+4),Math.max(0,Math.floor(r.top-b.top)))
    if(pad>0)body.scrollTop+=pad
  }else if(r.top<b.top+4){
    const pad=Math.min(Math.ceil(b.top+4-r.top),Math.max(0,Math.floor(b.bottom-r.bottom)))
    if(pad>0)body.scrollTop-=pad
  }
}
type JumpClick={x:number;y:number;at:number}
export function PanelContent(props:PanelProps&{peakPreviewStale?:boolean;nextPreviewStale?:boolean}):JSX.Element {
  const locale=useLocale()
  const {view,error,refreshing,model,page,setPage,onClose,sessionOnly}=props
  const headingId=useId(),bodyRef=useRef<HTMLDivElement>(null)
  const homePosition=useRef<HomePosition>({top:0,details:[],filter:'all',more:false}).current
  const [moreBelow,setMoreBelow]=useState(false)
  const [footScroll,setFootScroll]=useState(false)
  const footScrollRef=useRef(footScroll)
  footScrollRef.current=footScroll
  const footFocus=useRef<FootFocus|null>(null)
  const [editorFooter,setEditorFooter]=useState<HTMLElement|null>(null)
  const editing=!sessionOnly&&page==='endpoints'&&view!==undefined
  // 换页后挡住同一位置的第二次点击，避免误触开关。
  const jumpClick=useRef<JumpClick|'pressed'|null>(null)
  const forgetJumpClick=()=>{jumpClick.current=null}
  const guardJumpClick=(e:MouseEvent)=>{
    const first=jumpClick.current
    if(!editing||!first||e.detail===0)return
    const block=e.button===0&&(first==='pressed'?e.type==='click'
      :e.timeStamp>=first.at&&e.timeStamp-first.at<=500&&Math.hypot(e.clientX-first.x,e.clientY-first.y)<=4)
    jumpClick.current=block&&e.type==='mousedown'?'pressed':null
    if(block){e.preventDefault();e.stopPropagation()}
  }
  // Accounts 在 layout effect 置顶，外壳同时聚焦返回键。等它们完成再跳转一次。
  const jump=useRef<PanelTarget|undefined>(undefined)
  const source=useRef<{marker?:string;group?:string}|null>(null)
  const openManage=(target:PanelTarget|undefined,e:ConsentClick)=>{
    jumpClick.current=e.button===0&&e.detail>0?{x:e.clientX,y:e.clientY,at:e.timeStamp}:null
    if(editing){
      const opened=!!target&&revealTarget(bodyRef.current,target,view)
      if(!opened)jumpClick.current=null
      return opened
    }
    const body=bodyRef.current
    homePosition.top=body?.scrollTop??0
    homePosition.details=body?[...body.querySelectorAll('details[open][data-sfl]')].map(d=>d.getAttribute('data-sfl')!):[]
    source.current={marker:e.currentTarget.dataset.sfl,group:typeof target==='object'?target.group:undefined}
    jump.current=target
    setPage('endpoints')
    return true
  }
  useEffect(()=>{
    const body=bodyRef.current
    if(editing){
      const target=jump.current
      jump.current=undefined
      if(target&&!revealTarget(body,target,view))jumpClick.current=null
      return
    }
    jumpClick.current=null
    const from=source.current
    source.current=null
    if(!from||!body)return
    body.scrollTop=homePosition.top
    const root=body.parentElement
    const button=from.group!==undefined
      ?[...body.querySelectorAll<HTMLElement>('[data-sfl-account]')].find(r=>r.dataset.sflAccount===from.group)
          ?.querySelector<HTMLElement>('[data-sfl="adjust-account"]')
      :root?.querySelector<HTMLElement>(`button[data-sfl="${from.marker}"]`)
    ;(button??root?.querySelector<HTMLElement>('[data-sfl="endpoints"]'))?.focus({preventScroll:true})
  },[editing,homePosition])
  const background=view?backgroundSwitches(view,props):[]
  useLayoutEffect(()=>{
    const body=bodyRef.current,panel=body?.closest<HTMLElement>('.sfl-panel'),win=body?.ownerDocument.defaultView
    if(!body||!win)return
    let lastSize=''
    const read=()=>{
      const attr=panel?.dataset.sflFootScroll
      const next=attr!==undefined?attr==='true':(()=>{
        const vh=win.visualViewport?.height??(win.document.documentElement.clientHeight||win.innerHeight)
        return vh>0&&vh<=360
      })()
      const sizeKey=attr!==undefined&&panel
        ?`${panel.style.width}|${panel.style.maxHeight}|${panel.style.getPropertyValue('--canvas')}`
        :`${win.visualViewport?.width??win.innerWidth}|${win.visualViewport?.height??win.innerHeight}`
      const resized=lastSize!==''&&sizeKey!==lastSize
      lastSize=sizeKey
      const foot=body.parentElement?.querySelector<HTMLElement>('[data-sfl="panel-foot"]')
      const active=body.ownerDocument.activeElement,El=win.HTMLElement??HTMLElement
      const footActive=foot&&active instanceof El&&foot.contains(active)?active:null
      if(next===footScrollRef.current){
        footFocus.current=null
        if(next&&resized&&footActive)revealFootControl(body,footActive)
        setFootScroll(next)
        return
      }
      if(foot&&footActive){
        const controls=[...foot.querySelectorAll<HTMLElement>(FOOT_CTRL)]
        footFocus.current={
          marker:footActive.dataset.sfl,
          host:footActive.closest<HTMLElement>('[data-sfl]')?.dataset.sfl,
          role:footActive.getAttribute('role')??undefined,
          index:controls.indexOf(footActive),
          to:next,
        }
      }else footFocus.current=null
      setFootScroll(next)
    }
    read()
    const mo=panel&&win.MutationObserver?new win.MutationObserver(read):undefined
    mo?.observe(panel!,{attributes:true,attributeFilter:['data-sfl-foot-scroll','style']})
    win.addEventListener('resize',read)
    win.visualViewport?.addEventListener('resize',read)
    return ()=>{mo?.disconnect();win.removeEventListener('resize',read);win.visualViewport?.removeEventListener('resize',read)}
  },[])
  useLayoutEffect(()=>{
    const saved=footFocus.current
    footFocus.current=null
    if(!saved||saved.to!==footScroll)return
    const foot=bodyRef.current?.parentElement?.querySelector<HTMLElement>('[data-sfl="panel-foot"]')
    if(!foot)return
    const controls=[...foot.querySelectorAll<HTMLElement>(FOOT_CTRL)]
    const target=(saved.marker?controls.find(c=>c.dataset.sfl===saved.marker):undefined)
      ??(saved.host&&saved.host!=='panel-foot'?controls.find(c=>c.closest<HTMLElement>('[data-sfl]')?.dataset.sfl===saved.host&&(!saved.role||c.getAttribute('role')===saved.role)):undefined)
      ??(saved.role?controls.find(c=>c.getAttribute('role')===saved.role):undefined)
      ??controls[saved.index]
    if(!target)return
    target.focus({preventScroll:true})
    if(footScroll)revealFootControl(bodyRef.current,target)
  },[footScroll])
  useEffect(()=>{
    const el=bodyRef.current
    if(!el)return
    const win=el.ownerDocument.defaultView
    let inset=0
    const check=()=>setMoreBelow(el.scrollHeight-el.clientHeight-el.scrollTop>inset+4)
    const measure=()=>{
      inset=Number.parseFloat(win?.getComputedStyle(el).paddingBottom??'')||0
      check()
    }
    measure()
    el.addEventListener('scroll',check,{passive:true})
    el.addEventListener('toggle',check,true)
    const ro=win?.ResizeObserver?new win.ResizeObserver(measure):undefined
    ro?.observe(el)
    if(el.firstElementChild)ro?.observe(el.firstElementChild)
    return ()=>{
      el.removeEventListener('scroll',check)
      el.removeEventListener('toggle',check,true)
      ro?.disconnect()
    }
  },[page,footScroll])
  const now=Date.now()
  const routes=view?routesOf(view):[]
  const diags:Diags|undefined=view?Object.fromEntries(routes.map(r=>[r,diagnoseRouteMeter(view,r,now)])):undefined
  const cap=view?capacityOf(view):undefined
  const issue=view&&diags&&cap?activePickIssue(view,diags,cap,now,props.waitingSuppressed||!model.selected):undefined
  const told=toldRoute(issue)
  const previewStale=props.peakPreviewStale||props.nextPreviewStale
  const status=previewStale&&!refreshing&&props.failure?.kind!=='refresh'
    ?error?{text:t('暂时查不到下一条线路','Cannot read the next route'),tone:'warn'}
      :props.peakPreviewStale?{text:t('正在更新下一条线路…','Updating the next route…'),tone:'busy'}
      :{text:t('用量已过期，正在更新…','Usage expired, updating…'),tone:'busy'}
    :statusLine({view,diags,error,viewAt:props.viewAt,refreshing,failure:props.failure,switching:model.switching,now,told})
  const statusText=status.text
  const fullStatus=!editing?statusText
    :status.tone==='warn'||status.tone==='bad'?statusText+t(' · 所有会话共用',' · Shared across chats')
    :t('所有会话共用 · ','Shared across chats · ')+statusText
  const statusRef=useOverflowTitle<HTMLElement>(fullStatus)
  const titleText=editing?t('管理线路和账号','Manage routes and accounts'):tr(view?.model?.name??'Flash 1214')
  const titleRef=useOverflowTitle<HTMLElement>(titleText)
  const refreshBlocked=!view||refreshing
  const refreshLabel=refreshing?t('刷新中…','Refreshing…'):props.failure?.kind==='refresh'?t('重试','Retry'):t('刷新用量','Refresh usage')
  const receipts=view?receiptSets(view):{all:[],mainRows:[],issueRows:[]}
  const issueCount=editing?0:receipts.issueRows.length,showJump=issueCount>0
  const issueJump=useRef<IssueJump['current']>(null)
  const jumpFocused=useRef(false)
  const refreshRef=useRef<HTMLButtonElement>(null)
  useLayoutEffect(()=>{
    if(showJump||!jumpFocused.current)return
    jumpFocused.current=false
    const next=refreshRef.current,doc=next?.ownerDocument,a=doc?.activeElement
    if(next&&doc&&(a===null||a===doc.body||a===doc.documentElement))next.focus({preventScroll:true})
  },[showJump])
  const wait=view&&!editing?waitLine(view,now,props):undefined
  const savingNote=editing&&!!(props.note||props.officialError)
  const foot=!sessionOnly&&!editing?<PanelFoot props={props} openManage={openManage} tools={!!view&&!!diags&&!noneAdded(diags,view)} inBody={footScroll}/>:null
  return <div className="sfl-panel-inner" data-sfl-locale={locale}>
    <header className="sfl-head" data-sfl="header">
      <div className="sfl-head-main sfl-head-row">
        {editing&&<button type="button" className="sfl-icon-btn" data-sfl="back" style={headerButton} aria-label={t('返回线路','Back to routes')} title={t('返回线路（Esc）','Back to routes (Esc)')}
          onClick={()=>setPage('main')}><ChevronIcon back/></button>}
        <div className="sfl-title"><b id={headingId} ref={titleRef}>{editing?(locale==='en'?<>Manage routes<span className="sfl-manage-more"> and accounts</span></>:'管理线路和账号'):tr(view?.model?.name??'Flash 1214')}</b></div>
        <button type="button" className="sfl-icon-btn sfl-locale-btn" data-sfl="locale-toggle" aria-label={t('切换到英文界面','Switch to Chinese UI')} title={t('Switch to English','切换到中文')} onClick={()=>toggleLocale()}>{locale==='en'?'中文':'EN'}</button>
        <div className="sfl-head-actions" style={{gap:6}}>
          {!sessionOnly&&<button ref={refreshRef} type="button" className="sfl-icon-btn sfl-refresh" data-sfl="refresh" style={headerButton}
            aria-label={refreshLabel} aria-disabled={refreshBlocked||undefined} aria-busy={refreshing||undefined}
            title={refreshLabel} onClick={()=>{if(!refreshBlocked)props.onRefresh()}}><RefreshIcon/></button>}
          <button type="button" className="sfl-icon-btn" data-sfl="close" style={headerButton} aria-label={t('关闭（Esc）','Close (Esc)')} onClick={onClose}>
            <CloseIcon/></button>
        </div>
      </div>
      <div className="sfl-head-sub sfl-head-row">
        <small className="sfl-statusline" data-sfl="status" data-tone={status.tone} hidden={savingNote} ref={statusRef}>{fullStatus}</small>
        {editing&&<footer ref={setEditorFooter} data-sfl="editor-footer" className="sfl-editor-footer"
          style={{minWidth:0,flex:savingNote?1:undefined}}/>}
        <span className="sfl-sr" role="status" data-sfl="status-live">
          {previewStale||status.tone==='warn'||status.tone==='bad'?statusText:''}</span>
        {showJump&&<button type="button" className="sfl-btn sfl-issue-jump" data-sfl="jump-issues"
          aria-label={t(`没成功 ${issueCount} 条，查看本会话最近没成功的请求`,`${issueCount} failed, view recent failed requests in this chat`)}
          onFocus={()=>{jumpFocused.current=true}}
          onBlur={e=>{if(e.relatedTarget!==null)jumpFocused.current=false}}
          onClick={()=>issueJump.current?.('jump-issues')}>
          {t('没成功','Failed')} <span className="sfl-receipt-filter-n" data-tone="warn">{issueCount}</span><ChevronIcon/></button>}
        {moreBelow&&<button type="button" className="sfl-scroll-hint" data-sfl="scroll-hint" tabIndex={-1}
          aria-label={t('向下滚动查看更多','Scroll down for more')}
          onClick={()=>{const el=bodyRef.current;if(el)el.scrollTop+=Math.max(120,Math.floor(el.clientHeight*0.7))}}>↓</button>}
      </div>
    </header>
    {!sessionOnly&&view?.keepWarm?.offUnsaved&&<div className="sfl-callout" data-tone="bad" role="alert" data-sfl="keep-warm-unsaved">
      <span>{tr(view.keepWarm.offUnsaved)}</span>
      <button type="button" className="sfl-btn" disabled={!props.onSetKeepWarm||props.busy!==null}
        onClick={()=>props.onSetKeepWarm?.(false)}>{t('重试保存','Retry save')}</button>
    </div>}
    <span className="sfl-sr" role="status" data-sfl="waiting-live">{wait?.spoken}</span>
    <div ref={bodyRef} className="sfl-body" aria-labelledby={headingId} role="region" data-sfl="body"
      aria-busy={refreshing||undefined}
      onWheelCapture={forgetJumpClick} onKeyDownCapture={forgetJumpClick}
      onMouseDownCapture={guardJumpClick} onClickCapture={guardJumpClick}>
      <Flow view={view} page={page}>
        {view?.updates&&props.update&&<UpdatePanel state={view.updates} send={props.update} manage={editing} refresh={props.onRetry}/>}
        {!view||!diags||!cap?<Loading error={error} onRetry={props.onRetry}/>
          :editing?<Manage {...props} view={view} diags={diags} now={now} footer={editorFooter}
            background={background} onBackground={e=>openManage('background',e)}/>
          :<Main {...props} view={view} diags={diags} cap={cap} issue={issue} now={now} wait={wait} receipts={receipts} homePosition={homePosition}
            background={background} openManage={openManage} issueJump={issueJump}/>}
        {!sessionOnly&&<AccountDialogHost subscriptions view={view} onChanged={props.onRetry} onSettingsOpened={props.onSettingsOpened??props.onClose} onConfirm={(target,event)=>{
          const destination=consentDestination(view,target)
          if(destination!=='waiting')return destination?openManage({group:destination.group,consent:target},event):false
          props.onRetry()
          return 'waiting'
        }}/>}
        {footScroll&&foot}
      </Flow>
    </div>
    {!footScroll&&foot}
  </div>
}

const FOOT_LINE={flex:'1 0 100%'} as const
/** 主页的固定底栏：左边官方余额，右边管理入口，不跟着账号表滚动。它的提示和报错也写在这里，账号表不会被顶下去。
 * 会扣费的开关放在管理入口前面：在顶栏第一个按钮上按 Shift+Tab 绕回来，先落在管理入口，碰不到它。
 * 开关在最左，字变长它也不动。官方关闭可排队，不因别的设置在保存而锁住。 */
function PanelFoot({props,openManage,tools,inBody}:{props:PanelProps;openManage:OpenManage;tools:boolean;inBody:boolean}):JSX.Element {
  const {view,officialPending:pending,officialError:error,onSetOfficial,onClearOfficialError}=props
  const row=view&&officialRow(view),still=pending===undefined
  return <footer data-sfl="panel-foot" style={{minHeight:41,padding:inBody?'6px 6px 2px':'5px 10px 5px 14px'}}>
    {error&&<p className="sfl-field-error" role="alert" data-sfl="official-error" style={FOOT_LINE}>{tr(error)}
      {onClearOfficialError&&<button type="button" className="sfl-btn" onClick={onClearOfficialError}>{t('关闭提示','Dismiss')}</button>}</p>}
    {tools&&props.gateway&&<ToolsEntry call={props.gateway} onOpened={props.onSettingsOpened??props.onClose}/>}
    {row&&<div data-sfl="official-row" style={{display:'flex',flex:isEn()?'1 1 192px':'1 1 0',alignItems:'center',gap:8}}>
      <Switch checked={pending??row.on} busy={!onSetOfficial} label={t('DeepSeek 官方余额，订阅不够用时才用，会扣费','DeepSeek Official Balance, used only when subscriptions cannot cover requests (billed)')} onChange={on=>onSetOfficial?.(on)}/>
      <span style={TWO_LINES}><b>{t('官方余额','Official Balance')}</b>
        <span className="sfl-note"><span data-sfl="official-text" data-tone={still?row.tone:'mute'}>{still?tr(row.text):tr(switching(pending).text)}</span>
          {still&&row.on&&row.tone==='mute'?t(' · 用到才扣费',' · Billed only when used'):''}</span></span>
    </div>}
    <button type="button" className="sfl-foot-link" data-sfl="endpoints" aria-label={t('管理线路和账号','Manage routes and accounts')}
      aria-disabled={!view||undefined} onClick={e=>{if(view)openManage(undefined,e)}}>{t('管理线路和账号','Manage routes and accounts')}<ChevronIcon/></button>
  </footer>
}

function Loading({error,onRetry}:{error:string;onRetry:()=>void}):JSX.Element {
  if(!error)return <p className="sfl-mute" role="status">{t('正在读取线路状态…','Loading route status…')}</p>
  const issue=connectionIssue(error)
  return <div className="sfl-callout" data-tone={issue.tone==='bad'?'bad':'warn'} data-sfl="load-error" role="alert">
    <div className="sfl-callout-text">
      <b>{tr(issue.summary)}</b>
      <span>{tr(issue.next)}</span>
    </div>
    <button type="button" className="sfl-btn" data-sfl="retry" onClick={onRetry}>{issue.action?.label?tr(issue.action.label):t('重试','Retry')}</button>
  </div>
}
