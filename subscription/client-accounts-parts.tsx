// Pure browser helpers and form sub-components for subscription/client-accounts.tsx (0 node:* / host imports).
import type {JSX,RefObject} from 'react'
import {
  PI_AI_NS,listSources,settingsOps,shownName,
  type AccountPlan,type AccountSource,type DirectoryRow,type Unavailable,
} from './account-plan.ts'
import {keyPageOf} from './profiles/builtin.ts'
import {matchesProviderQuery,providerSearchMeta} from './profiles/catalog-search.mjs'
import {isEn,t,tr} from './client-i18n.ts'
import {LABEL_MAX,providerLabel} from './client-providers.ts'

export type Res<T>={ok:true;value:T}|{ok:false;error:{code?:string;message?:string}}
export type NsView={ns:string;value?:unknown;revision:number}
export type AccountRemotes={
  settings:{describe():Promise<Res<{namespaces:NsView[]}>>;mutate(ns:string,ops:unknown[],rev:number|undefined):Promise<Res<unknown>>}
  credentials:{set(ref:string,value:string):Promise<Res<unknown>>;unset?(ref:string):Promise<Res<unknown>>}
  llm:{listConfigurableProviders():Promise<Res<DirectoryRow[]>>}
}
/** What the form needs from DSH; tests pass a fake. */
export type AccountsApi={remotes:AccountRemotes;host(command:unknown):Promise<unknown>}
export type Loaded={rows:DirectoryRow[];sources:AccountSource[];unavailable:Unavailable[];routes:string[];names:string[]}
export type Step={kind:'idle'}|{kind:'busy';text:()=>string}|{kind:'done';text:()=>string;tone:'ok'|'warn'|'bad'}
  /** `added`: everything is written and Smart Flash uses it, only the key was refused. */
  |{kind:'fail';text:()=>string;retry?:'all'|'key'|'flash'|'unset'|'remove';added?:true}
export type Retry='all'|'key'|'flash'
export type FormProps={api:AccountsApi;route?:string;onChanged?:()=>void|Promise<void>
  /** List only what Smart Flash can use: another account of any other provider is DSH's own Models page's business. */
  subscriptions?:boolean}
export type InputEnterEvent={key:string;keyCode:number;nativeEvent:{isComposing:boolean};preventDefault():void;stopPropagation():void}

export function unwrap<T>(r:Res<T>|T):T {
  if(r&&typeof r==='object'&&'ok' in r){
    const res=r as Res<T>
    if(res.ok)return res.value
    throw Object.assign(Error('DSH_REFUSED'),{code:res.error.code})
  }
  return r as T
}

export async function loadAccounts(a:AccountsApi,options?:{includeCatalog?:boolean}):Promise<Loaded> {
  const rows=unwrap(await a.remotes.llm.listConfigurableProviders())
  const described=unwrap(await a.remotes.settings.describe())
  const ns=described.namespaces.find(n=>n.ns===PI_AI_NS)
  const value=ns?.value&&typeof ns.value==='object'?ns.value as {providers?:unknown}:{}
  const profiles=value.providers&&typeof value.providers==='object'?value.providers as Record<string,unknown>:{}
  const at=(v:unknown,path:readonly string[])=>path.reduce<unknown>((o,k)=>o&&typeof o==='object'?(o as Record<string,unknown>)[k]:undefined,v)
  const elsewhere=new Set(rows.filter(r=>{
    if(r.settingsNs===PI_AI_NS)return false
    const v=at(described.namespaces.find(n=>n.ns===r.settingsNs)?.value,(r as {settingsPath?:readonly string[]}).settingsPath??[])
    return !!v&&typeof v==='object'&&Object.keys(v).length>0
  }).map(r=>r.provider))
  const {sources,unavailable}=listSources(rows,profiles,elsewhere,options)
  const names=[...rows.map(r=>shownName(r.provider,r.displayName)),...Object.values(profiles).map(p=>(p as {displayName?:unknown})?.displayName).filter((n):n is string=>typeof n==='string')]
  // 「不能再加」 names only providers in the owner's own list: DSH's separate sections (DeepSeek API / Account)
  // hold default settings even when never set up, so naming them listed providers the owner never configured.
  const named=unavailable.filter(u=>Object.hasOwn(profiles,u.route))
  return {rows,sources,unavailable:named,routes:[...rows.map(r=>r.provider),...Object.keys(profiles)],names}
}

export async function writeAccountConfig(a:AccountsApi,p:AccountPlan):Promise<void> {
  const described=unwrap(await a.remotes.settings.describe())
  const ns=described.namespaces.find(n=>n.ns===PI_AI_NS)
  if(!ns)throw Error('DSH_REFUSED')
  const providers=(ns.value as {providers?:Record<string,unknown>}|undefined)?.providers??{}
  if(Object.hasOwn(providers,p.route))throw Object.assign(Error('CONFLICT'),{code:'settings/conflict'})
  const res=await a.remotes.settings.mutate(PI_AI_NS,settingsOps(p),ns.revision)
  if(!res.ok)throw Object.assign(Error('DSH_REFUSED'),{code:res.error.code})
}

const ERR:Record<string,readonly [string,string]>={
  SOURCE_INCOMPLETE:['读不到这家的地址或模型。请用上方「自定义 API」添加。','Could not read the endpoint URL or models for this provider. Add it via "Custom API" above.'],
  BAD_NAME:['名称不能为空，最多 40 个字。','Name is required (up to 40 characters).'],
  BAD_ROUTE:['这个名称用不了，请换一个。','This name cannot be used. Choose another.'],
  ACCOUNT_ALREADY_BOUND:['Smart Flash 已经在用这个账号。','Smart Flash is already using this account.'],
  ACCOUNT_LINK_CHANGED:['线路已关闭或更改，请在「管理线路和账号」核对。','This route was turned off or changed. Check Manage routes & accounts.'],
  PROVIDER_NOT_CONFIGURED:['DSH 里还没有这个账号，请稍后重试。','This account is not in DSH yet. Try again shortly.'],
  MODEL_NOT_CONFIGURED:['这个账号没有 Flash 1214，请到「设置 → 模型」核对模型名。','This account does not have Flash 1214. Check the model name in Settings → Models.'],
  UNAPPROVED_PROVIDER_TARGET:['这个账号的地址不是订阅地址，请到「设置 → 模型」核对。','This account URL is not a subscription endpoint. Check it in Settings → Models.'],
  INVALID_PROVIDER_BINDING:['这个账号用不了订阅，请到「设置 → 模型」核对地址和模型名。','This account cannot be used for subscriptions. Check URL and model name in Settings → Models.'],
  NO_OPEN_SESSION:['请先打开一个对话，再点「只重试接入」。','Open a chat first, then click "Retry connect".'],
  // host-commands.ts 加账号时的核对：这家（Command Code、Synthetic）原来的账号没加入选路或关着，重试多少次都一样。
  '点「加入选路」':['这家原来的账号还没加入选路，或者关着。请先到「管理线路和账号」加入或打开它，再点「只重试接入」。','The original account for this provider is not enabled for routing. Enable it in Manage routes & accounts, then click "Retry connect".'],
}
const PLAN_EN:Readonly<Record<string,string>>={
  '请填写 API 密钥':'Enter an API key.','密钥里有空格、引号或其他不能用的字符':'API key contains spaces, quotes, or invalid characters.',
  '这个密钥不是该套餐支持的格式':'This key format is not supported for this plan.',
  '要到它自己的设置里加':'add in its own settings','只支持登录，没有密钥':'sign-in only, no API key',
  '到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global':'select Global under Settings › Privacy › Regions in the OpenCode Console',
}
export const trPlan=(s:string)=>{
  if(!isEn())return s
  const m=/^这个套餐要用 ([^\s]+) 开头的专用密钥$/.exec(s)
  return m?`This plan requires a dedicated key starting with ${m[1]}.`:PLAN_EN[s]??s
}
export const errText=(k:string)=>{const p=ERR[k];return p?t(p[0],p[1]):undefined}
/** Answers that are about the key or subscription itself; any other failed read (offline, timeout, 5xx) says nothing about it. */
export const KEY_REFUSED=/^(?:SERVICE_HTTP_401|INVALID_CREDENTIAL|NOT_CONFIGURED)$/
export const SUBSCRIPTION_REFUSED=/^SERVICE_HTTP_40[23]$/
export const REGION_REFUSED=/REGION|privacy settings|select global/i
/** Only what this table can say in the user's words; DSH's own text (paths, English, codes) is never shown. */
export const reasonPair=(e:unknown)=>{
  const m=e instanceof Error?e.message:String(e)
  return ERR[m]??Object.entries(ERR).find(([k])=>m.includes(k))?.[1]
}
export const reasonOf=(e:unknown)=>{const pair=reasonPair(e);return pair?t(...pair):undefined}

const DIALOG_FOCUSABLE='button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])'

/** 建议的名字太长就截短，留着后面的编号：订阅账号在管理页也是这个名字，那边最多 LABEL_MAX 个字。 */
export function shorten(name:string):string {
  const all=[...name],tail=/ \d+$/.exec(name)?.[0]??''
  return all.length<=LABEL_MAX?name:all.slice(0,LABEL_MAX-tail.length).join('').trimEnd()+tail
}

/** Modal keyboard guard: trap Tab/Shift+Tab inside the dialog, block Esc while busy or composing IME,
 * and never let Esc leak through to close underlying panels. */
export function handleDialogKeyDown(
  e:KeyboardEvent,root:HTMLDivElement|null,composing:boolean,busy:boolean,onClose:()=>void,
):void {
  if(e.key==='Escape'){
    if(composing||e.isComposing||e.keyCode===229){e.stopPropagation();return}
    e.preventDefault();e.stopPropagation()
    if(!busy)onClose()
    return
  }
  if(e.key==='Tab'&&root){
    const items=[...root.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE)]
      .filter(el=>!el.hasAttribute('disabled')&&!el.closest('[hidden]'))
    if(items.length===0){e.preventDefault();root.focus({preventScroll:true});return}
    const active=root.ownerDocument.activeElement
    const idx=active instanceof HTMLElement?items.indexOf(active):-1
    if(e.shiftKey){if(idx<=0){e.preventDefault();items[items.length-1]?.focus()}}
    else if(idx<0||idx===items.length-1){e.preventDefault();items[0]?.focus()}
  }
}

export function focusFallback(root:HTMLElement):void {
  const doc=root.ownerDocument,active=doc.activeElement
  if(!root.isConnected||(active!==null&&active!==doc.body&&active!==doc.documentElement&&active!==root))return
  const target=root.querySelector<HTMLElement>('button[data-sfl-route][aria-pressed="true"]')
    ??root.querySelector<HTMLElement>('button[data-sfl-route]')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-pick-btn"][aria-pressed="true"]:not(:disabled)')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-open-endpoints"]:not(:disabled,[aria-disabled="true"])')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-refresh"]:not(:disabled,[aria-disabled="true"])')
    ??root.querySelector<HTMLElement>('button:not(:disabled,[aria-disabled="true"])')
  ;(target??root).focus({preventScroll:true})
}

/** One-shot focus handoff across async empty -> configured refresh while the removed opener still owns focus. */
export function armFocusHandoff(
  back:HTMLElement,root:HTMLElement,didChange:true|Promise<void>,onStop:(stop:()=>void)=>void,
):()=>void {
  const doc=root.ownerDocument
  let live=true,timer:ReturnType<typeof setTimeout>|undefined
  const stop=()=>{
    if(!live)return
    live=false;observer?.disconnect();clearTimeout(timer)
    doc.removeEventListener('focusin',onFocusIn,true)
    doc.removeEventListener('pointerdown',onPointerDown,true)
    back.removeEventListener('blur',onBlur)
    onStop(stop)
  }
  const onFocusIn=(e:FocusEvent)=>{if(e.target!==back)stop()}
  const onPointerDown=(e:Event)=>{if(!(e.target instanceof Node&&back.contains(e.target)))stop()}
  const onBlur=(e:FocusEvent)=>{
    if(e.relatedTarget!==null){stop();return}
    queueMicrotask(()=>{if(live&&back.isConnected&&doc.activeElement!==back)stop()})
  }
  const MO=doc.defaultView?.MutationObserver
  const observer=MO?new MO(()=>{
    if(!live)return
    if(!back.isConnected){stop();focusFallback(root);return}
    if(doc.activeElement!==back)stop()
  }):undefined
  observer?.observe(root,{childList:true,subtree:true})
  doc.addEventListener('focusin',onFocusIn,true)
  doc.addEventListener('pointerdown',onPointerDown,true)
  back.addEventListener('blur',onBlur)
  // Settings returns its read. Allow the resulting React commit before cleaning up.
  // The panel queues a reread without a promise, so watch for the transition itself.
  if(didChange===true)timer=setTimeout(stop,120_000)
  else void didChange.then(()=>{if(live)timer=setTimeout(stop,2_000)})
  return stop
}

export function filterAccountSources(sources:readonly AccountSource[],subscriptions:boolean|undefined,route:string,search:string):AccountSource[] {
  const q=search.trim()
  if(q)return sources.filter(s=>matchesProviderQuery(s.route,s.displayName,q))
  return sources.filter(s=>!subscriptions||s.subscription||s.route===route)
}

type FieldsProps={
  id:string;loaded:Loaded;route:string;search:string;requestedRoute?:string;subscriptions?:boolean;missingRequested?:string
  source?:AccountSource;name:string;nameInvalid:boolean;keyInvalid:boolean;locked:boolean;busy:boolean;finished:boolean
  hasPlan:boolean;hasKey:boolean;removing?:boolean;addedFailed:boolean;ready:boolean;plan?:AccountPlan;planError?:string
  subscription?:string;alsoDo?:string;flash:boolean;share:boolean;keyRef:RefObject<HTMLInputElement|null>
  onSearchChange:(q:string)=>void;onRouteChange:(route:string)=>void;onNameChange:(name:string)=>void;onKeyChange:()=>void
  onInputEnter:(e:InputEnterEvent)=>void;onFlashChange:(v:boolean)=>void;onShareChange:(v:boolean)=>void
  onOpenModels?:(doc:Document)=>void;modelsFallback?:boolean
}
export function AddAccountFields(p:FieldsProps):JSX.Element {
  const en=isEn()
  const visible=filterAccountSources(p.loaded.sources,p.subscriptions,p.route,p.search)
  const meta=p.source?providerSearchMeta(p.source.subscription??p.source.route)??providerSearchMeta(p.source.route):undefined
  const keyWhere=meta?.keyPage??keyPageOf(p.source?.subscription??'')
  const optionLabel=(s:AccountSource)=>{
    const m=s.first?providerSearchMeta(s.route):undefined
    return m?(en?m.enName:m.zhName):providerLabel(s.route,s.displayName)
  }
  return <>
    {p.subscriptions&&!p.requestedRoute&&<label className="sfl-acc-field"><span>{t('搜索','Search')}</span>
      <input type="search" data-sfl="acc-search" value={p.search} disabled={p.locked} spellCheck={false} autoComplete="off"
        placeholder={t('中文名、英文名或拼音','Provider name or pinyin')}
        onChange={e=>p.onSearchChange(e.target.value)}/>
    </label>}
    <label className="sfa-field sfl-acc-field"><span>{t('提供商','Provider')}</span>
      <select data-sfl="acc-provider" value={p.route} disabled={p.locked} autoFocus={!p.requestedRoute||!!p.missingRequested} onChange={e=>p.onRouteChange(e.target.value)}>
        {!p.route&&<option value="" disabled>{t('选择已有提供商…','Select a provider…')}</option>}
        {visible.map(s=><option key={s.route} value={s.route}>{optionLabel(s)}</option>)}
      </select>
    </label>
    {p.search.trim()&&visible.length===0&&<p className="sfl-acc-sub" data-sfl="acc-search-empty">{t('没有匹配的提供商，换个关键词试试。','No matching providers. Try another keyword.')}</p>}
    {p.missingRequested&&<p className="sfl-acc-err" data-sfl="acc-error" role="alert">{en
      ?<>No account for “{providerLabel(p.requestedRoute??'',p.missingRequested)}” exists yet. Add it in DSH Settings → Models first, or choose an existing provider above.</>
      :<>还没加过「{p.missingRequested}」的账号。请先到 DSH「设置 → 模型」添加，或在上面选已有的提供商。</>}</p>}
    {!p.source?.first&&<label className="sfa-field sfl-acc-field"><span>{t('名称','Name')}</span>
      <input data-sfl="acc-name" value={p.name} disabled={p.locked||!p.source} aria-invalid={p.nameInvalid||undefined} maxLength={64} onKeyDown={p.onInputEnter} onChange={e=>p.onNameChange(e.target.value)}/>
    </label>}
    <label className="sfa-field sfl-acc-field"><span>{t('API 密钥','API key')}</span>
      <input ref={p.keyRef} data-sfl="acc-key" type="password" autoComplete="off" spellCheck={false} autoFocus={!!p.requestedRoute&&!p.missingRequested} disabled={p.busy||p.finished||p.hasKey||p.removing||!p.source}
        aria-invalid={p.keyInvalid||undefined} placeholder={p.hasKey?t('已保存','Saved'):p.addedFailed?t('重新粘贴正确的密钥','Paste the valid API key again'):t('粘贴这个账号的密钥',"Paste this account's API key")}
        onKeyDown={p.onInputEnter} onChange={p.onKeyChange}/>
    </label>
    {p.source?.first?(keyWhere?<p className="sfl-acc-sub" data-sfl="acc-key-page">{en
      ?<>Create an API key at <span className="sfl-acc-where">{keyWhere}</span>.</>
      :<>密钥在 <span className="sfl-acc-where">{keyWhere}</span> 创建。</>}</p>:null)
      :p.hasPlan||!p.source?null:!p.ready?<p className="sfl-acc-sub">{t('正在读取这家的模型…','Loading models for this provider…')}</p>:p.planError?<p className="sfl-acc-err" data-sfl="acc-error">{tr(p.planError)}</p>:p.plan&&<p className="sfl-acc-sub">{en
      ?<>Endpoint URL, protocol, and {p.plan.profile.models.length} {p.plan.profile.models.length===1?'model':'models'} copied from “{providerLabel(p.source.route,p.source.displayName)}”.{p.plan.dropped.length&&!p.subscription?<><br/>Skipped models with a different protocol: {p.plan.dropped.join(', ')}</>:null}</>
      :<>地址、协议和 {p.plan.profile.models.length} 个模型从「{p.source.displayName}」复制。{p.plan.dropped.length&&!p.subscription?<><br/>这些模型的协议不同，没复制过来：{p.plan.dropped.join('、')}</>:null}</>}
    </p>}
    {p.alsoDo&&<p className="sfl-acc-sub" data-sfl="acc-also-do">{en?<>For new accounts, also {trPlan(p.alsoDo)} to use Flash 1214.</>:<>新账号还要{p.alsoDo}，才能用 Flash 1214。</>}</p>}
    {meta?.planNote&&<p className="sfl-acc-sub" data-sfl="acc-plan-note">{en?meta.planNote.en:meta.planNote.zh}</p>}
    {meta?.tos&&<p className="sfl-acc-note" data-sfl="acc-tos">{en?meta.tos.en:meta.tos.zh}</p>}
    {p.subscription&&!p.source?.first&&<div className="sfl-acc-flash">
      <label className="sfl-acc-check"><input data-sfl="acc-use-flash" type="checkbox" checked={p.flash} disabled={p.locked} onChange={e=>p.onFlashChange(e.target.checked)}/>{t('让 Smart Flash 也使用这个账号','Also use this account in Smart Flash')}</label>
      {p.flash&&<div className="sfl-acc-radios" role="radiogroup" aria-label={t('额度','Quota')}>
        <label><input type="radio" name={p.id+'q'} checked={!p.share} disabled={p.locked} onChange={()=>p.onShareChange(false)}/>{t('另一个账号，额度独立','Separate account with independent quota')}</label>
        <label><input type="radio" name={p.id+'q'} checked={p.share} disabled={p.locked} onChange={()=>p.onShareChange(true)}/>{t('同一账号的另一把密钥，共用额度','Another key for the same account (shared quota)')}</label>
      </div>}
    </div>}
    {!p.subscriptions&&p.loaded.unavailable.length?<p className="sfl-acc-note">{en
      ?`Cannot add another: ${p.loaded.unavailable.map(u=>`${providerLabel(u.route,u.displayName)} (${trPlan(u.reason)})`).join(', ')}`
      :`不能再加：${p.loaded.unavailable.map(u=>`${u.displayName}（${u.reason}）`).join('、')}`}</p>:null}
    {p.subscriptions&&p.onOpenModels&&!p.finished&&<p className="sfl-acc-sub" data-sfl="acc-other-models">
      {en?<>Add other subscriptions in <button type="button" className="sfl-acc-link" data-sfl="acc-open-models" disabled={p.busy} onClick={e=>p.onOpenModels!(e.currentTarget.ownerDocument)}>Settings → Models</button>.</>
        :<>其他订阅在<button type="button" className="sfl-acc-link" data-sfl="acc-open-models" disabled={p.busy} onClick={e=>p.onOpenModels!(e.currentTarget.ownerDocument)}>设置 → 模型</button>里加。</>}
      {p.modelsFallback&&<><br/><span role="status" data-sfl="acc-models-fallback">{t('未能自动打开，请从左下角「更多 → 设置 → 模型」进入。','Could not open automatically. Go to bottom-left “More → Settings → Models”.')}</span></>}
    </p>}
  </>
}

type FooterProps={
  finished:boolean;busy:boolean;hasPlan:boolean;canSubmit:boolean;doneBtnRef:RefObject<HTMLButtonElement|null>
  failure?:Extract<Step,{kind:'fail'}>;retry?:Extract<Step,{kind:'fail'}>['retry'];partial?:'key'|'flash'|'unset'|'remove'
  onClose:()=>void;onDiscard:()=>void;onSubmit:()=>void
}
export function AddAccountFooter(p:FooterProps):JSX.Element {
  return (
    <footer className="sfl-acc-foot">
      {p.finished?<button ref={p.doneBtnRef} type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-done" onClick={p.onClose}>{t('完成','Done')}</button>:<>
        <button type="button" className="sfl-acc-btn" data-sfl="acc-cancel" disabled={p.busy} onClick={p.onClose}>{p.failure?.added||p.retry==='unset'?t('关闭','Close'):t('取消','Cancel')}</button>
        {p.failure&&p.hasPlan&&p.retry!=='all'&&p.retry!=='unset'&&p.retry!=='remove'&&<button type="button" className="sfl-acc-btn" data-sfl="acc-discard"
          onClick={p.onDiscard}>{p.failure.added?t('撤销这次添加','Undo add'):t('删除这个账号','Delete this account')}</button>}
        {p.partial?<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl={'acc-retry-'+p.partial} onClick={p.onSubmit}>
          {({remove:t('重试撤销','Retry removal'),unset:t('只重试删密钥','Retry delete key'),key:t('只重试密钥','Retry key'),flash:t('只重试接入','Retry connect')})[p.partial]}</button>
          :<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-submit" disabled={p.busy||!p.canSubmit} onClick={p.onSubmit}>
            {p.retry==='all'?t('重试','Retry'):t('添加','Add')}</button>}
      </>}
    </footer>
  )
}
