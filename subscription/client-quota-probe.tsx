import {useId,useLayoutEffect,useRef,useState,type JSX} from 'react'
import {QuotaKeyEditor} from './client-accounts-quota.tsx'
import {record,savedProviderRow} from './account-plan.ts'
import {t,useLocale,type UiLocale} from './client-i18n.ts'
import {formatQuotaProbeResult,planNoticeKey,PROBE_I18N,type QuotaProbeFormatInput} from './probe-format-i18n.mjs'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'

type Namespace={ns:string;value?:unknown;revision:number}
type Response<T>={ok:true;value:T}|{ok:false}
type DirectoryEntry={provider:string;settingsNs:string;settingsPath?:readonly string[]}
type ProbeApi={
  remotes:{
    settings:{describe():Promise<Response<{namespaces:Namespace[]}>>}
    llm:{listConfigurableProviders():Promise<Response<DirectoryEntry[]>>}
  }
  host(command:unknown):Promise<unknown>
}
export type ProbeProvider={providerRef:string;accountName:string;route?:string;warningShown?:boolean}
type ProbeProps=ProbeProvider&{api:ProbeApi}
type Progress={id:string;sent:boolean}
type State='idle'|'pending'|'cancelled'|'unavailable'|'failed'|QuotaProbeFormatInput

// Read only the saved row identity. The host resolves credentials and the approved meter again.
async function savedRevision(api:ProbeApi,providerRef:string):Promise<number|undefined> {
  const [settings,directory]=await Promise.all([
    api.remotes.settings.describe(),api.remotes.llm.listConfigurableProviders(),
  ])
  if(!settings.ok||!directory.ok)return
  const {row,revision}=savedProviderRow(providerRef,directory.value,settings.value.namespaces)
  if(revision!==undefined&&Number.isSafeInteger(revision)&&revision>=0&&record(row)&&Object.keys(row).length)return revision
}

// The host resolved the route from the saved URL and model, so it outranks the saved name (minus its account number).
const planOf=(route='',providerRef='')=>getCatalogProfile(route)??getCatalogProfile(providerRef.toLowerCase().replace(/-\d+$/,''))

export function QuotaProbeCard({result,lang,accountName,route,warningShown}:{
  result:QuotaProbeFormatInput;lang?:UiLocale;accountName?:string;route?:string;warningShown?:boolean
}):JSX.Element {
  const current=useLocale()
  const plan=planOf(result.adapterId)??planOf(route)
  const formatted=formatQuotaProbeResult({...result,adapterId:plan?.id??result.adapterId,overageWarning:result.overageWarning??plan?.overageWarning,
    accountName:accountName??result.accountName},lang??current)
  const d=PROBE_I18N[formatted.lang]
  const {warning}=formatted
  return <section className="sfl-probe-card" data-sfl="quota-probe-card" aria-label={formatted.title}>
    <div className="sfl-probe-summary">
      <strong>{formatted.statusLabel}</strong>
      <span className="sfl-probe-guard" data-sfl="billing-guard" data-guard={formatted.billingGuard}>
        {formatted.billingGuardLabel}
      </span>
    </div>
    {formatted.accountName&&<div>{d.account}{d.colon}<bdi>{formatted.accountName}</bdi></div>}
    {formatted.model&&<div>{d.model}{d.colon}<bdi>{formatted.model}</bdi></div>}
    {formatted.windows.map((w,i)=><div key={i} data-sfl="quota-probe-window">{w.summary}</div>)}
    {formatted.money&&<div>{formatted.money}</div>}
    {formatted.endpoint&&<div><span className="sfl-probe-label">{d.endpoint}{d.colon}</span><wbr/><bdi>{formatted.endpoint}</bdi></div>}
    {formatted.diagnosticLine&&<div className="sfl-mute">{formatted.diagnosticLine}</div>}
    {!warningShown&&warning&&<div className="sfl-warn-text" data-sfl={warning===d.paidPack?'paid-pack-warning':'plan-warning'}>{warning}</div>}
    <div className="sfl-mute">{formatted.readOnlyNote}</div>
  </section>
}

// Key the entire request lifetime to the saved identity, including a host-side rename.
export function QuotaProbeButton(props:ProbeProps):JSX.Element {
  return <ProbeAction key={JSON.stringify([props.providerRef,props.route,props.accountName])} {...props}/>
}

function ProbeAction({providerRef,accountName,route,api,warningShown}:ProbeProps):JSX.Element {
  const lang=useLocale(),d=PROBE_I18N[lang],id=useId()
  const active=useRef<Progress|null>(null),button=useRef<HTMLButtonElement>(null)
  const [state,setState]=useState<State>('idle')
  const pending=state==='pending'
  const plan=planOf(route,providerRef),notice=planNoticeKey(plan?.overageWarning)
  function cancel(){
    const work=active.current
    active.current=null
    if(work?.sent)void api.host({kind:'cancelQuotaRead',requestId:work.id}).catch(()=>{})
  }
  useLayoutEffect(()=>{setState('idle');return cancel},[api])
  async function run(){
    if(active.current)return
    const work={id:crypto.randomUUID(),sent:false}
    active.current=work
    setState('pending')
    try{
      const revision=await savedRevision(api,providerRef)
      if(active.current!==work)return
      if(revision===undefined){setState('unavailable');return}
      work.sent=true
      const reply=await api.host({kind:'testQuotaRead',providerRef,revision,requestId:work.id})
      if(active.current!==work)return
      if(!reply||typeof reply!=='object'||!('ok' in reply)||typeof reply.ok!=='boolean'||!('billingGuard' in reply)){
        setState('failed');return
      }
      setState('detailReason' in reply&&reply.detailReason==='CANCELLED'?'cancelled':reply as QuotaProbeFormatInput)
    }catch{
      if(active.current===work)setState('failed')
    }finally{
      if(active.current===work)active.current=null
    }
  }
  const reset=()=>{
    cancel()
    setState(pending?'cancelled':'idle')
    button.current?.focus({preventScroll:true})
  }
  const result=typeof state==='object'?state:undefined
  return <div className="sfl-probe" onKeyDown={e=>{
    if(e.key==='Escape'&&!e.nativeEvent.isComposing&&state!=='idle'){
      e.preventDefault();e.stopPropagation();reset()
    }
  }}>
    <div className="sfl-probe-actions">
      <button type="button" ref={button} className="sfl-btn" data-sfl="test-quota-read"
        aria-label={(pending?t('取消','Cancel'):d.probeTitle)+' · '+accountName} aria-controls={id}
        title={d.readOnlyNote} onClick={()=>pending?reset():void run()}>
        {pending?t('取消','Cancel'):d.probeTitle}
      </button>
      {state!=='idle'&&!pending&&<button type="button" className="sfl-btn" onClick={reset}>{t('关闭','Close')}</button>}
    </div>
    {plan?.quotaCredential&&<QuotaKeyEditor profile={plan.quotaCredential} save={async value=>{
      cancel()
      setState('idle')
      const revision=await savedRevision(api,providerRef)
      if(revision===undefined||await api.host({kind:'setQuotaCredential',providerRef,revision,value})!==true)
        throw Error('INVALID_PROVIDER_BINDING')
      cancel()
      setState('idle')
    }}/>}
    <div id={id} role="status" aria-live="polite" aria-atomic="true">
      {pending&&t('正在读取额度…','Reading quota…')}
      {state==='cancelled'&&t('已取消读取。','Quota read cancelled.')}
      {state==='unavailable'&&t('请先在 DSH 中保存提供商和密钥。','Save the provider and API key in DSH first.')}
      {state==='failed'&&t('读取失败，请核对已保存的账号后重试。','Read failed. Check the saved account and try again.')}
      {result&&<QuotaProbeCard result={result} lang={lang} accountName={accountName} route={plan?.id} warningShown={warningShown}/>}
    </div>
    {!warningShown&&!result&&notice&&<div className="sfl-warn-text" data-sfl={notice==='paidPack'?'paid-pack-warning':'plan-warning'}>{d[notice]}</div>}
  </div>
}
