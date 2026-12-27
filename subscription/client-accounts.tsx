// "Add an account" in the panel and on the Models settings page, there through the two seats the page leaves for
// plugins: the first Go or Ollama Cloud account, or another one of a provider DSH has. Writes go through DSH's own fenced settings write and credential store: the key is read
// from the input on submit, sent once to credentials.set, and kept nowhere else.
import {useCallback,useEffect,useId,useRef,useState,type JSX} from 'react'
import {createPortal} from 'react-dom'
import type {Context} from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import {request} from '../src/client/remote.ts'
import {
  PI_AI_NS,keyProblem,listSources,planAccount,settingsOps,shownName,subscriptionOf,suggestName,
  type AccountPlan,type AccountSource,type CatalogModel,type DirectoryRow,type Unavailable,
} from './account-plan.ts'
import {keyPageOf,newAccountStepOf} from './profiles/builtin.ts'
import {isEn,t,tr,useLocale} from './client-i18n.ts'
import {LABEL_MAX,labelProblem} from './client-providers.ts'

// The Models page declares these two seats (its slot-contract.ts); that package is not a dependency
// here, so the declaration is repeated with only the fields this file reads.
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'settings.models.provider-card':{kind:'keyed';scope:'root';owner:{provider:{provider:string;displayName:string};configured:boolean;keyConfigured:boolean}}
    'settings.models.footer':{kind:'list';scope:'root';owner:{children?:never}}
  }
}

type Res<T>={ok:true;value:T}|{ok:false;error:{code?:string;message?:string}}
type NsView={ns:string;value?:unknown;revision:number}
export type AccountRemotes={
  settings:{describe():Promise<Res<{namespaces:NsView[]}>>;mutate(ns:string,ops:unknown[],rev:number|undefined):Promise<Res<unknown>>}
  credentials:{set(ref:string,value:string):Promise<Res<unknown>>;unset?(ref:string):Promise<Res<unknown>>}
  llm:{listConfigurableProviders():Promise<Res<DirectoryRow[]>>}
}
/** What the form needs from DSH; tests pass a fake. */
export type AccountsApi={
  remotes:AccountRemotes
  host(command:unknown):Promise<unknown>
}

let api:AccountsApi|undefined
/** Routes written whose key or Smart Flash step did not finish, so reopening resumes them. Never holds a key. */
type Unfinished={plan:AccountPlan;key:boolean;flash:boolean;share:boolean;source:string}
const unfinished=new Map<string,Unfinished>()
const hosts:((route?:string)=>boolean)[]=[]

/** Open the form, optionally on one provider. False when no form host is on screen or DSH offers no way to write. */
export const openAddAccount=(route?:string):boolean=>hosts.at(-1)?.(route)??false

function unwrap<T>(r:Res<T>|T):T {
  if(r&&typeof r==='object'&&'ok' in r){
    const res=r as Res<T>
    if(res.ok)return res.value
    throw Object.assign(Error('DSH_REFUSED'),{code:res.error.code})
  }
  return r as T
}

type Loaded={rows:DirectoryRow[];sources:AccountSource[];unavailable:Unavailable[];routes:string[];names:string[]}

async function load(a:AccountsApi):Promise<Loaded> {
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
  const {sources,unavailable}=listSources(rows,profiles,elsewhere)
  const names=[...rows.map(r=>shownName(r.provider,r.displayName)),...Object.values(profiles).map(p=>(p as {displayName?:unknown})?.displayName).filter((n):n is string=>typeof n==='string')]
  // 「不能再加」 names only providers in the owner's own list: DSH's separate sections (DeepSeek API / Account)
  // hold default settings even when never set up, so naming them listed providers the owner never configured.
  const named=unavailable.filter(u=>Object.hasOwn(profiles,u.route))
  return {rows,sources,unavailable:named,routes:[...rows.map(r=>r.provider),...Object.keys(profiles)],names}
}

type Step={kind:'idle'}|{kind:'busy';what:string}|{kind:'done';text:string;tone:'ok'|'warn'|'bad'}
  /** `added`: everything is written and Smart Flash uses it, only the key was refused. */
  |{kind:'fail';text:string;retry?:'all'|'key'|'flash'|'unset';added?:true}

const ERR:Record<string,readonly [string,string]>={
  SOURCE_INCOMPLETE:['读不到这家的地址或模型。请用上方「自定义 API」添加。','Could not read the endpoint URL or models for this provider. Add it via "Custom API" above.'],
  BAD_NAME:['名称不能为空，最多 40 个字。','Name is required (up to 40 characters).'],
  BAD_ROUTE:['这个名称用不了，请换一个。','This name cannot be used. Choose another.'],
  ACCOUNT_ALREADY_BOUND:['Smart Flash 已经在用这个账号。','Smart Flash is already using this account.'],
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
  '要到它自己的设置里加':'add in its own settings','只支持登录，没有密钥':'sign-in only, no API key',
  'DeepSeek 官方余额':'DeepSeek Official Balance',
  '到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global':'select Global under Settings › Privacy › Regions in the OpenCode Console',
}
const trPlan=(s:string)=>isEn()?PLAN_EN[s]??tr(s):s
const errText=(k:string)=>{const p=ERR[k];return p?t(p[0],p[1]):undefined}
/** Answers that are about the key or subscription itself; any other failed read (offline, timeout, 5xx) says nothing about it. */
const KEY_REFUSED=/^(?:SERVICE_HTTP_401|INVALID_CREDENTIAL|NOT_CONFIGURED)$/
const SUBSCRIPTION_REFUSED=/^SERVICE_HTTP_40[23]$/
/** Only what this table can say in the user's words; DSH's own text (paths, English, codes) is never shown. */
const reasonOf=(e:unknown):string|undefined=>{
  const m=e instanceof Error?e.message:String(e)
  const pair=ERR[m]??Object.entries(ERR).find(([k])=>m.includes(k))?.[1]
  return pair?t(pair[0],pair[1]):undefined
}

const DIALOG_FOCUSABLE='button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]:not([tabindex="-1"])'

/** 建议的名字太长就截短，留着后面的编号：订阅账号在管理页也是这个名字，那边最多 LABEL_MAX 个字。 */
function shorten(name:string):string {
  const all=[...name],tail=/ \d+$/.exec(name)?.[0]??''
  return all.length<=LABEL_MAX?name:all.slice(0,LABEL_MAX-tail.length).join('').trimEnd()+tail
}

type FormProps={api:AccountsApi;route?:string;onChanged?:()=>void
  /** List only what Smart Flash can use: another account of any other provider is DSH's own Models page's business. */
  subscriptions?:boolean}
export function AddAccountDialog(props:FormProps&{onClose:()=>void}):JSX.Element {
  useLocale()
  const {api:a,onClose,onChanged}=props
  const id=useId()
  const [data,setData]=useState<Loaded|{error:true}>()
  const [route,setRoute]=useState(props.route??'')
  const [missingRequested,setMissingRequested]=useState<string>()
  const [name,setName]=useState('');const [named,setNamed]=useState(false)
  const [catalog,setCatalog]=useState<{route:string;models:CatalogModel[]|null;taken?:string[];error?:string}>()
  const [flash,setFlash]=useState(true);const [share,setShare]=useState(false)
  const [step,setStep]=useState<Step>({kind:'idle'})
  const dialogRef=useRef<HTMLDivElement>(null)
  const closeBtnRef=useRef<HTMLButtonElement>(null)
  const doneBtnRef=useRef<HTMLButtonElement>(null)
  const keyRef=useRef<HTMLInputElement>(null)
  const composingRef=useRef(false)
  // What has already been written, so a retry only repeats the step that failed.
  // `key`: a key DSH took and nothing refused. `stored`: any key is in DSH, a refused one too. `bound`: the Smart Flash
  // row this form added, which taking the account back also removes.
  const done=useRef<{plan?:AccountPlan;key?:boolean;stored?:boolean;bound?:string;removed?:boolean}>({})
  // Set in the same tick as the click: a second click lands before React disables the button.
  const working=useRef(false)

  useEffect(()=>{
    let live=true
    load(a).then(d=>{if(!live)return;setData(d)
      for(const r of [...unfinished.keys()])if(!d.routes.includes(r))unfinished.delete(r)
      const left=[...unfinished.values()][0]
      if(left){
        done.current={plan:left.plan,key:left.key,stored:left.key}
        setRoute(left.source);setName(left.plan.displayName);setNamed(true);setFlash(left.flash);setShare(left.share)
        setStep({kind:'fail',retry:left.key?'flash':'key',text:isEn()
          ?`"${left.plan.displayName}" wasn't finished. `+(left.key?'Click "Retry connect" to link Smart Flash, or delete it.':'Enter the API key and click "Retry key", or delete it.')
          :`「${left.plan.displayName}」还没加完。`+(left.key?'点「只重试接入」接上 Smart Flash，或删除它。':'填好密钥后点「只重试密钥」，或删除它。')})
        return
      }
      if(props.route){
        if(d.sources.some(s=>s.route===props.route)){setRoute(props.route);setMissingRequested(undefined);return}
        const wantSub=subscriptionOf(props.route,{})
        const alias=wantSub?d.sources.find(s=>s.subscription===wantSub):undefined
        if(alias){setRoute(alias.route);setMissingRequested(undefined);return}
        const wantedName=d.rows.find(r=>r.provider===props.route)?.displayName??props.route
        setRoute('');setMissingRequested(wantedName);return
      }
      setMissingRequested(undefined)
      setRoute(r=>d.sources.some(s=>s.route===r)?r:(d.sources.find(s=>s.subscription)??d.sources[0])?.route??'')
    },()=>{if(live)setData({error:true})})
    return ()=>{live=false}
  },[a,props.route])
  const loaded=data&&'rows' in data?data:undefined
  const source=loaded?.sources.find(s=>s.route===route)
  const suggestion=source&&loaded?suggestName(source,[...loaded.routes,...catalog?.taken??[]],loaded.names):undefined
  // 进 Smart Flash 的账号，名字和管理页用同一套规矩：这里起得了的，那边不会再说不行。
  const inFlash=!!source?.subscription&&!source.first
  const suggested=suggestion&&(inFlash?shorten(suggestion.name):suggestion.name)
  useEffect(()=>{if(suggested!==undefined&&!named)setName(suggested)},[suggested,named])
  useEffect(()=>{
    if(!source||source.first)return
    let live=true
    a.host({kind:'accountCatalog',provider:source.route}).then(
      r=>{const c=r as {models?:CatalogModel[]|null;taken?:string[]}|undefined
        if(live)setCatalog({route:source.route,models:c?.models??null,...c?.taken?{taken:c.taken}:{}})},
      e=>{if(live)setCatalog({route:source.route,models:null,error:e instanceof Error?e.message:String(e)})})
    return ()=>{live=false}
  },[a,source?.route])
  useEffect(()=>{
    // Modal keyboard guard: trap Tab/Shift+Tab inside the dialog, block Esc while busy or composing IME,
    // and never let Esc leak through to close underlying panels.
    const onKey=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){
        if(composingRef.current||e.isComposing||e.keyCode===229){e.stopPropagation();return}
        e.preventDefault()
        e.stopPropagation()
        if(step.kind!=='busy')onClose()
        return
      }
      if(e.key==='Tab'){
        const root=dialogRef.current
        if(!root)return
        const items=[...root.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE)]
          .filter(el=>!el.hasAttribute('disabled')&&!el.closest('[hidden]'))
        if(items.length===0){e.preventDefault();root.focus({preventScroll:true});return}
        const active=root.ownerDocument.activeElement
        const idx=active instanceof HTMLElement?items.indexOf(active):-1
        if(e.shiftKey){
          if(idx<=0){e.preventDefault();items[items.length-1]?.focus()}
        }else if(idx<0||idx===items.length-1){
          e.preventDefault();items[0]?.focus()
        }
      }
    }
    window.addEventListener('keydown',onKey,true)
    return ()=>window.removeEventListener('keydown',onKey,true)
  },[onClose,step.kind])
  useEffect(()=>{
    if(step.kind==='done')doneBtnRef.current?.focus({preventScroll:true})
    else if(step.kind==='fail'&&step.retry==='key')keyRef.current?.focus({preventScroll:true})
  },[step])
  useEffect(()=>{
    const root=dialogRef.current
    if(!root)return
    const empty=!data||'error' in data||!data.sources.length
    if(empty&&!root.contains(root.ownerDocument.activeElement)){
      ;(closeBtnRef.current&&!closeBtnRef.current.disabled?closeBtnRef.current:root).focus({preventScroll:true})
    }
  },[data])

  const ready=!!source&&(source.first||catalog?.route===source.route)
  let plan:AccountPlan|undefined,planError:string|undefined
  const badName=inFlash?labelProblem(name):null,dupNameErr=t('已有同名的账号，请换个名称。','An account with this name already exists. Choose another name.')
  if(badName)planError=badName
  else if(source&&ready&&suggestion){
    // The route follows the typed name only while it is the suggested one; any other name keeps
    // the suggested route, since a route is an id the user never sees.
    try{plan=planAccount(source,{name,route:suggestion.route},catalog?.models??undefined,loaded?.rows.find(r=>r.provider===source.route))}
    catch(e){
      // Without an open conversation the catalog is unreadable: say that, not that the provider is.
      planError=(e as Error)?.message==='SOURCE_INCOMPLETE'&&catalog?.error==='NO_OPEN_SESSION'
        ?t('要读这家的模型，先打开一个对话，再回来添加。',"Open a chat first to load this provider's models, then return to add it.")
        :reasonOf(e)??t('这家在这里加不了，请到「设置 → 模型」添加。','Cannot add this provider here. Add it in Settings → Models.')
    }
    const taken=name.trim().toLowerCase()
    if(plan&&!source.first&&loaded!.names.some(n=>n.trim().toLowerCase()===taken)){plan=undefined;planError=dupNameErr}
  }
  const subscription=plan?.subscription,alsoDo=newAccountStepOf(source?.subscription??'')

  async function writeConfig(p:AccountPlan):Promise<void> {
    const described=unwrap(await a.remotes.settings.describe())
    const ns=described.namespaces.find(n=>n.ns===PI_AI_NS)
    if(!ns)throw Error('DSH_REFUSED')
    const providers=(ns.value as {providers?:Record<string,unknown>}|undefined)?.providers??{}
    if(Object.hasOwn(providers,p.route))throw Object.assign(Error('CONFLICT'),{code:'settings/conflict'})
    const res=await a.remotes.settings.mutate(PI_AI_NS,settingsOps(p),ns.revision)
    if(!res.ok)throw Object.assign(Error('DSH_REFUSED'),{code:res.error.code})
  }

  async function once(run:()=>Promise<void>):Promise<void> {
    if(working.current)return
    working.current=true
    try{await run()}finally{working.current=false}
  }
  type Retry='all'|'key'|'flash'
  const failure=step.kind==='fail'?step:undefined,retry=failure?.retry
  const partial=retry&&retry!=='all'?retry:undefined
  const submit=()=>once(()=>retry==='unset'?remove():add(retry))

  async function add(retry?:Retry):Promise<void> {
    const keyInput=keyRef.current
    const p=retry&&retry!=='all'?done.current.plan:plan
    if(!p)return
    if(!done.current.key){
      const problem=keyProblem(keyInput?.value??'')
      if(problem){setStep({kind:'fail',text:trPlan(problem),...retry?{retry}:{}});keyInput?.focus();return}
    }
    if(!retry||retry==='all'){
      setStep({kind:'busy',what:t('正在保存账号…','Saving account…')})
      try{await writeConfig(p);done.current={plan:p};unfinished.set(p.route,{plan:p,key:false,flash:!!p.subscription&&flash,share,source:route})}
      catch(e){
        const conflict=(e as {code?:string}).code==='settings/conflict'
        // A conflict leaves nothing written: reload so the next try plans against the new state.
        if(conflict)load(a).then(d=>setData(d),()=>{})
        setStep({kind:'fail',retry:'all',text:conflict?t('设置刚被别处改过，没有保存。请重试。','Settings changed elsewhere; nothing was saved. Try again.'):t('没有保存，账号还没加上。请重试；还不行就重启 DSH 再加。','Could not save the account. Try again, or restart DSH and retry.')})
        return
      }
    }
    if(!done.current.key){
      setStep({kind:'busy',what:t('正在保存密钥…','Saving API key…')})
      let stored=false
      try{stored=(await a.remotes.credentials.set(p.ref,(keyInput?.value??'').trim())).ok}catch{stored=false}
      // Never show the Host's credential diagnostic: it is the one message that could quote input.
      if(!stored){setStep({kind:'fail',retry:'key',text:t(`「${p.displayName}」已加上，但密钥没存上。请点「只重试密钥」。`,`"${p.displayName}" was added, but the API key could not be saved. Click "Retry key".`)});return}
      done.current.key=done.current.stored=true
      const left=unfinished.get(p.route);if(left)left.key=true
      if(keyInput)keyInput.value=''
    }
    if(p.subscription&&flash){
      setStep({kind:'busy',what:t('正在接入 Smart Flash…','Connecting to Smart Flash…')})
      let bound:{endpointId?:string;verified?:boolean;reason?:string}|undefined
      try{bound=await a.host({kind:'bindAccount',route:p.subscription,ref:p.route,label:p.displayName,source:route,share}) as typeof bound}
      // Smart Flash uses a first account by itself: without an open conversation only the check of its key is missing.
      catch(e){if(!p.first||(e as Error)?.message!=='NO_OPEN_SESSION'){
        const why=reasonOf(e)
        setStep({kind:'fail',retry:'flash',text:isEn()
          ?`"${p.displayName}" was added, but Smart Flash could not connect${why?': '+why:'. Click "Retry connect", or restart DSH and try again.'}`
          :`「${p.displayName}」已加上，Smart Flash 没接上${why?'：'+why:'。请点「只重试接入」；还不行就重启 DSH 再试。'}`});return}}
      unfinished.delete(p.route)
      // 第一个账号用的是原来就有的那一行，撤销时不删它。
      if(bound?.endpointId&&!p.first)done.current.bound=bound.endpointId
      if(bound?.verified===false&&KEY_REFUSED.test(bound.reason??'')){
        done.current.key=false
        setStep({kind:'fail',retry:'key',added:true,text:t(`「${p.displayName}」已加上，但密钥没通过检查。请重新贴一次，并确认开通了订阅；不想加了就点「撤销这次添加」。`,`"${p.displayName}" was added, but key verification failed. Paste the key again and confirm your subscription is active, or click "Undo add".`)})
      }else if(bound?.verified===false){
        // The Host read the quota once with the new key: report that reading, never a promise.
        const refused=SUBSCRIPTION_REFUSED.test(bound.reason??'')
        setStep({kind:'done',tone:refused?'bad':'warn',text:refused
          ?t(`「${p.displayName}」已加上，但现在用不了：可能没开通订阅，或余额不足。请先看订阅，再到「设置 → 模型」核对密钥。`,`"${p.displayName}" was added, but cannot be used right now: subscription may be inactive or balance insufficient. Check your plan, then verify the key in Settings → Models.`)
          :t(`「${p.displayName}」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。`,`"${p.displayName}" was added. Quota could not be read yet to verify the key—open the lightning button later and click "Refresh usage".`)})
      }else setStep({kind:'done',tone:bound?.verified===true&&bound.reason!=='QUOTA_LOW'?'ok':'warn',text:isEn()
        ?`Added "${p.displayName}". `+(bound?.verified!==true?'It will be used once key and quota are verified.':bound.reason==='QUOTA_LOW'?'Quota is exhausted; it will not be used for now.':'Key verified and ready to use.')
        :`已加上「${p.displayName}」。`+(bound?.verified!==true?'核对过密钥和额度后才会用它。':bound.reason==='QUOTA_LOW'?'额度用完，暂时不会用它。':'密钥已通过检查，可以用了。')})
    }else{unfinished.delete(p.route);setStep({kind:'done',tone:'ok',text:t(`已加上「${p.displayName}」。`,`Added "${p.displayName}".`)})}
    onChanged?.()
  }

  /** Take back a half-added account: its Smart Flash row if it has one, the route with a fenced write, then its key.
   * Any one can be refused alone; what is already gone is not done again. */
  async function remove(undo=false):Promise<void> {
    const p=done.current.plan
    if(!p)return
    const added=undo?{added:true as const}:{}
    setStep({kind:'busy',what:undo?t('正在撤销…','Undoing…'):t('正在删除…','Deleting…')})
    if(done.current.bound)try{
      await a.host({kind:'changePlan',change:{remove:[done.current.bound],seen:[p.route]}})
      delete done.current.bound
      onChanged?.()
    }catch{
      setStep({kind:'fail',retry:'key',...added,text:t(`没能撤销，「${p.displayName}」还在。请再点一次；还不行就在账号卡里点「删除这个账号」。`,`Could not undo; "${p.displayName}" is still present. Try again, or click "Delete this account" on its card.`)})
      return
    }
    if(!done.current.removed)try{
      const described=unwrap(await a.remotes.settings.describe())
      const ns=described.namespaces.find(n=>n.ns===PI_AI_NS)
      unwrap(await a.remotes.settings.mutate(PI_AI_NS,[{op:'unset',path:['providers',p.route]}],ns?.revision))
      unfinished.delete(p.route);done.current.removed=true
      onChanged?.()
    }catch(e){
      const conflict=(e as {code?:string}).code==='settings/conflict'
      setStep({kind:'fail',retry:done.current.key?'flash':'key',...added,text:conflict?t('设置刚被别处改过，没有删除。请重试。','Settings changed elsewhere; nothing was deleted. Try again.')
        :t(`没能删除「${p.displayName}」。请再点一次；还不行就到「设置 → 模型」删除。`,`Could not delete "${p.displayName}". Try again, or remove it in Settings → Models.`)})
      return
    }
    if(done.current.stored){
      let gone=false
      try{gone=(await a.remotes.credentials.unset?.(p.ref))?.ok===true}catch{gone=false}
      if(!gone){setStep({kind:'fail',retry:'unset',text:t(`「${p.displayName}」已删除，但密钥还在 DSH 里。请点「只重试删密钥」。`,`"${p.displayName}" was deleted, but its API key remains in DSH. Click "Retry delete key".`)});return}
    }
    done.current={}
    setStep({kind:'done',tone:'ok',text:undo?t(`已撤销，「${p.displayName}」没有加上，密钥也删了。`,`Undone. "${p.displayName}" was not added and its API key was removed.`):t(`已删除「${p.displayName}」。`,`Deleted "${p.displayName}".`)})
  }

  const busy=step.kind==='busy',finished=step.kind==='done',locked=busy||finished||!!done.current.plan
  const nameInvalid=!source?.first&&!done.current.plan&&(!!badName||planError===dupNameErr||planError===errText('BAD_NAME'))
  const keyInvalid=step.kind==='fail'&&(!retry||retry==='key'),statusTone=step.kind==='done'?step.tone:step.kind==='fail'?'bad':step.kind==='busy'?'busy':undefined
  const onInputEnter=(e:{key:string;keyCode:number;nativeEvent:{isComposing:boolean};preventDefault():void;stopPropagation():void})=>{
    if(e.key!=='Enter'||composingRef.current||e.nativeEvent.isComposing||e.keyCode===229)return
    if(busy||finished)return
    e.preventDefault();e.stopPropagation()
    if(plan||retry==='key'||retry==='flash')void submit()
  }
  const en=isEn()
  return (
    <div className="sfl-acc-scrim" onMouseDown={e=>{if(e.target===e.currentTarget&&!busy)onClose()}}>
      <div ref={dialogRef} tabIndex={-1} className="sfl-acc-dialog" data-sfl="add-account-dialog" role="dialog" aria-modal="true" aria-labelledby={id+'t'}
        onCompositionStart={()=>{composingRef.current=true}}
        onCompositionEnd={()=>{composingRef.current=false}}>
        <header className="sfl-acc-head">
          <h2 id={id+'t'}>{source&&!source.first?t('再加一个账号','Add another account'):t('加账号','Add account')}</h2>
          <button ref={closeBtnRef} type="button" className="sfl-acc-x" data-sfl="acc-close" aria-label={t('关闭','Close')} disabled={busy} onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          </button>
        </header>
        {!data?<p className="sfl-acc-sub">{t('正在读取提供商…','Loading providers…')}</p>:'error' in data?<p className="sfl-acc-err" data-sfl="acc-error" role="alert">{t('读不到 DSH 里的提供商。请关掉这个窗口再打开；还不行就重启 DSH。','Could not load providers from DSH. Close and reopen this dialog, or restart DSH.')}</p>:<>
            <label className="sfa-field sfl-acc-field"><span>{t('提供商','Provider')}</span>
              <select data-sfl="acc-provider" value={route} disabled={locked} autoFocus={!props.route||!!missingRequested} onChange={e=>{setRoute(e.target.value);setMissingRequested(undefined);setNamed(false);setStep({kind:'idle'})}}>
                {!route&&<option value="" disabled>{t('选择已有提供商…','Select a provider…')}</option>}
                {loaded!.sources.filter(s=>!props.subscriptions||s.subscription||s.route===route).map(s=><option key={s.route} value={s.route}>{trPlan(s.displayName)}</option>)}
              </select>
            </label>
            {missingRequested&&<p className="sfl-acc-err" data-sfl="acc-error" role="alert">{en
              ?<>No account for “{trPlan(missingRequested)}” exists yet. Add it in DSH Settings → Models first, or choose an existing provider above.</>
              :<>还没加过「{missingRequested}」的账号。请先到 DSH「设置 → 模型」添加，或在上面选已有的提供商。</>}</p>}
            {!source?.first&&<label className="sfa-field sfl-acc-field"><span>{t('名称','Name')}</span>
              <input data-sfl="acc-name" value={name} disabled={locked||!source} aria-invalid={nameInvalid||undefined} maxLength={64} onKeyDown={onInputEnter} onChange={e=>{setName(e.target.value);setNamed(true)}}/>
            </label>}
            <label className="sfa-field sfl-acc-field"><span>{t('API 密钥','API key')}</span>
              <input ref={keyRef} data-sfl="acc-key" type="password" autoComplete="off" spellCheck={false} autoFocus={!!props.route&&!missingRequested} disabled={busy||finished||!!done.current.key||!source}
                aria-invalid={keyInvalid||undefined} placeholder={done.current.key?t('已保存','Saved'):failure?.added?t('重新粘贴正确的密钥','Paste the valid API key again'):t('粘贴这个账号的密钥',"Paste this account's API key")}
                onKeyDown={onInputEnter} onChange={()=>{if(step.kind==='fail'&&!done.current.plan)setStep({kind:'idle'})}}/>
            </label>
            {source?.first?(keyPageOf(source.subscription??'')?<p className="sfl-acc-sub">{en
              ?<>Create an API key at <span className="sfl-acc-where">{keyPageOf(source.subscription??'')}</span>.</>
              :<>密钥在 <span className="sfl-acc-where">{keyPageOf(source.subscription??'')}</span> 创建。</>}</p>:null)
              :done.current.plan||!source?null:!ready?<p className="sfl-acc-sub">{t('正在读取这家的模型…','Loading models for this provider…')}</p>:planError?<p className="sfl-acc-err" data-sfl="acc-error">{tr(planError)}</p>:plan&&<p className="sfl-acc-sub">{en
              ?<>Endpoint URL, protocol, and {plan.profile.models.length} {plan.profile.models.length===1?'model':'models'} copied from “{trPlan(source!.displayName)}”.{plan.dropped.length&&!subscription?<><br/>Skipped models with a different protocol: {plan.dropped.join(', ')}</>:null}</>
              :<>地址、协议和 {plan.profile.models.length} 个模型从「{source!.displayName}」复制。{plan.dropped.length&&!subscription?<><br/>这些模型的协议不同，没复制过来：{plan.dropped.join('、')}</>:null}</>}
            </p>}
            {alsoDo&&<p className="sfl-acc-sub" data-sfl="acc-also-do">{en?<>For new accounts, also {trPlan(alsoDo)} to use Flash 1214.</>:<>新账号还要{alsoDo}，才能用 Flash 1214。</>}</p>}
            {subscription&&!source?.first&&<div className="sfl-acc-flash">
              <label className="sfl-acc-check"><input data-sfl="acc-use-flash" type="checkbox" checked={flash} disabled={locked} onChange={e=>setFlash(e.target.checked)}/>{t('让 Smart Flash 也使用这个账号','Also use this account in Smart Flash')}</label>
              {flash&&<div className="sfl-acc-radios" role="radiogroup" aria-label={t('额度','Quota')}>
                <label><input type="radio" name={id+'q'} checked={!share} disabled={locked} onChange={()=>setShare(false)}/>{t('另一个账号，额度独立','Separate account with independent quota')}</label>
                <label><input type="radio" name={id+'q'} checked={share} disabled={locked} onChange={()=>setShare(true)}/>{t('同一账号的另一把密钥，共用额度','Another key for the same account (shared quota)')}</label>
              </div>}
            </div>}
          {!props.subscriptions&&loaded!.unavailable.length?<p className="sfl-acc-note">{en
            ?`Cannot add another: ${loaded!.unavailable.map(u=>`${trPlan(u.displayName)} (${trPlan(u.reason)})`).join(', ')}`
            :`不能再加：${loaded!.unavailable.map(u=>`${u.displayName}（${u.reason}）`).join('、')}`}</p>:null}
        </>}
        <div className="sfa-status sfl-acc-status" data-sfl="acc-status" data-tone={statusTone} role="status" aria-live="polite">
          {step.kind==='busy'?tr(step.what):step.kind==='done'?tr(step.text):step.kind==='fail'?<span className="sfl-acc-err" data-sfl="acc-error">{tr(step.text)}</span>:null}
        </div>
        <footer className="sfl-acc-foot">
          {finished?<button ref={doneBtnRef} type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-done" onClick={onClose}>{t('完成','Done')}</button>:<>
            <button type="button" className="sfl-acc-btn" data-sfl="acc-cancel" disabled={busy} onClick={onClose}>{failure?.added||retry==='unset'?t('关闭','Close'):t('取消','Cancel')}</button>
            {failure&&done.current.plan&&retry!=='all'&&retry!=='unset'&&<button type="button" className="sfl-acc-btn" data-sfl="acc-discard"
              onClick={()=>void once(()=>remove(failure.added===true))}>{failure.added?t('撤销这次添加','Undo add'):t('删除这个账号','Delete this account')}</button>}
            {partial?<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl={'acc-retry-'+partial} onClick={()=>void submit()}>
              {({unset:t('只重试删密钥','Retry delete key'),key:t('只重试密钥','Retry key'),flash:t('只重试接入','Retry connect')})[partial]}</button>
              :<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-submit" disabled={busy||!plan} onClick={()=>void submit()}>
                {retry==='all'?t('重试','Retry'):t('添加','Add')}</button>}
          </>}
        </footer>
      </div>
    </div>
  )
}

/** Mount point for the form. The newest host on screen receives openAddAccount. */
export function AccountDialogHost(props:Partial<Pick<FormProps,'api'|'onChanged'|'subscriptions'>>={}):JSX.Element|null {
  useLocale()
  const [open,setOpen]=useState<{route?:string}>()
  // Whatever opened the form gets focus back when it closes, so keyboard users land where they started.
  const opener=useRef<HTMLElement|null>(null)
  useEffect(()=>{
    const host=(route?:string)=>{
      if(!(props.api??api))return false
      const active=document.activeElement
      opener.current=active instanceof HTMLElement&&active!==document.body?active:null
      setOpen(route===undefined?{}:{route})
      return true
    }
    hosts.push(host)
    return ()=>{const i=hosts.lastIndexOf(host);if(i>=0)hosts.splice(i,1)}
  },[props.api])
  const close=useCallback(()=>{
    setOpen(undefined)
    const back=opener.current;opener.current=null
    if(back)queueMicrotask(()=>{if(back.isConnected)back.focus({preventScroll:true})})
  },[])
  const using=props.api??api
  if(!open||!using)return null
  return createPortal(<div className="sfl sfl-acc"><AddAccountDialog api={using} {...open.route?{route:open.route}:{}} onClose={close} subscriptions={props.subscriptions===true} {...props.onChanged?{onChanged:props.onChanged}:{}}/></div>,document.body)
}

export function AccountsFooter():JSX.Element {
  useLocale()
  return (
    <div className="sfl sfl-acc sfl-acc-footer">
      <button type="button" className="sfl-acc-link" data-sfl="add-account-footer" onClick={()=>openAddAccount()}>{t('加账号，只贴密钥','Add account (API key only)')}</button>
      <AccountDialogHost/>
    </div>
  )
}

export function AccountCardButton(props:{provider:{provider:string;displayName?:string};configured:boolean}):JSX.Element|null {
  useLocale()
  // An account added this way ends in a number; its first card already offers the same action.
  if(!props.configured||/-\d+$/.test(props.provider.provider))return null
  const label=trPlan(props.provider.displayName||props.provider.provider)
  return (
    <div className="sfl sfl-acc sfl-acc-card">
      <button type="button" className="sfl-acc-btn" data-sfl="add-account-card" data-sfl-provider={props.provider.provider}
        aria-label={t(`给 ${label} 再加一个账号`,`Add another account for ${label}`)}
        onClick={()=>openAddAccount(props.provider.provider)}>{t('再加一个账号','Add another account')}</button>
    </div>
  )
}

/** The Smart Flash Host answers only through a live session; the account commands ignore which one. */
async function hostRequest(ctx:Context,command:unknown):Promise<unknown> {
  const list=(ctx.sessions as unknown as {list?:{getSnapshot():{ids?:readonly unknown[]}}}|undefined)?.list?.getSnapshot().ids??[]
  for(const id of list.slice(0,8)){
    try{return await request(ctx,String(id),command)}
    catch(e){
      const text=String((e as {code?:unknown})?.code??'')+' '+(e instanceof Error?e.message:String(e))
      if(!/session-unavailable|not open in the host|valid sessionId/i.test(text))throw e
    }
  }
  throw Error('NO_OPEN_SESSION')
}

/** Separate plugin so the Smart Flash client keeps working where these Remote namespaces are absent. */
export const accountsPlugin={
  name:'smart-flash-accounts',
  inject:['slots','remote','sessions','remote.settings','remote.credentials','remote.llm'],
  apply(ctx:Context):void {
    api={remotes:ctx.remote as unknown as AccountRemotes,host:command=>hostRequest(ctx,command)}
    ctx.effect(()=>()=>{api=undefined},'smart-flash-accounts: api')
    ctx.slots.inject('settings.models.footer',()=>ctx.slots.register({
      name:'settings.models.footer',id:'sf-accounts-footer',order:10,inject:()=>({}),
    },AccountsFooter))
    ctx.slots.inject('settings.models.provider-card',()=>ctx.slots.register({
      name:'settings.models.provider-card',key:PI_AI_NS,
    },AccountCardButton))
  },
}
