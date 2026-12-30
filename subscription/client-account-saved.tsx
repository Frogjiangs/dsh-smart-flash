import {useEffect,useRef,useState,type JSX} from 'react'
import {ACCOUNT_CHANGED,observedAccount} from './account-edit.ts'
import type {LiveView} from './contracts.ts'
import {readKeyStates,stillConfigured,type AccountsApi,type Loaded} from './account-storage.ts'
import {discoverChannels,isOfficialBalanceRoute,isReusableDiscovered,linkSelection} from './channels.ts'
import type {DiscoveredChannel} from './quota-dto.ts'
import type {AccountPlan,AccountSource} from './account-plan.ts'
import type {FormProps} from './client-accounts-parts.tsx'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {isEn,t} from './client-i18n.ts'
import {labelProblem,providerLabel,refOk} from './client-providers.ts'
import {hideSecrets} from './secret-shape.ts'
import {PlanGuideDetails} from './client-plan-guide.tsx'
import {EditionNotice} from './client-account-entry.tsx'
import {sharedEdition} from './setup-address.ts'

export type SavedRow={source:AccountSource;item:DiscoveredChannel}

// Discovery is authoritative for route eligibility. The list from DSH supplies the identity, never a new destination.
export function savedAccounts(data:Loaded,view:FormProps['view']):SavedRow[]{
  const rows=new Map(view?.discovered?.map(d=>[d.providerId,d]))
  return data.sources.flatMap(source=>{
    if(source.first||!refOk(source.route))return []
    const item=rows.get(source.route)
    if(!item?.route||isOfficialBalanceRoute(item.route))return []
    const product=getCatalogProfile(item.route)
    if(item.billing!=='subscription'&&!product?.overageConsent)return []
    return [{source,item}]
  }).sort((a,b)=>Number(!canReuse(a.item))-Number(!canReuse(b.item)))
}

export const canReuse=isReusableDiscovered

/** A successful copy in DSH does not mean the copied models qualify for linking. */
export function reusableCopy(plan:AccountPlan):boolean{
  if(!plan.keyPlan)return false
  const [item]=discoverChannels({[plan.route]:plan.profile})
  return item?.route===plan.keyPlan&&canReuse(item)
}

type Props={
  picked?:string;onSelect:(id:string)=>void
  api:AccountsApi;rows:SavedRow[];busy:boolean;readOnly:boolean;onBusy:(value:boolean)=>void;onChanged:FormProps['onChanged'];onClose:()=>void
}
type Result={kind:'linked';id:string;ref:string;observed:string;label:string;consent:boolean;manual:boolean}|{kind:'failed'|'undone'|'disabled'|'stale'|'already'|'unknown'|'undoChanged'|'undoUnknown'}

export function SavedAccounts({api,rows,picked,onSelect,busy,readOnly,onBusy,onChanged,onClose}:Props):JSX.Element{
  const locked=busy||readOnly
  const selected=picked??rows[0]?.source.route??''
  useEffect(()=>{if(picked===undefined&&selected)onSelect(selected)},[picked,selected,onSelect])
  const [keys,setKeys]=useState<Map<string,boolean>>()
  const [result,setResult]=useState<Result>()
  const working=useRef(false),active=rows.find(r=>r.source.route===selected)
  const linked=result?.kind==='linked'?result:undefined
  const finished=!!result&&result.kind!=='failed'
  const undoError=result?.kind==='undoChanged'||result?.kind==='undoUnknown'
  const item=active?.item,ref=active?.source.profile.apiKeyEnv
  const key=typeof ref==='string'?keys?.get(ref):undefined
  const ready=!!active&&key===true&&canReuse(active.item)&&!locked
  const product=getCatalogProfile(item?.route??'')
  const edition=sharedEdition(product)
  const manual=!!product&&!!item?.model&&!product.flash1214Ids.includes(item.model)
  const pickModel=t('请在「管理线路和账号」勾选要用的模型，再从对话的模型菜单手动选择。','Enable a model in Manage routes and accounts, then select it in the chat model menu.')
  const label=(r:SavedRow)=>labelProblem(r.source.displayName)?r.source.route:providerLabel(r.source.route,r.source.displayName)
  const done=useRef<HTMLButtonElement>(null)
  useEffect(()=>{if(finished&&!busy)done.current?.focus()},[finished,busy,result])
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
      if(!await stillConfigured(api,source)){setResult({kind:'stale'});return}
      const response=await api.host({kind:'changePlan',change:linkSelection(d)}) as LiveView|undefined
      const added=response?.linkedAccount
      const row=response?.endpointPlan?.endpoints?.find(e=>e.id===added?.id&&e.providerRef===d.providerId&&e.route===d.route)
      const observed=row&&added&&response?.editEpochs?.[row.id]===added.generation
        ?observedAccount({kind:'changePlan',change:{remove:[row.id],seen:[d.providerId]}},response):undefined
      setResult(row&&observed&&observed!=='?'?{kind:'linked',id:row.id,ref:d.providerId,observed,label:label(active),consent:!!product?.overageConsent,manual}:{kind:'unknown'})
      onChanged?.()
    }catch(error){
      const message=error instanceof Error?error.message:''
      setResult({kind:message.includes('这个提供商已经在用')?'already':message.includes(ACCOUNT_CHANGED)?'stale':'failed'})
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
    :!canReuse(item)?t('这份配置暂时不能用于对话。请在「管理线路和账号」查看原因。','This configuration cannot be used for chat. Check Manage routes & accounts for details.')
    :!keys?t('正在核对密钥状态…','Checking key status…')
    :key!==true?t('未确认有可用的密钥，请在 DSH「设置 → 模型」核对。','No saved key confirmed. Check DSH Settings → Models.')
    :product?.overageConsent?t('接入后仍需逐账号确认付款条件，确认前不会用它发消息。','Confirm the billing terms for this account after linking. Chat stays off until you do.')
    :t('加入后，Smart Flash 可以在 DSH 和已连接的工具中选择这个账号。','Smart Flash can select this account for DSH and connected tools.')
  return <>
    {!finished&&<>
      <label className="sfl-acc-field"><span>{t('已在 DSH 配置的账号','Accounts in DSH')}</span>
        <select data-sfl="acc-saved" value={active?selected:''} disabled={locked}
          onChange={e=>{onSelect(e.target.value);setResult(undefined)}}>
          {!active&&<option value="" disabled>{t('请选择账号','Select an account')}</option>}
          {rows.map(r=><option key={r.source.route} value={r.source.route}>{label(r)}{label(r)!==r.source.route?' · '+r.source.route:''}</option>)}
        </select>
      </label>
      {item&&<div className="sfl-acc-summary">
        <b>{edition?t('适用套餐 · ','Eligible plan · '):''}{product?.intro?(isEn()?product.intro.enName:product.intro.zhName):label(active!)}</b>
        <EditionNotice edition={edition}/>
        {product?.credentialKind==='bearer-sk-ss-v1'&&<p className="sfl-warn-text" data-sfl="acc-key-kind-note">
          {t('订阅与按量共用 zenmux.ai/api/v1，只收 sk-ss-v1- 开头的订阅密钥，不收 sk-ai-v1- 按量密钥。',
            'Subscription and pay-as-you-go share zenmux.ai/api/v1. Only sk-ss-v1- subscription keys are accepted; sk-ai-v1- pay-as-you-go keys are rejected.')}
        </p>}
        {item.model&&<div className="sfl-mono">{hideSecrets(item.model)}</div>}
        <p data-sfl="acc-key-state">{key===true?t('使用已保存的密钥，保留原账号设置。','Uses the saved key and keeps the original account settings.'):null}</p>
      </div>}
      <p className="sfl-acc-sub">{reason}</p>
      {manual&&item&&canReuse(item)&&<p className="sfl-acc-sub">{t('这个账号不能用于默认的 Flash 1214。','This account cannot be used for the default Flash 1214. ')}{pickModel}</p>}
      {item?.route&&<PlanGuideDetails route={item.route} model={item.model}/>}
    </>}
    <div className="sfl-acc-status" data-sfl="acc-status" role="status"
      data-tone={busy?'busy':undoError?'bad':result?.kind==='undone'||linked&&!linked.consent?'ok':'warn'}>
      {busy?t('正在保存…','Saving…'):linked?<>{t('已接入「','Linked “')}{linked.label}{t('」。','”. ')}
        {linked.consent?t('请到「管理线路和账号」确认付款条件。','Confirm the billing terms in Manage routes & accounts.'):
          t('还未发送对话。','No chat has been sent.')}{linked.manual&&<> {pickModel}</>}</>
        :result?.kind==='already'?t('其他窗口已经添加了这个账号，这次没有重复添加。','Already linked in another window. Nothing was added here.')
        :result?.kind==='disabled'?t('已关闭这条线路。最后一条线路需要保留，可在「管理线路和账号」重新开启。','Turned off the last line for this provider. You can turn it back on in Manage routes & accounts.')
        :result?.kind==='undone'?t('已撤销接入，DSH 账号和密钥仍保留。','Unlinked. The DSH account and key are unchanged.')
        :result?.kind==='unknown'?t('未能确认接入结果，请到「管理线路和账号」核对。','Could not confirm the result. Check Manage routes & accounts.')
        :result?.kind==='stale'?t('账号已更改，未接入。请重新打开。','This account changed. Reopen the dialog before linking.')
        :result?.kind==='failed'?t('未能接入，请核对账号设置后重试。','Could not link this account. Check the settings and try again.'):null}
      {undoError&&<p role="alert">{result?.kind==='undoChanged'
        ?t('线路已更改，未能撤销。请到「管理线路和账号」核对。','This line changed. Could not undo. Check Manage routes & accounts.')
        :t('未能确认撤销结果，请到「管理线路和账号」核对。','Could not confirm the undo. Check Manage routes & accounts.')}</p>}
    </div>
    <footer className="sfl-acc-foot">
      {linked&&<button type="button" className="sfl-acc-btn" data-sfl="acc-unlink" disabled={locked} onClick={()=>void undo()}>{t('撤销接入','Undo link')}</button>}
      <button ref={done} type="button" className={'sfl-acc-btn'+(finished?' sfl-acc-primary':'')} data-sfl={finished?'acc-done':'acc-cancel'} disabled={busy} onClick={onClose}>
        {finished?t('完成','Done'):t('取消','Cancel')}</button>
      {!finished&&<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-reuse" disabled={!ready} onClick={()=>void join()}>
        {product?.overageConsent||manual?t('接入账号','Link account'):t('加入选路','Add to routing')}</button>}
    </footer>
  </>
}
