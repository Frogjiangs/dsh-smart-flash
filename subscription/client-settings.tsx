/** Popover size, place, focus and keys (for client.tsx) + DSH Settings section (`SettingsInfo`).
 * Supports zero-session cold start (INV-10.3a): when `hub.currentDock() === undefined`, loads the
 * global Host view via `hub.call('', { kind: 'read' })` and exposes live global management controls. */
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type JSX} from 'react'
import type {LiveCommand} from './contracts.ts'
import {GatewayCard} from './client-gateway.tsx'
import {cameForTools} from './client-gateway-entry.tsx'
import type {GatewayCall} from './gateway-contract.ts'
import {CORE_SUBSCRIPTION_ROUTES} from './profiles/builtin.ts'
import {providerSearchMeta} from './profiles/catalog-search.mjs'
import {
  LIVE_MODEL_NAME,UPDATED,accountsOf,accountsStatus,autoSpeedInfo,capacityOf,diagnoseRouteMeter,rawErrorText,showError,
  isPaygRoute,lineAccount,noneAdded,notSetUp,pickName,pickStatus,picksOf,remainSummary,remainText,routeAccountsStatus,routeName,routesOf,
  type AccountRemain,type LiveViewExt,
} from './client-live.tsx'
import {AccountDialogHost,openAddAccount} from './client-accounts.tsx'
import {ConcurrencyControl} from './client-channels.tsx'
import {PICK_REACH,PickScope} from './client-home.tsx'
import {clearLocaleOverride,isEn,setLocale,t,tr,useLocale,useLocalePreference} from './client-i18n.ts'
import {accountRemain} from './client-manage.tsx'
import {openDshModelSettings} from './client-open-settings.ts'
import type {Note,Page} from './client-panel-types.ts'
import {SharePolicySection} from './client-share.tsx'
import {Tag,type Tone} from './client-ui.tsx'
export {composerRow,usePopoverBehavior} from './client-popover.ts'

export type ActiveDock={sessionId:string;open:(page?:Page)=>void}
export interface SettingsHub {
  gateway?:GatewayCall
  currentDock:()=>ActiveDock|undefined
  subscribe:(listener:()=>void)=>()=>void
  registerDock:(sessionId:string,open:(page?:Page)=>void)=>()=>void
  call:(sessionId:string,command:LiveCommand)=>Promise<LiveViewExt>
}

// ── DSH Settings section (`SettingsInfo`) ───────────────────────────────────────────────────────

function showSubscriptionReading(d:AccountRemain['diag']):boolean {
  return !d.expired&&d.tone!=='bad'&&(d.state==='ready'||d.state==='exhausted')
}

function accountFact({diag:d,low}:AccountRemain):{text:string;tone:Tone} {
  if(d.overageHint)return {text:d.overageHint,tone:'warn'}
  const tag=tr(d.tag),status={text:tag,tone:d.tone}
  if(!low||!showSubscriptionReading(d))return status
  if(d.state==='exhausted'&&!low.spent&&low.left!==undefined&&low.left>0)return status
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
const routeLabel=(r:string,v?:LiveViewExt)=>routeName(r,v)
const pickLabel=(p:LiveViewExt['pick'],v?:LiveViewExt)=>pickName(p,v)
const enSum=(s:string|undefined):string|undefined=>!s||!isEn()?s:tr(s)
  .replace(/5 小时/g,'5h').replace(/会话/g,'Session').replace(/本周/g,'Week').replace(/本月/g,'Month')
  .replace(/套餐/g,'Plan').replace(/剩余/g,'left').replace(/余额/g,'Balance').replace(/不查额度/g,'Quota not queried')

const OVERAGE_SWITCHES=CORE_SUBSCRIPTION_ROUTES.flatMap(route=>providerSearchMeta(route)?.overageSwitch??[])

function SettingsGuide({keepWarm}:{keepWarm:boolean}):JSX.Element {
  return <div className="sfl-guide" data-sfl="settings-guide">
    <ul className="sfl-guide-key">
      <li data-sfl="guide-model"><b>{t('模型','Model')}</b><span>{isEn()
        ?<>Select “{t(LIVE_MODEL_NAME,'Flash 1214 · Smart Subscription')}” in the composer model menu to make it the default for new sessions. Add accounts from ⚡ next to the composer → Add account; DSH stores your keys.</>
        :<>在输入栏的模型菜单选「{LIVE_MODEL_NAME}」，以后的新会话也会默认用它。加账号点输入框旁的 ⚡ →「加账号」，密钥由 DSH 保存。</>}</span></li>
      <li data-sfl="guide-route"><b>{t('线路','Routing')}</b><span>{t('点闪电按钮，选「自动 / Go / Ollama」，本会话和它派出的任务从后续请求起一起换。发送后到「本会话」核对实际线路。','Click the lightning button and pick Auto / Go / Ollama—future requests in this session and its spawned tasks switch together. Check “This session” after sending to verify the actual route.')}</span></li>
      <li data-sfl="guide-cost" data-tone="warn"><b>{t('费用','Cost')}</b><span>{isEn()
        ?<>DeepSeek Official Balance is off by default; enabling it may incur charges when subscriptions cannot cover a request.{keepWarm&&' Cache keep-warm also uses subscription quota when enabled.'}</>
        :<>DeepSeek 官方余额默认关闭，开启后订阅不够用时可能走官方并扣费。{keepWarm&&'缓存保温开着时，也会用订阅额度。'}</>}</span></li>
      <li data-sfl="guide-exit"><b>{t('退出','Uninstall')}</b><span>{t('到「插件」页停用或卸载，那一页写着新会话会换成哪个模型。DSH 不会自动换回旧会话的模型，点输入框右下角的「请选择模型」选一个，就能接着聊。','Disable or uninstall it under Plugins. That page says which model new sessions will use. DSH does not switch older sessions back, so click Select model at the bottom right of the message box, pick one and carry on.')}</span></li>
    </ul>
  </div>
}

/** 宿主先回话、后台再查用量：还在查，就过这么久静静再读一次。 */
const READING_AGAIN_MS=1500

export function SettingsInfo({hub,close}:{hub?:SettingsHub;close?:()=>void}={}):JSX.Element {
  const locale=useLocale(),preference=useLocalePreference()
  const [dock,setDock]=useState<ActiveDock|undefined>(()=>hub?.currentDock())
  const [view,setView]=useState<LiveViewExt|null>(null)
  const [loading,setLoading]=useState<'read'|'refresh'|null>(null)
  const [saving,setSaving]=useState(false)
  const [coldManage,setColdManage]=useState<boolean|null>(null)
  const [shareError,setShareError]=useState<string|undefined>(undefined)
  const [limitNote,setLimitNote]=useState<{tone:'ok'|'error';zh:string;en:string}|null>(null)
  const [hostError,setHostError]=useState<{raw:string;en?:string}|null>(null)
  const [feedback,setFeedback]=useState<{tone:'ok'|'bad';text:()=>string}|null>(null)
  const savingJob=useRef<Promise<LiveViewExt>|null>(null)
  const reqSeq=useRef(0),saveSeq=useRef(0)
  const navigation=useRef<AbortController|null>(null)
  const [openingModels,setOpeningModels]=useState(false)
  const [arriving]=useState(cameForTools)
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
        if(kind==='refresh')setFeedback({tone:'ok',text:()=>t('已更新当前订阅用量。','Subscription usage updated.')})
      }
    }catch(cause){
      if(reqSeq.current===seq){
        const fallback='暂时无法读取订阅线路状态。',text=rawErrorText(cause,fallback)
        const enText=text===fallback?'Unable to read subscription route status.':text
        if(kind==='refresh'&&text!==UPDATED)setFeedback({tone:'bad',text:()=>t('刷新失败：'+text,'Refresh failed: '+showError(enText))})
        else{setView(null);setHostError({raw:text,...text===fallback?{en:enText}:{}})}
      }
    }finally{
      if(reqSeq.current===seq)setLoading(null)
    }
  },[hub])

  useLayoutEffect(()=>{
    savingJob.current=null
    setView(null);setHostError(null);setFeedback(null);setShareError(undefined);setLimitNote(null)
    setLoading(null);setSaving(false);setOpeningModels(false)
    if(hub)void load(sessionId,'read')
    return ()=>{reqSeq.current++;saveSeq.current++;navigation.current?.abort();navigation.current=null}
  },[hub,sessionId,load])

  // 静静读：按钮不置灰，报错不清掉。保存和点出来的读取优先，它们一开始，还没回来的这次就作废。
  const again=!saving&&loading===null&&view?.endpoints.some(e=>e.status?.reading||e.status?.rereading)===true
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

  /** Prefer the host page, then the local form and finally the older DSH menus. */
  const addAccount=async(doc:Document)=>{
    if(navigation.current)return
    const attempt=new AbortController()
    navigation.current=attempt
    setOpeningModels(true);setFeedback(null)
    const opened=await openDshModelSettings(doc,{page:'models',signal:attempt.signal,beforeDom:()=>openAddAccount()}).catch(()=>false)
    if(attempt.signal.aborted)return
    navigation.current=null;setOpeningModels(false)
    if(!opened)setFeedback({tone:'bad',text:()=>t('未能自动打开。请手动进入「设置 → 模型」添加订阅账号，保存后回来点「刷新用量」。','Could not open automatically. Go to Settings → Models to add a subscription account, save, then click Refresh usage.')})
  }

  // 有会话时可切线，无会话时可改全局设置。两边都只接收本次保存的回话，刷新另算。
  type Edit=Extract<LiveCommand,{kind:'pick'|'setSharePolicy'|'setLimitMode'|'setTotalLimit'}>
  const save=async(command:Edit,doneText?:readonly [string,string])=>{
    if(!hub)return
    const before=savingJob.current
    if(before&&command.kind!=='setSharePolicy')return
    if(command.kind==='pick'){
      if(!dock||!view||view.pick===command.value||hub.currentDock()?.sessionId!==sessionId)return
      setFeedback(null)
    }else if(command.kind==='setSharePolicy')setShareError(undefined)
    else setLimitNote(null)
    // Invalidate both the superseded refresh and its loading indicator.
    reqSeq.current++
    setLoading(null)
    const seq=++saveSeq.current
    setSaving(true)
    // The last slider adjustment can arrive from the editor's unmount while a save is pending.
    const send=async()=>hub.call(sessionId,command)
    const job=savingJob.current=before?before.then(send,send):send()
    try{
      const updated=await job
      if(seq!==saveSeq.current)return
      setView(updated)
      if(command.kind==='pick'){
        const followers=updated.followers?.total
        setFeedback({tone:'ok',text:()=>{
          const name=pickLabel(command.value,updated)
          return t('已切换当前会话的下次选路为「'+name+'」。'+(followers!==undefined?followers+' 个任务一起换，已发出的请求不变。':''),
            `Switched next route for this session to "${name}".`+(followers!==undefined?` ${followers} ${followers===1?'task switches':'tasks switch'} together; requests already sent are unaffected.`:''))
        }})
      }else if(doneText)setLimitNote({tone:'ok',zh:doneText[0],en:doneText[1]})
    }catch(cause){
      if(seq!==saveSeq.current)return
      const fallback='请稍后再试。',text=rawErrorText(cause,fallback)
      const enText=text===fallback?'Please try again later.':text
      if(command.kind==='setSharePolicy')setShareError(text)
      else if(command.kind!=='pick')setLimitNote({tone:'error',zh:text,en:enText})
      else if(text===UPDATED){setView(null);setHostError({raw:text})}
      else setFeedback({tone:'bad',text:()=>t('未能切换：'+text,'Could not switch: '+showError(enText))})
    }finally{
      if(savingJob.current===job)savingJob.current=null
      if(seq===saveSeq.current)setSaving(false)
    }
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
  const shownLimitNote:Note=limitNote?{tone:limitNote.tone,text:en?showError(limitNote.en):limitNote.zh}:null

  return <section className="sfl sfl-settings" data-sfl="settings-section" data-sfl-locale={locale}>
    <h3>{t('Flash 1214 · 订阅线路','Flash 1214 · Subscription Routes')}</h3>
    <div className="sfl-settings-card" data-sfl="settings-live">
      {!hub?(
        <p className="sfl-note" data-sfl="settings-idle">{t('打开普通对话后，可在输入栏右侧的闪电按钮切换当前会话的线路。','Open a chat to switch routes for the current session from the lightning button in the input bar.')}</p>
      ):hostError?.raw===UPDATED?(
        <p className="sfl-note" role="status" data-sfl="updated">{t(UPDATED,'Smart Flash was just updated. Please restart DSH.')}</p>
      ):hostError!==null?(
        <>
          <p className="sfl-note" role="status" data-sfl="settings-host-error">{t('暂时拿不到订阅服务：','Subscription service unavailable: ')}{en?showError(hostError.en??hostError.raw):hostError.raw}</p>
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
              <button type="button" className="sfl-btn" data-sfl="settings-refresh" disabled={busy} onClick={()=>void load(sessionId,'refresh')}>{loading==='refresh'?t('刷新中…','Refreshing…'):t('刷新用量','Refresh usage')}</button>
              {(!noneSetUp||!dock)&&<button type="button" className="sfl-btn" data-sfl="settings-open-endpoints" aria-expanded={!dock?showColdManage:undefined} onClick={()=>openPanel('endpoints')}>{t('管理线路和账号','Manage routes & accounts')}</button>}
              {panelButton}
              {noneSetUp&&<button type="button" className="sfl-btn sfl-btn-primary" data-sfl="settings-add-account" aria-disabled={openingModels||undefined} aria-busy={openingModels||undefined}
                onClick={e=>void addAccount(e.currentTarget.ownerDocument)}>{openingModels?t('正在打开…','Opening…'):t('加账号','Add account')}</button>}
            </div>
          </div>
          {noneSetUp&&<p className="sfl-note" data-sfl="settings-empty-hint">{isEn()
            ?<>Click “Add account” to paste an API key, then choose “{t(LIVE_MODEL_NAME,'Flash 1214 · Smart Subscription')}” in the model menu to get started.</>
            :<>先点「加账号」贴入 API 密钥，再到模型菜单选「{LIVE_MODEL_NAME}」就能开始用。</>}</p>}
          {dock&&!noneSetUp&&<div className="sfl-settings-picks" role="group" aria-label={t('快捷切换线路，'+PICK_REACH,'Quick route switch; switching routes also updates tasks spawned by this session without affecting sent messages')} aria-describedby={view.followers?scopeId:undefined} data-sfl="settings-pick">
            <span className="sfl-mute">{t('本会话选路：','Session route:')}</span>
            <div className="sfl-seg sfl-settings-seg">{picks.map(p=><button key={p} type="button" className="sfl-seg-btn" data-sfl="settings-pick-btn" data-sfl-pick={p} aria-pressed={view.pick===p} disabled={saving||loading==='read'} onClick={()=>void save({kind:'pick',value:p})}>{pickLabel(p,view)}</button>)}</div>
          </div>}
          {dock&&!noneSetUp&&<PickScope view={view} id={scopeId}/>}

          {diags&&<ul className="sfl-settings-routes" data-sfl="settings-routes">
            {routes.map(r=>{
              const d=diags[r]!,accts=accountsOf(view,r,now),st=routeAccountsStatus(d,accts)??d
              const subscription=!isPaygRoute(view,r),each=subscription&&!notSetUp(d)&&accts.length>1
              const showSum=!notSetUp(d)&&!each&&(!subscription||showSubscriptionReading(d))
              const sum=!showSum?undefined:accts.length>1
                ?accts.map(a=>a.label+' '+(a.diag.expired?t('待刷新','Pending refresh'):a.low?.left!==undefined?t('剩 ','Left ')+remainText(a.low.left):tr(a.diag.tag))).join(' · ')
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
                      <span className="sfl-settings-acct">{a.label}</span>
                      <span className="sfl-settings-fact" data-tone={f.tone}>{f.text}</span>
                    </li>
                  })}
                </ul>}
              </li>
            })}
          </ul>}

          {!dock&&showColdManage&&<div className="sfl-editor" data-sfl="settings-cold-manage">
            <SharePolicySection view={view} busy={busy} error={shareError&&showError(shareError)}
              onChange={policy=>void save({kind:'setSharePolicy',policy})}/>
            {view.groups.length>0&&<ConcurrencyControl view={view} groups={view.groups} channels={view.channels}
              busy={busy} note={shownLimitNote}
              onSetLimitMode={(groupId,mode,limit,observed)=>void save(
                {kind:'setLimitMode',groupId,mode,...(limit===undefined?{}:{limit}),...observed?{observed}:{}},mode==='auto'?['上限已改为自动调整。','Limit set to Auto.']:['上限已固定。','Limit set to Fixed.'])}
              onSetTotalLimit={limit=>void save(
                {kind:'setTotalLimit',limit},limit===null?['合计上限已改为自动。','Combined limit set to Auto.']:[`合计上限已设为 ${limit} 条。`,`Combined limit set to ${limit}.`])}/>}
          </div>}

          {speed?.note&&<p className="sfl-note" data-sfl="settings-speed">{speed.note}</p>}
          {feedback&&<p className={feedback.tone==='bad'?'sfl-field-error':'sfl-note'}
            role={feedback.tone==='bad'?'alert':'status'} data-sfl="settings-feedback">{feedback.text()}</p>}
        </>
      )}
    </div>
    {hub?.gateway&&<GatewayCard call={hub.gateway} switches={OVERAGE_SWITCHES} accountOf={a=>lineAccount(a,view??undefined)} arrive={arriving&&(view!==null||hostError!==null)}/>}
    <div className="sfl-settings-card" data-sfl="locale-setting">
      <div className="sfl-settings-head">
        <b>{t('界面语言','Language')}</b>
        <div className="sfl-seg sfl-settings-seg" role="group" aria-label={t('界面语言','Language')}>
          {preference&&<button type="button" className="sfl-seg-btn" data-sfl="locale-auto" aria-pressed={preference==='auto'} onClick={clearLocaleOverride}>{t('跟随 DSH','Follow DSH')}</button>}
          <button type="button" className="sfl-seg-btn" data-sfl="locale-zh" aria-pressed={(preference??locale)==='zh'} onClick={()=>setLocale('zh')}>{t('简体中文','Simplified Chinese')}</button>
          <button type="button" className="sfl-seg-btn" data-sfl="locale-en" aria-pressed={(preference??locale)==='en'} onClick={()=>setLocale('en')}>English</button>
        </div>
      </div>
    </div>
    <SettingsGuide keepWarm={view?.keepWarm!==undefined}/>
    {hub&&<AccountDialogHost subscriptions view={view??undefined} onChanged={()=>load(sessionId,view?'refresh':'read')}/>}
  </section>
}
