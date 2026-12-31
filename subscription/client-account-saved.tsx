import {useEffect,useLayoutEffect,useRef,useState,type JSX,type MouseEvent} from 'react'
import {ACCOUNT_CHANGED,observedAccount,type AdditionReceipt} from './account-edit.ts'
import type {LiveView} from './contracts.ts'
import {inspectAddition,readKeyStates,sameAddition,stillConfigured,type AccountsApi,type Loaded} from './account-storage.ts'
import {discoverChannels,isOfficialBalanceRoute,isReusableDiscovered,linkSelection} from './channels.ts'
import type {DiscoveredChannel} from './quota-dto.ts'
import type {AccountPlan,AccountSource} from './account-plan.ts'
import {chatSetupNote,type FormProps,type Step} from './client-accounts-parts.tsx'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {catalogSubscriptionPlanOf} from './profiles/builtin.ts'
import {isEn,t,tr} from './client-i18n.ts'
import {REFERENCE_IN_USE,SHARED_MODELS} from './account-references.ts'
import {labelProblem,providerLabel,refOk} from './client-providers.ts'
import {hideSecrets} from './secret-shape.ts'
import {PlanGuideDetails} from './client-plan-guide.tsx'
import {EditionNotice,TeamCopyNotice} from './client-account-entry.tsx'
import {WindowChanged,WindowImpact,changedWindow,undersized} from './client-account-context.tsx'
import {hasTeamId,inspectAddress,sharedEdition,teamCopy,websitePreset} from './setup-address.ts'

export type SavedRow={source:AccountSource;item:DiscoveredChannel;copy?:AccountPlan}

export type AccountConsentTarget={ref:string;receipt:AdditionReceipt}
export type ConsentClick=Pick<MouseEvent<HTMLButtonElement>,'button'|'detail'|'clientX'|'clientY'|'timeStamp'|'currentTarget'>
export type OpenAccountConsent=(target:AccountConsentTarget,click:ConsentClick)=>boolean|'waiting'

export function AccountConsentLink({api,target,checkProfile,open}:{
  api:AccountsApi;target:AccountConsentTarget;checkProfile:()=>Promise<boolean>;open:OpenAccountConsent
}):JSX.Element {
  const [state,setState]=useState<'checking'|'waiting'|'changed'>()
  const current=useRef({open,active:false,checking:false})
  useLayoutEffect(()=>{current.current.open=open},[open])
  useLayoutEffect(()=>{current.current.active=true;return ()=>{current.current.active=false}},[])
  async function jump(e:MouseEvent<HTMLButtonElement>){
    if(current.current.checking)return
    // A native disabled button loses keyboard focus. Guard the request before React renders.
    current.current.checking=true
    const {button,detail,clientX,clientY,timeStamp,currentTarget}=e
    setState('checking')
    let same=false
    try{
      same=await checkProfile()&&await sameAddition(api,{route:target.ref},target.receipt)
    }catch{ /* A failed read cannot establish the account identity. */ }
    if(!current.current.active)return
    const result=same&&current.current.open(target,{button,detail,clientX,clientY,timeStamp,currentTarget})
    if(result==='waiting')current.current.checking=false
    if(result!==true)setState(result==='waiting'?'waiting':'changed')
  }
  return <>{state==='changed'?<p role="status" data-sfl="acc-confirm-changed" className="sfl-acc-note">
    {t('暂时无法核对这次接入的待确认账号。请到「管理线路和账号」查看。','Could not verify the account waiting for confirmation. Check Manage routes and accounts.')}
  </p>:<>
    {state==='waiting'&&<p role="status" className="sfl-acc-note" data-sfl="acc-confirm-waiting">
      {t('面板还没显示最新的账号状态。请稍后重新核对。','The panel hasn’t updated yet. Check again in a moment.')}
    </p>}
    <button type="button" className="sfl-acc-btn" data-sfl="acc-confirm-account" aria-disabled={state==='checking'||undefined}
      aria-busy={state==='checking'||undefined} onKeyDown={e=>{if(e.key==='Enter'&&e.repeat)e.preventDefault()}}
      onClick={e=>void jump(e)}>
      {state==='checking'?t('正在核对…','Checking…'):state==='waiting'?t('重新核对','Check again'):t('去确认','Confirm')}
    </button>
  </>}</>
}

// Discovery is authoritative for route eligibility. The list from DSH supplies the identity, never a new destination.
export function savedAccounts(data:Loaded,view:FormProps['view']):SavedRow[]{
  const rows=new Map(view?.discovered?.map(d=>[d.providerId,d]))
  return data.sources.flatMap(source=>{
    if(source.first||!refOk(source.route))return []
    const item=rows.get(source.route)
    if(!item?.route||isOfficialBalanceRoute(item.route))return []
    const product=getCatalogProfile(item.guideId??item.route)
    if(item.billing==='payg'||(item.billing!=='subscription'&&!product?.overageConsent&&!canReuse(item)))return []
    return [{source,item}]
  }).sort((a,b)=>Number(!canReuse(a.item))-Number(!canReuse(b.item)))
}

export const canReuse=isReusableDiscovered

export function suggestedSaved(rows:SavedRow[]):SavedRow|undefined{
  return rows.find(({item})=>canReuse(item)&&!(hasTeamId(item.providerId)&&
    sharedEdition(getCatalogProfile(item.guideId??item.route??''))==='team'))
}

/** A successful copy in DSH does not mean the copied models qualify for linking. */
export function reusableCopy(plan:AccountPlan):SavedRow|undefined{
  if(!plan.keyPlan||plan.first||plan.subscription||!refOk(plan.route)||teamCopy(plan.route,plan.baseURL))return
  const [item]=discoverChannels({[plan.route]:plan.profile})
  if(item?.route!==plan.keyPlan||!canReuse(item))return
  return {item,copy:plan,source:{route:plan.route,displayName:plan.displayName,profile:structuredClone(plan.profile)}}
}

/** Discovery decides whether Saved accounts can offer a link. A preset suggestion never grants one. */
function afterDshSave(p:AccountPlan,custom:boolean,sources:readonly AccountSource[]):string{
  if(custom){
    const [item]=discoverChannels({[p.route]:p.profile})
    if(item&&canReuse(item))return t('要接入，请重新打开「加账号」，在「已有账号」中选择它。',
      ' To link it, reopen Add account and choose it under Saved accounts.')
  }
  if(websitePreset(p.baseURL,sources))
    return t('这是网站地址。要用订阅，请重新打开「加账号」，选择「推荐配置」并填写套餐密钥。',
      ' This is a website URL. To use a subscription, reopen Add account, choose Presets and enter your plan key.')
  const at=inspectAddress(p.baseURL)
  if(!at.shared&&at.matches.some(plan=>plan.core||catalogSubscriptionPlanOf(plan.id)?.joinable))
    return t('请在「设置 → 模型」核对协议和模型，再到「已有账号」查看。',' Check the protocol and model in Settings → Models, then look under Saved accounts.')
  return t('可在「设置 → 模型」管理此账号。',' Manage this account in Settings → Models.')
}

export function savedStep(p:AccountPlan,custom:boolean,subscriptions:boolean,sources:readonly AccountSource[]):Step{
  const added=()=>t(`已加上「${p.displayName}」。`,`Added "${p.displayName}".`)
  if(!custom&&!p.first&&!p.subscription&&teamCopy(p.route,p.baseURL))return {kind:'done',tone:'ok',dshOnly:true,
    text:()=>t(`「${p.displayName}」已保存到 DSH，Smart Flash 不会用它发消息。请核对套餐，团队版密钥不能按个人版接入。`,
      `Saved "${p.displayName}" in DSH. Smart Flash will not use it for chats. Check your plan. Never link a Team key as Personal.`)}
  if(!custom&&(!subscriptions||p.subscription))return {kind:'done',tone:'ok',text:added}
  return {kind:'done',tone:'ok',dshOnly:true,text:()=>(custom?
    t('已保存到 DSH。未发送对话，未加入 Smart Flash 选路。','Saved in DSH. No chat sent. Smart Flash routing stays off.')
    :added()+t('Smart Flash 不会用它发消息。',' Smart Flash does not send messages with it.'))+afterDshSave(p,custom,sources)}
}

type Props={
  view?:FormProps['view'];savedNow?:boolean;picked?:string;onSelect:(id:string)=>void
  api:AccountsApi;rows:SavedRow[];busy:boolean;readOnly:boolean;onBusy:(value:boolean)=>void;onChanged:FormProps['onChanged'];onClose:()=>void;onConfirm?:OpenAccountConsent
}
type Result={kind:'linked';id:string;ref:string;observed:string;label:string;consent:boolean;proof:boolean;manual:boolean;short:boolean;mayPay:boolean;effect?:ReturnType<typeof changedWindow>;confirmation?:{receipt:AdditionReceipt;account:SavedRow}}|{kind:'failed'|'undone'|'disabled'|'stale'|'already'|'duplicate'|'unknown'|'undoChanged'|'undoUnknown'}

export function SavedAccounts({api,view,rows,picked,onSelect,busy,readOnly,onBusy,onChanged,onClose,savedNow,onConfirm}:Props):JSX.Element{
  const locked=busy||readOnly
  const fallback=rows[0]&&!canReuse(rows[0].item)?rows[0]:undefined
  const selected=picked??(suggestedSaved(rows)??fallback)?.source.route??''
  useEffect(()=>{if(picked===undefined&&selected)onSelect(selected)},[picked,selected,onSelect])
  const [keys,setKeys]=useState<Map<string,boolean>>()
  const [result,setResult]=useState<Result>()
  const working=useRef(false),active=rows.find(r=>r.source.route===selected)
  const linked=result?.kind==='linked'?result:undefined
  const confirmation=linked?.confirmation
  const directConsent=!locked&&onConfirm&&confirmation
  const finished=!!result&&result.kind!=='failed'
  const undoError=result?.kind==='undoChanged'||result?.kind==='undoUnknown'
  const item=active?.item,ref=active?.source.profile.apiKeyEnv
  const key=typeof ref==='string'?keys?.get(ref):undefined
  const ready=!!active&&key===true&&canReuse(active.item)&&!locked
  const product=getCatalogProfile(item?.guideId??item?.route??'')
  const proof=product?.billingBoundary==='requires-proof'
  const verifyFirst=t('核实仅扣订阅额度后，才会用此账号发消息。','Smart Flash will use this account only after confirming subscription-only billing.')
  const edition=sharedEdition(product)
  const manual=!!product&&!!item?.model&&!product.flash1214Ids.includes(item.model)
  const preview=active&&item?.route?{view,profile:active.source.profile,route:item.guideId??item.route,provider:item.providerId,flash:item.model}:undefined
  const below=!!preview&&undersized(preview)
  const pickModel=t('请在「管理线路和账号」勾选要用的模型，再从对话的模型菜单手动选择。','Enable a model in Manage routes and accounts, then select it in the chat model menu.')
  const label=(r:SavedRow)=>labelProblem(r.source.displayName)?r.source.route:providerLabel(r.source.route,r.source.displayName)
  const done=useRef<HTMLButtonElement>(null)
  useEffect(()=>{if((finished||savedNow)&&!busy)done.current?.focus()},[finished,savedNow,busy,result])
  useEffect(()=>{
    let live=true
    setKeys(undefined)
    if(typeof ref==='string')void readKeyStates(api,[ref]).then(r=>{if(live)setKeys(r)})
    else setKeys(new Map())
    return ()=>{live=false}
  },[api,ref])
  async function join(){
    if(!active||!ready||working.current||finished)return
    working.current=true;onBusy(true);setResult(undefined)
    const {source,item:d}=active
    try{
      if(!await stillConfigured(api,source,active.copy)){setResult({kind:'stale'});return}
      const watch=onConfirm&&product?.overageConsent&&!proof
        ?await inspectAddition(api,{route:d.providerId},true):undefined
      const response=await api.host({kind:'changePlan',change:linkSelection(d)}) as LiveView|undefined
      const added=response?.linkedAccount
      const row=response?.endpointPlan?.endpoints?.find(e=>e.id===added?.id&&e.providerRef===d.providerId&&e.route===d.route)
      const observed=row&&added&&response?.editEpochs?.[row.id]===added.generation
        ?observedAccount({kind:'changePlan',change:{remove:[row.id],seen:[d.providerId]}},response):undefined
      const status=response?.endpoints?.find(e=>e.id===row?.id)?.status
      const short=response?.model?.id===view?.model?.id&&(status?!!status.windowTooSmall:below)
      const mayPay=!!response?.autoMayBill&&!!response.nextAuto&&isOfficialBalanceRoute(response.nextAuto.route)
      const receipt=row&&observed&&watch?.absent&&watch.keyStamp?(await inspectAddition(api,{route:d.providerId}))?.addition:undefined
      const confirmation=receipt&&receipt.id===row?.id&&receipt.observed===observed&&receipt.keyStamp===watch?.keyStamp
        ?{receipt,account:active}:undefined
      setResult(row&&observed&&observed!=='?'?{kind:'linked',id:row.id,ref:d.providerId,observed,label:label(active),consent:!!product?.overageConsent,proof,manual,short,mayPay,effect:changedWindow(view,response),confirmation}:{kind:'unknown'})
      onChanged?.()
    }catch(error){
      const message=error instanceof Error?error.message:''
      setResult({kind:message.includes(REFERENCE_IN_USE)?'duplicate':message.includes('这个提供商已经在用')?'already':message.includes(ACCOUNT_CHANGED)?'stale':'failed'})
    }
    finally{working.current=false;onBusy(false)}
  }
  async function undo(){
    if(!linked||working.current||locked)return
    working.current=true;onBusy(true)
    try{
      const response=await api.host({kind:'changePlan',change:{remove:[linked.id],seen:[linked.ref]},observed:linked.observed}) as LiveView|undefined
      const rows=response?.endpointPlan?.endpoints
      const left=rows?.find(e=>e.providerRef===linked.ref)
      setResult({kind:!Array.isArray(rows)?'undoUnknown':!left?'undone':
        left.id===linked.id&&left.enabled===false?'disabled':'undoChanged'})
      onChanged?.()
    }catch(error){
      setResult({kind:error instanceof Error&&error.message.includes(ACCOUNT_CHANGED)?'undoChanged':'undoUnknown'})
    }
    finally{working.current=false;onBusy(false)}
  }
  const reason=readOnly?t('暂时无法读取线路设置，已保留原账号。','Cannot read route settings. Your accounts are unchanged.')
    :!item?t('账号列表已更改，请重新打开。','The list changed. Reopen this dialog.')
    :item.bound?(item.enabled?t('已在 Smart Flash 中，不需要重复添加。','Already in Smart Flash. No need to add it again.')
      :t('已添加，当前关闭。可在「管理线路和账号」中打开。','Already added and off. Enable it in Manage routes & accounts.'))
    :item.reason===REFERENCE_IN_USE?tr(REFERENCE_IN_USE)
    :!canReuse(item)?t('这份配置暂时不能用于对话。请在「管理线路和账号」查看原因。','This configuration cannot be used for chat. Check Manage routes & accounts for details.')
    :!keys?t('正在核对密钥状态…','Checking key status…')
    :key!==true?t('未确认有可用的密钥，请在 DSH「设置 → 模型」核对。','No saved key confirmed. Check DSH Settings → Models.')
    :product?.overageConsent?t('接入后仍需逐账号确认付款条件，确认前不会用它发消息。','Confirm the billing terms for this account after linking. Chat stays off until you do.')
    :proof?verifyFirst
    :below?undefined:t('加入后，Smart Flash 可以在 DSH 和已连接的工具中选择这个账号。','Smart Flash can select this account for DSH and connected tools.')
  return <>
    {!finished&&<>
      {savedNow?<strong>{active&&label(active)}</strong>:<label className="sfl-acc-field"><span>{t('已在 DSH 配置的账号','Accounts in DSH')}</span>
        <select data-sfl="acc-saved" value={active?selected:''} disabled={locked}
          onChange={e=>{onSelect(e.target.value);setResult(undefined)}}>
          {!active&&<option value="" disabled>{t('请选择账号','Select an account')}</option>}
          {rows.map(r=><option key={r.source.route} value={r.source.route}>{label(r)}{label(r)!==r.source.route?' · '+r.source.route:''}</option>)}
        </select>
      </label>}
      {item&&<div className="sfl-acc-summary">
        <b>{edition?t('适用套餐 · ','Eligible plan · '):''}{product?.intro?(isEn()?product.intro.enName:product.intro.zhName):label(active!)}</b>
        <EditionNotice edition={edition}/>
        <TeamCopyNotice provider={item.providerId} edition={edition}/>
        {product?.credentialKind==='bearer-sk-ss-v1'&&<p className="sfl-warn-text" data-sfl="acc-key-kind-note">
          {t('订阅与按量共用 zenmux.ai/api/v1，只收 sk-ss-v1- 开头的订阅密钥，不收 sk-ai-v1- 按量密钥。',
            'Subscription and pay-as-you-go share zenmux.ai/api/v1. Only sk-ss-v1- subscription keys are accepted; sk-ai-v1- pay-as-you-go keys are rejected.')}
        </p>}
        {item.model&&<div className="sfl-mono">{hideSecrets(item.model)}</div>}
        <p data-sfl="acc-key-state">{key===true?t('使用已保存的密钥，保留原账号设置。','Uses the saved key and keeps the original account settings.'):null}</p>
      </div>}
      {reason&&<p className="sfl-acc-sub">{reason}</p>}
      {item?.sharedCredential&&<p className="sfl-acc-sub" data-sfl="shared-models">{tr(SHARED_MODELS)}</p>}
      {manual&&item&&canReuse(item)&&<p className="sfl-acc-sub">{t('这个账号不能用于默认的 Flash 1214。','This account cannot be used for the default Flash 1214. ')}{pickModel}</p>}
      {preview&&item&&canReuse(item)&&!readOnly&&key===true&&<WindowImpact {...preview}/>}
      {item?.route&&<PlanGuideDetails route={item.guideId??item.route} model={item.model}/>}
    </>}
    <div className="sfl-acc-status" data-sfl="acc-status" role="status"
      data-tone={busy?'busy':undoError?'bad':result?.kind==='undone'||linked&&!linked.consent&&!linked.short?'ok':'warn'}>
      {busy?t('正在保存…','Saving…'):linked?<>{t('已接入「','Linked “')}{linked.label}{t('」。','”. ')}
        {linked.proof?verifyFirst:linked.consent?(directConsent?t('请确认这个账号的付款条件。','Confirm the billing terms for this account.')
          :t('请到「管理线路和账号」确认付款条件。','Confirm the billing terms in Manage routes & accounts.')):null}{linked.manual&&<> {pickModel}</>}</>
        :result?.kind==='duplicate'?tr(REFERENCE_IN_USE)
        :result?.kind==='already'?t('其他窗口已经添加了这个账号，这次没有重复添加。','Already linked in another window. Nothing was added here.')
        :result?.kind==='disabled'?t('已关闭这条线路。最后一条线路需要保留，可在「管理线路和账号」重新开启。','Turned off the last line for this provider. You can turn it back on in Manage routes & accounts.')
        :result?.kind==='undone'?t('已撤销接入，DSH 账号和密钥仍保留。','Unlinked. The DSH account and key are unchanged.')
        :result?.kind==='unknown'?t('未能确认接入结果，请到「管理线路和账号」核对。','Could not confirm the result. Check Manage routes & accounts.')
        :result?.kind==='stale'?t('账号已更改，未接入。请重新打开。','This account changed. Reopen the dialog before linking.')
        :result?.kind==='failed'?t('未能接入，请核对账号设置后重试。','Could not link this account. Check the settings and try again.')
        :savedNow?t('已保存到 DSH。尚未接入 Smart Flash，未发送对话。','Saved in DSH. Not linked to Smart Flash yet. No chat sent.'):null}
      {linked&&<p className="sfl-acc-note" data-sfl="acc-chat-status">{chatSetupNote(!linked.proof&&!linked.consent&&!linked.short)}</p>}
      {linked?.short&&<p className="sfl-warn-text" data-sfl="acc-window-unavailable">
        {t('这个型号的上下文窗口小于 12.8 万 token，智能订阅无法使用。','Smart Subscription cannot use this model with a context window below 128,000 tokens.')}
        {linked.mayPay&&t('当前选路会使用官方余额，会扣费。',' The current route will charge your official balance.')}
      </p>}
      {linked?.effect&&<WindowChanged effect={linked.effect}/>}
      {undoError&&<p role="alert">{result?.kind==='undoChanged'
        ?t('线路已更改，未能撤销。请到「管理线路和账号」核对。','This line changed. Could not undo. Check Manage routes & accounts.')
        :t('未能确认撤销结果，请到「管理线路和账号」核对。','Could not confirm the undo. Check Manage routes & accounts.')}</p>}
    </div>
    <footer className="sfl-acc-foot">
      {!locked&&onConfirm&&linked&&confirmation&&<AccountConsentLink api={api} open={onConfirm}
        target={{ref:linked.ref,receipt:confirmation.receipt}}
        checkProfile={()=>stillConfigured(api,confirmation.account.source,confirmation.account.copy)}/>}
      {linked&&<button type="button" className="sfl-acc-btn" data-sfl="acc-unlink" disabled={locked} onClick={()=>void undo()}>{t('撤销接入','Undo link')}</button>}
      <button ref={done} type="button" className={'sfl-acc-btn'+(finished?' sfl-acc-primary':'')} data-sfl={finished||savedNow?'acc-done':'acc-cancel'} disabled={busy} onClick={onClose}>
        {finished||savedNow?t('完成','Done'):t('取消','Cancel')}</button>
      {!finished&&<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-reuse" disabled={!ready} onClick={()=>void join()}>
        {savedNow||proof||product?.overageConsent||manual?t('接入账号','Link account'):t('加入选路','Add to routing')}</button>}
    </footer>
  </>
}
