// DSH stores inference keys. Usage management keys have a separate owner-only command.
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type JSX} from 'react'
import {createPortal} from 'react-dom'
import type {Context} from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import {QuotaProbeButton,type ProbeProvider} from './client-quota-probe.tsx'
import {request} from '../src/client/remote.ts'
import {JOIN_REQUIRED} from './contracts.ts'
import {
  PI_AI_NS,keyProblem,subscriptionOf,suggestName,
  type AccountPlan,type CatalogModel,
} from './account-plan.ts'
import {newAccountStepOf} from './profiles/builtin.ts'
import {t,useLocale} from './client-i18n.ts'
import {CustomFields,EntryChoices,customChoice,emptyDraft,fromPlan,type Entry} from './client-account-entry.tsx'
import {SavedAccounts,canReuse,reusableCopy,savedAccounts} from './client-account-saved.tsx'
import {accountRemoved,addKeyIfOwned,checkAddedProfile,clearUnusedKey,linkFirstAccount,removeAddedProfile} from './account-storage.ts'
import {openDshModelSettings} from './client-open-settings.ts'
import {providerLabel} from './client-providers.ts'
import {
  AddAccountFields,AddAccountFooter,checkResult,correctKey,rejectedAccount,type RejectedAccount,type AccountCheck,
  armFocusHandoff,errText,filterAccountSources,focusFallback,handleDialogKeyDown,loadAccounts,
  linkFailedStep,presetAccount,shorten,trPlan,unfinishedStep,writeAccountConfig,
  type AccountRemotes,type AccountsApi,type FormProps,type InputEnterEvent,type Loaded,type Retry,type Step,
} from './client-accounts-parts.tsx'

export type {AccountRemotes,AccountsApi}

// The Models page declares these two seats (its slot-contract.ts); that package is not a dependency
// here, so the declaration is repeated with only the fields this file reads.
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'settings.models.provider-card':{kind:'keyed';scope:'root';owner:{provider:{provider:string;displayName:string};configured:boolean;keyConfigured:boolean}}
    'settings.models.footer':{kind:'list';scope:'root';owner:{children?:never}}
  }
}

let api:AccountsApi|undefined
/** Routes written whose key or Smart Flash step did not finish, so reopening resumes them. Never holds a key. */
type Unfinished={plan:AccountPlan;key:boolean;flash:boolean;share:boolean;source:string;custom?:boolean;bound?:string;verifyOnly?:boolean}
const unfinished=new Map<string,Unfinished>()
// A second chat can mount a new form while the first one is still saving.
const writing=new WeakMap<AccountsApi,Promise<void>>()
const hosts:((route?:string)=>boolean)[]=[]

/** Open the form, optionally on one provider. False when no form host is on screen or DSH offers no way to write. */
export const openAddAccount=(route?:string):boolean=>hosts.at(-1)?.(route)??false

export function AddAccountDialog(props:FormProps&{onClose:()=>void}):JSX.Element {
  useLocale()
  const {api:a,onClose,onChanged}=props
  const id=useId()
  const [data,setData]=useState<Loaded|{error:true}>()
  const [route,setRoute]=useState(props.route??'')
  const [search,setSearch]=useState('')
  const [entry,setEntry]=useState<Entry>('new'),[custom,setCustom]=useState(emptyDraft)
  const [linking,setLinking]=useState(false),[picked,setPicked]=useState<string>()
  const beforeSearch=useRef(''),choices=useRef(new Map<string,{flash:boolean;share:boolean}>())
  const chooseMode=props.subscriptions&&!props.route
  const [offer,setOffer]=useState<RejectedAccount>()
  const [missingRequested,setMissingRequested]=useState<string>()
  const [name,setName]=useState('');const [named,setNamed]=useState(false)
  const [catalog,setCatalog]=useState<{route:string;models:CatalogModel[]|null;taken?:string[];error?:string}>()
  const [flash,setFlash]=useState(true);const [share,setShare]=useState(false)
  const [step,setStep]=useState<Step>({kind:'idle'})
  const [modelsFallback,setModelsFallback]=useState(false)
  const dialogRef=useRef<HTMLDivElement>(null)
  const closeBtnRef=useRef<HTMLButtonElement>(null)
  const doneBtnRef=useRef<HTMLButtonElement>(null)
  const keyRef=useRef<HTMLInputElement>(null)
  // A draft key belongs to the selected provider, including when search selects a different one.
  useLayoutEffect(()=>{if(keyRef.current)keyRef.current.value=''},[route])
  const composingRef=useRef(false)
  // What has already been written, so a retry only repeats the step that failed.
  // `key`: a key DSH took and nothing refused. `stored`: any key is in DSH, a refused one too. `bound`: the Smart Flash
  // row this form added, which taking the account back also removes.
  const done=useRef<{plan?:AccountPlan;key?:boolean;stored?:boolean;bound?:string;checkedEndpoint?:string;removed?:boolean;verifyOnly?:boolean}>({})
  // Set in the same tick as the click: a second click lands before React disables the button.
  const [pending,setPending]=useState(()=>writing.get(a))

  useEffect(()=>{
    let live=true
    if(pending){
      void pending.then(()=>{if(live)setPending(undefined)})
      return ()=>{live=false}
    }
    loadAccounts(a,{includeCatalog:props.subscriptions===true}).then(d=>{if(!live)return;setData(d)
      for(const r of [...unfinished.keys()])if(!d.routes.includes(r))unfinished.delete(r)
      const left=[...unfinished.values()][0]
      if(left){
        if(left.custom){setEntry('custom');setCustom(fromPlan(left.plan))}
        done.current={plan:left.plan,key:left.key,stored:left.key,bound:left.bound,verifyOnly:left.verifyOnly}
        setRoute(left.source);setName(left.plan.displayName);setNamed(true);setFlash(left.flash);setShare(left.share)
        setStep(unfinishedStep(left.plan,left.key))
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
      const declined=chooseMode&&!props.view?.endpointsLocked?rejectedAccount.latest(a,d.sources,props.view):undefined
      if(declined){
        setRoute(declined.plan.route);setOffer(declined);return
      }
      if(chooseMode&&!props.view?.endpointsLocked&&savedAccounts(d,props.view).some(r=>canReuse(r.item)))setEntry('saved')
      // In ⚡ the form starts on a provider that has no account yet: a second one of the same has its own button.
      setRoute(r=>d.sources.some(s=>s.route===r)?r:(props.subscriptions&&d.sources.find(s=>s.subscription&&s.first)||d.sources.find(s=>s.subscription)||d.sources[0])?.route??'')
    },()=>{if(live)setData({error:true})})
    return ()=>{live=false}
  },[a,props.route,pending])
  const loaded=data&&'rows' in data?data:undefined
  const saved=loaded&&chooseMode?savedAccounts(loaded,props.view):[]
  const choice=loaded&&entry==='custom'?customChoice(custom,loaded):undefined
  const source=entry==='new'?loaded?.sources.find(s=>s.route===route):undefined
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
    const onKey=(e:KeyboardEvent)=>handleDialogKeyDown(e,dialogRef.current,composingRef.current,step.kind==='busy'||linking,onClose)
    window.addEventListener('keydown',onKey,true)
    return ()=>window.removeEventListener('keydown',onKey,true)
  },[onClose,step.kind,linking])
  useEffect(()=>{
    if(step.kind==='done'){
      doneBtnRef.current?.focus({preventScroll:true})
      doneBtnRef.current?.scrollIntoView?.({block:'nearest'})
    }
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
  const preset=source&&loaded&&suggestion&&ready
    ?presetAccount(source,name,suggestion.route,loaded,catalog?.route===source.route?catalog:undefined):undefined
  const repair=source&&offer?.plan.route===route&&!done.current.plan?offer:undefined
  const plan=done.current.plan??(choice?choice.plan:repair?.plan??preset?.plan),planError=preset?.error
  const subscription=plan?.subscription,alsoDo=newAccountStepOf(source?.subscription??'')

  async function once(run:()=>Promise<void>):Promise<void> {
    if(writing.has(a))return
    const saved=Promise.withResolvers<void>()
    writing.set(a,saved.promise)
    try{await run()}finally{writing.delete(a);saved.resolve()}
  }
  const failure=step.kind==='fail'?step:undefined,retry=failure?.retry
  const partial=retry&&retry!=='all'?retry:undefined
  const submit=()=>once(()=>retry==='unset'||retry==='remove'?remove(failure?.added===true):add(retry))

  async function add(retry?:Retry):Promise<void> {
    const keyInput=keyRef.current
    const p=retry&&retry!=='all'?done.current.plan:plan
    if(!p)return
    const draft=keyInput?.value??''
    if(!done.current.key){
      const problem=keyProblem(draft,p.keyPlan??p.subscription??p.route)
      if(problem){setStep({kind:'fail',text:()=>trPlan(problem),...retry?{retry}:{}});keyInput?.focus();return}
    }
    if(repair){
      setStep({kind:'busy',text:()=>t('正在核对原账号…','Checking the original account…')})
      const result=await correctKey(a,repair,draft.trim())
      if(keyInput)keyInput.value=''
      setStep(result);onChanged?.();return
    }
    if(!retry||retry==='all'){
      setStep({kind:'busy',text:()=>t('正在保存账号…','Saving account…')})
      try{await writeAccountConfig(a,p);done.current={plan:p};unfinished.set(p.route,{plan:p,key:false,flash:!!p.subscription&&flash,share,source:route,custom:entry==='custom'})}
      catch(e){
        const conflict=(e as {code?:string}).code==='settings/conflict'
        if(e instanceof Error&&e.message==='ACCOUNT_KEY_IN_USE'){
          setStep({kind:'fail',text:()=>t('DSH 已有这把密钥。请到「设置 → 模型」核对已有账号，原密钥已保留。','DSH already has a key for this name. Check the account under Settings → Models. The key was left unchanged.')})
          return
        }
        // A conflict leaves nothing written: reload so the next try plans against the new state.
        if(conflict)loadAccounts(a,{includeCatalog:props.subscriptions===true}).then(d=>setData(d),()=>{})
        setStep({kind:'fail',retry:'all',text:()=>conflict?t('设置刚被别处改过，没有保存。请重试。','Settings changed elsewhere; nothing was saved. Try again.'):t('没有保存，账号还没加上。请重试；还不行就重启 DSH 再加。','Could not save the account. Try again, or restart DSH and retry.')})
        return
      }
    }
    if(!done.current.key){
      setStep({kind:'busy',text:()=>t('正在保存密钥…','Saving API key…')})
      let stored=false
      try{await addKeyIfOwned(a,p,draft.trim(),!!done.current.stored);stored=true}catch{stored=false}
      if(!stored&&await accountRemoved(a,p)){
        unfinished.delete(p.route);rejectedAccount.forget(a,p);if(keyInput)keyInput.value=''
        setStep({kind:'done',tone:'warn',text:()=>t(`「${p.displayName}」已在别处删除。这次没有保存密钥，请重新添加账号。`,`"${p.displayName}" was deleted elsewhere. The key was not saved. Add the account again.`)})
        onChanged?.();return
      }
      // Do not expose a credential diagnostic: it could quote input.
      if(!stored){setStep({kind:'fail',retry:'key',text:()=>t(`「${p.displayName}」已加上，但密钥没存上。请点「只重试密钥」。`,`"${p.displayName}" was added, but the API key could not be saved. Click "Retry key".`)});return}
      done.current.key=done.current.stored=true
      const left=unfinished.get(p.route);if(left)left.key=true
      if(keyInput)keyInput.value=''
    }
    if(p.subscription&&flash){
      setStep({kind:'busy',text:()=>t('正在接入 Smart Flash…','Connecting to Smart Flash…')})
      let bound:AccountCheck|undefined
      // After an uncertain write, retry only verification. The other window may have removed the link.
      let verifyOnly=!!done.current.verifyOnly
      try{
        if(p.first&&p.optIn&&!done.current.bound&&!verifyOnly){
          const joined=await linkFirstAccount(a,p)
          verifyOnly=joined.existing
          if(joined.id){
            done.current.bound=joined.id
            const left=unfinished.get(p.route);if(left)left.bound=joined.id
          }
        }
        const expectedEndpoint=done.current.checkedEndpoint??done.current.bound
        bound=await a.host({kind:'bindAccount',route:p.subscription,ref:p.route,label:p.displayName,source:route,share,
          ...expectedEndpoint?{expectedEndpoint}:verifyOnly?{preserveDisabled:true}:{}}) as typeof bound
      }
      // Smart Flash uses a first account by itself: without an open conversation only the check of its key is missing.
      catch(e){if(!p.first||p.optIn||(e as Error)?.message!=='NO_OPEN_SESSION'){
        const cause=(e as Error)?.message
        if(cause==='ACCOUNT_LINK_CHANGED'){
          unfinished.delete(p.route);rejectedAccount.forget(a,p)
          setStep({kind:'done',tone:'warn',text:()=>t('账号已存入 DSH。','Account saved in DSH. ')+errText(cause)})
          onChanged?.()
          return
        }
        // These are explicit refusals before saving the link. A later refusal cannot clear a previous timeout.
        if(verifyOnly||(cause!=='NO_OPEN_SESSION'&&cause!==JOIN_REQUIRED)){
          done.current.verifyOnly=true
          const left=unfinished.get(p.route);if(left)left.verifyOnly=true
        }
        setStep(linkFailedStep(p,e));return}}
      unfinished.delete(p.route)
      if(bound?.endpointId)done.current.checkedEndpoint=bound.endpointId
      // 第一个核心账号用的是原来就有的那一行，撤销时不删它；非核心 opt-in 账号新建了一行，撤销时删掉。
      if(bound?.endpointId&&!verifyOnly&&(!p.first||p.optIn))done.current.bound=bound.endpointId
      const result=checkResult(p,bound)
      if(result.kind==='fail'&&result.added){
        done.current.key=false
        if(bound?.endpointId)rejectedAccount.set(a,{plan:p,endpointId:bound.endpointId,source:route,share})
      }else rejectedAccount.forget(a,p)
      setStep(result)
    }else{unfinished.delete(p.route);setStep({kind:'done',tone:'ok',text:()=>entry==='custom'?
      t('已保存到 DSH。未发送对话，未加入 Smart Flash 选路。','Saved in DSH. No chat sent. Smart Flash routing stays off.'):t(`已加上「${p.displayName}」。`,`Added "${p.displayName}".`)
      +(props.subscriptions&&!p.subscription&&reusableCopy(p)?t('要让 Smart Flash 使用，请重新打开「加账号」，在「已有账号」里接入。',' To use it in Smart Flash, reopen Add account and link it under Saved.')
      :props.subscriptions&&!p.subscription?t('Smart Flash 不会用它发消息。',' Smart Flash does not send messages with it.'):'')})}
    onChanged?.()
  }

  /** Take back a half-added account: its Smart Flash row if it has one, the route with a fenced write, then its key.
   * Any one can be refused alone; what is already gone is not done again. */
  async function remove(undo=false):Promise<void> {
    const p=done.current.plan
    if(!p)return
    const added=undo?{added:true as const}:{}
    rejectedAccount.forget(a,p)
    unfinished.delete(p.route)
    if(keyRef.current)keyRef.current.value=''
    setStep({kind:'busy',text:()=>undo?t('正在撤销…','Undoing…'):t('正在删除…','Deleting…')})
    if(!done.current.removed&&await accountRemoved(a,p))done.current.removed=true
    if(done.current.bound)try{
      if(!done.current.removed)await checkAddedProfile(a,p)
      await a.host({kind:'changePlan',change:{remove:[done.current.bound],seen:[p.route]}})
      delete done.current.bound;delete done.current.checkedEndpoint
      onChanged?.()
    }catch{
      setStep({kind:'fail',retry:'remove',...added,text:()=>t(`没能撤销，「${p.displayName}」还在。请再点一次；还不行就在账号卡里点「删除这个账号」。`,`Could not undo; "${p.displayName}" is still present. Try again, or click "Delete this account" on its card.`)})
      return
    }
    if(!done.current.removed)try{
      await removeAddedProfile(a,p)
      unfinished.delete(p.route);done.current.removed=true
      onChanged?.()
    }catch(e){
      const conflict=(e as {code?:string}).code==='settings/conflict'
      setStep({kind:'fail',retry:'remove',...added,text:()=>conflict?t('设置刚被别处改过，没有删除。请重试。','Settings changed elsewhere; nothing was deleted. Try again.')
        :t(`没能删除「${p.displayName}」。请再点一次；还不行就到「设置 → 模型」删除。`,`Could not delete "${p.displayName}". Try again, or remove it in Settings → Models.`)})
      return
    }
    if(done.current.stored){
      let gone=false
      try{await clearUnusedKey(a,p);gone=true}catch{gone=false}
      if(!gone){setStep({kind:'fail',retry:'unset',text:()=>t(`「${p.displayName}」已删除，但密钥还在 DSH 里。请点「只重试删密钥」。`,`"${p.displayName}" was deleted, but its API key remains in DSH. Click "Retry delete key".`)});return}
    }
    done.current={}
    setStep({kind:'done',tone:'ok',text:()=>undo?t(`已撤销，「${p.displayName}」没有加上，密钥也删了。`,`Undone. "${p.displayName}" was not added and its API key was removed.`):t(`已删除「${p.displayName}」。`,`Deleted "${p.displayName}".`)})
  }

  function reset(){
    if(keyRef.current)keyRef.current.value=''
    setStep({kind:'idle'});setModelsFallback(false)
  }
  function selectRoute(next:string){
    if(route)choices.current.set(route,{flash,share})
    const savedChoice=choices.current.get(next)
    reset();setRoute(next);setMissingRequested(undefined);setNamed(false)
    if(chooseMode&&!props.view?.endpointsLocked)setOffer(rejectedAccount.get(a,next))
    setFlash(savedChoice?.flash??true);setShare(savedChoice?.share??false)
  }
  const busy=step.kind==='busy'||linking,finished=step.kind==='done',locked=busy||finished||!!done.current.plan
  const nameInvalid=!source?.first&&!done.current.plan&&!!preset?.nameInvalid
  const keyInvalid=step.kind==='fail'&&(!retry||retry==='key'),statusTone=step.kind==='done'?step.tone:step.kind==='fail'?'bad':step.kind==='busy'?'busy':undefined
  const onInputEnter=(e:InputEnterEvent)=>{
    if(e.key!=='Enter'||composingRef.current||e.nativeEvent.isComposing||e.keyCode===229)return
    if(busy||finished)return
    e.preventDefault();e.stopPropagation()
    if(plan||retry==='key'||retry==='flash')void submit()
  }
  const openModels=async(doc:Document)=>{
    if(busy)return
    setModelsFallback(false)
    const opened=await openDshModelSettings(doc,{page:'models'}).catch(()=>false)
    if(opened)onClose()
    else setModelsFallback(true)
  }
  return (
    <div className="sfl-acc-scrim" onMouseDown={e=>{if(e.target===e.currentTarget&&!busy)onClose()}}>
      <div ref={dialogRef} tabIndex={-1} className="sfl-acc-dialog" data-sfl="add-account-dialog" role="dialog" aria-modal="true" aria-labelledby={id+'t'}
        onCompositionStart={()=>{composingRef.current=true}}
        onCompositionEnd={()=>{composingRef.current=false}}>
        <header className="sfl-acc-head">
          <h2 id={id+'t'}>{repair?t('更正密钥','Correct key'):source&&!source.first?t('再加一个账号','Add another account'):t('加账号','Add account')}</h2>
          <button ref={closeBtnRef} type="button" className="sfl-acc-x" data-sfl="acc-close" aria-label={t('关闭','Close')} disabled={busy} onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          </button>
        </header>
        {!data?<p className="sfl-acc-sub" role="status">{pending?t('上一个窗口还在保存账号，完成后会自动更新。','Another window is still saving the account. This list will update when it finishes.'):t('正在读取提供商…','Loading providers…')}</p>:'error' in data?<p className="sfl-acc-err" data-sfl="acc-error" role="alert">{t('读不到 DSH 里的提供商。请关掉这个窗口再打开；还不行就重启 DSH。','Could not load providers from DSH. Close and reopen this dialog, or restart DSH.')}</p>
          :<>
          {chooseMode&&<EntryChoices value={entry} saved={saved.length} disabled={locked} onChange={next=>{reset();setEntry(next)}}/>}
          {entry==='saved'?<SavedAccounts api={a} rows={saved} picked={picked} onSelect={setPicked} busy={busy} readOnly={!!props.view?.endpointsLocked} onBusy={setLinking} onChanged={onChanged} onClose={onClose}/>
          :choice?<CustomFields draft={custom} choice={choice} keyRef={keyRef} locked={locked}
            keyLocked={retry==='remove'||retry==='unset'||busy||finished||!!done.current.key||!plan} keyInvalid={keyInvalid} hasKey={!!done.current.key}
            onInputEnter={onInputEnter} onKeyChange={()=>{if(!done.current.plan)setStep({kind:'idle'})}}
            onDraft={next=>{
              if(next.baseURL!==custom.baseURL||next.api!==custom.api||next.keep!==custom.keep)reset()
              setCustom(next)
            }}
            onPreset={next=>{selectRoute(next);setSearch('');setEntry('new')}}/>
          :<AddAccountFields id={id} loaded={loaded!} route={route} search={search} requestedRoute={props.route} subscriptions={props.subscriptions} missingRequested={missingRequested}
            addSeparate={repair?()=>{reset();setOffer(undefined)}:undefined}
            source={source} name={name} nameInvalid={nameInvalid} keyInvalid={keyInvalid} locked={locked} busy={busy} finished={finished}
            hasPlan={!!done.current.plan} hasKey={!!done.current.key} removing={retry==='remove'||retry==='unset'} addedFailed={!!failure?.added} ready={ready} plan={plan} planError={planError}
            subscription={subscription} alsoDo={alsoDo} flash={flash} share={share} keyRef={keyRef}
            onSearchChange={q=>{
              if(!search.trim())beforeSearch.current=route
              setSearch(q)
              const matches=filterAccountSources(loaded!.sources,props.subscriptions,route,q)
              if(!q.trim()&&!route&&loaded!.sources.some(s=>s.route===beforeSearch.current)){
                selectRoute(beforeSearch.current)
              }else if(matches.length&&!matches.some(s=>s.route===route)){
                selectRoute(matches[0]!.route)
              }else if(!matches.length&&q.trim()){
                selectRoute('')
              }
            }}
            onRouteChange={selectRoute}
            onNameChange={next=>{setName(next);setNamed(true)}} onKeyChange={()=>{if(step.kind==='fail'&&!done.current.plan)setStep({kind:'idle'})}}
            onInputEnter={onInputEnter} onFlashChange={setFlash} onShareChange={setShare}
            onOpenModels={props.subscriptions?openModels:undefined} modelsFallback={modelsFallback}/>}</>}
        {entry!=='saved'&&<><div className="sfa-status sfl-acc-status" data-sfl="acc-status" data-tone={statusTone} role="status" aria-live="polite">
          {step.kind==='fail'?<span className="sfl-acc-err" data-sfl="acc-error">{step.text()}</span>:step.kind!=='idle'?step.text():null}
        </div>
        {finished&&done.current.key&&subscription&&<p className="sfl-acc-note" data-sfl="acc-chat-status">{t('本次添加未发送对话。','No chat was sent during setup.')}</p>}
        <AddAccountFooter correcting={!!repair} finished={finished} busy={busy} hasPlan={!!done.current.plan} canSubmit={!!plan} doneBtnRef={doneBtnRef}
          failure={failure} retry={retry} partial={partial} onClose={onClose}
          onDiscard={()=>void once(()=>remove(failure?.added===true))} onSubmit={()=>void submit()}/></>}
      </div>
    </div>
  )
}

/** Mount point for the form. The newest host on screen receives openAddAccount. */
export function AccountDialogHost(props:Partial<Pick<FormProps,'api'|'onChanged'|'subscriptions'|'view'>>={}):JSX.Element|null {
  useLocale()
  const [open,setOpen]=useState<{route?:string}>()
  // Whatever opened the form gets focus back when it closes, so keyboard users land where they started.
  const opener=useRef<HTMLElement|null>(null),owner=useRef<HTMLElement|null>(null)
  const changed=useRef<true|Promise<void>|null>(null),disarm=useRef<(()=>void)|null>(null)
  const cancelHandoff=useCallback(()=>{disarm.current?.();disarm.current=null},[])
  useLayoutEffect(()=>cancelHandoff,[cancelHandoff])
  useEffect(()=>{
    const host=(route?:string)=>{
      if(!(props.api??api))return false
      cancelHandoff();changed.current=null
      const active=document.activeElement
      opener.current=active instanceof HTMLElement&&active!==document.body?active:null
      owner.current=opener.current?.closest<HTMLElement>('.sfl-panel,.sfl-settings')??null
      setOpen(route===undefined?{}:{route})
      return true
    }
    hosts.push(host)
    return ()=>{const i=hosts.lastIndexOf(host);if(i>=0)hosts.splice(i,1)}
  },[props.api,cancelHandoff])
  const notifyChanged=useCallback(()=>{
    const refresh=props.onChanged?.()
    changed.current=refresh?refresh.catch(()=>{}):true
  },[props.onChanged])
  const close=useCallback(()=>{
    setOpen(undefined)
    const back=opener.current,root=owner.current,didChange=changed.current
    opener.current=owner.current=null;changed.current=null;cancelHandoff()
    let live=true
    disarm.current=()=>{live=false}
    queueMicrotask(()=>{
      if(!live)return
      disarm.current=null
      if(!back?.isConnected){if(root?.isConnected)focusFallback(root);return}
      back.focus({preventScroll:true})
      const doc=root?.ownerDocument
      if(!didChange||!root?.isConnected||!doc||doc.activeElement!==back)return
      disarm.current=armFocusHandoff(back,root,didChange,stop=>{if(disarm.current===stop)disarm.current=null})
    })
  },[cancelHandoff])
  const using=props.api??api
  if(!open||!using)return null
  return createPortal(<div className="sfl sfl-acc"><AddAccountDialog api={using} view={props.view} {...open.route?{route:open.route}:{}} onClose={close} subscriptions={props.subscriptions===true} onChanged={notifyChanged}/></div>,document.body)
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

export function AccountCardButton(props:{provider:{provider:string;displayName?:string};configured:boolean;keyConfigured?:boolean}):JSX.Element|null {
  useLocale()
  if(!props.configured)return null
  const label=providerLabel(props.provider.provider,props.provider.displayName||props.provider.provider)
  const probe=props.keyConfigured&&api&&<SavedQuotaProbe providerRef={props.provider.provider} accountName={label}/>
  if(/-\d+$/.test(props.provider.provider))return probe?<div className="sfl sfl-acc">{probe}</div>:null
  return (
    <div className="sfl sfl-acc sfl-acc-card">
      {probe}
      <button type="button" className="sfl-acc-btn" data-sfl="add-account-card" data-sfl-provider={props.provider.provider}
        aria-label={t(`给 ${label} 再加一个账号`,`Add another account for ${label}`)}
        onClick={()=>openAddAccount(props.provider.provider)}>{t('再加一个账号','Add another account')}</button>
    </div>
  )
}
export const SavedQuotaProbe=(props:ProbeProvider)=>api?<QuotaProbeButton {...props} api={api}/>:null
const GLOBAL_ACCOUNT_COMMANDS:ReadonlySet<string>=new Set(['accountCatalog','bindAccount','changePlan','testQuotaRead','cancelQuotaRead','setQuotaCredential'])
const isSessionUnavailable=(e:unknown):boolean=>{
  const text=String((e as {code?:unknown})?.code??'')+' '+(e instanceof Error?e.message:String(e))
  return /session-unavailable|not open in the host|valid sessionId/i.test(text)
}

/** Quota checks always use the global channel. Other account actions try live sessions first. */
export async function hostRequest(ctx:Context,command:unknown):Promise<unknown> {
  const kind=command&&typeof command==='object'&&'kind' in command?String(command.kind):''
  const list=kind==='testQuotaRead'||kind==='cancelQuotaRead'||kind==='setQuotaCredential'?[]:(ctx.sessions as unknown as {list?:{getSnapshot():{ids?:readonly unknown[]}}}|undefined)?.list?.getSnapshot().ids??[]
  for(const id of list.slice(0,8)){
    try{return await request(ctx,String(id),command)}
    catch(e){if(!isSessionUnavailable(e))throw e}
  }
  if(GLOBAL_ACCOUNT_COMMANDS.has(kind)){
    try{return await request(ctx,'',command)}
    catch(e){if(!isSessionUnavailable(e))throw e}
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
