import type {JSX,KeyboardEventHandler,RefObject} from 'react'
import type {AccountPlan,AccountSource} from './account-plan.ts'
import {catalogSubscriptionPlanOf,type CatalogAddPlan} from './profiles/builtin.ts'
import {getCatalogProfile,normalizeExactBase} from './profiles/catalog-0615.mjs'
import type {Loaded} from './account-storage.ts'
import {CUSTOM_ACCOUNT_APIS,customAccountAddress,planCustomAccount,type CustomAccountDraft} from './custom-account.ts'
import {inspectAddress,type SharedEdition} from './setup-address.ts'
import {PlanGuideDetails,PlanSummary} from './client-plan-guide.tsx'
import {isEn,t} from './client-i18n.ts'
import {labelProblem} from './client-providers.ts'

export type Entry='saved'|'new'|'custom'
export type CustomDraft=CustomAccountDraft&{keep?:boolean}
export const emptyDraft=():CustomDraft=>({name:'',baseURL:'',api:'openai-completions',model:''})
export const fromPlan=(p:AccountPlan):CustomDraft=>({name:p.displayName,baseURL:p.baseURL,api:p.api,model:String(p.profile.models[0]?.id??''),keep:true})

export function EntryChoices({value,saved,disabled,onChange}:{
  value:Entry;saved:number;disabled:boolean;onChange:(next:Entry)=>void
}):JSX.Element{
  return <div className="sfl-seg sfl-acc-modes" role="group" aria-label={t('添加方式','Account setup')}>
    {(['saved','new','custom'] as const).filter(x=>x!=='saved'||saved||value==='saved').map(x=>
      <button type="button" className="sfl-seg-btn" key={x} disabled={disabled} aria-pressed={x===value} data-sfl={'acc-mode-'+x}
        onClick={()=>{if(x!==value)onChange(x)}}>{x==='saved'?t('已有账号','Saved'):x==='new'?t('推荐配置','Presets'):t('自定义','Custom')}</button>)}
  </div>
}

const protocol=(api:string)=>({
  'openai-completions':'OpenAI Chat Completions','openai-responses':'OpenAI Responses',
  'anthropic-messages':'Anthropic Messages','google-generative-ai':'Google Generative AI',
}as Record<string,string>)[api]??api

/** Match the copy itself before offering links. An account alias alone says nothing about its destination. */
export function planReference(source:AccountSource,plan:AccountPlan){
  const profile=getCatalogProfile(plan.keyPlan??plan.subscription??source.route)
  const preset=catalogSubscriptionPlanOf(plan.subscription)??catalogSubscriptionPlanOf(profile?.id)
  const base=normalizeExactBase(plan.baseURL)
  if(!profile||!preset||getCatalogProfile(preset.route)!==profile||plan.api!==preset.api)return
  if(!base||!profile.exactBases.some(b=>b===base))return
  const models=plan.profile.models.filter(m=>typeof m.id==='string'&&profile.supportedModelIds.includes(m.id)
    &&(m.api===undefined||m.api===plan.api)&&(m.baseURL===undefined||normalizeExactBase(m.baseURL)===base))
  const model=models.find(m=>m.id===preset.model)?.id??models[0]?.id
  if(typeof model==='string')return {preset,model}
}

/** Start from a catalog plan or a validated search input. A shared endpoint still needs an explicit edition choice. */
export function suggestedDraft(source:AccountSource|undefined,plan:AccountPlan|undefined,search:string):CustomDraft{
  const info=source&&plan&&planReference(source,plan)
  if(info&&plan){
    const name=labelProblem(plan.displayName)?getCatalogProfile(info.preset.route)?.shortName??'':plan.displayName
    return {name,baseURL:plan.baseURL,api:plan.api,model:info.model}
  }
  const input=search.trim()
  if(!source&&customAccountAddress(input))return {...emptyDraft(),baseURL:input}
  return {...emptyDraft(),name:!source&&!labelProblem(input)?input:''}
}

/** Preserve a supported alternate URL on the user's first add. No transfer to a different region or plan. */
export function presetDestination(plan:AccountPlan|undefined,base?:string){
  if(!plan?.first||!base||base===plan.baseURL)return plan
  const profile=getCatalogProfile(plan.subscription??plan.route)
  const exact=profile?.exactBases.find(b=>b===base)
  if(!exact)return plan
  return {...plan,baseURL:exact,profile:{...plan.profile,baseURL:exact}}
}

/** Show the exact endpoint and protocol the preset will write. No remote lookup. */
export function PlanDetails({plan,preset,model,keyPage}:{plan:AccountPlan;preset:CatalogAddPlan;model:string;keyPage?:string}):JSX.Element{
  const route=preset.route
  return <><PlanSummary route={route} model={model}/>
  <details className="sfl-acc-detail" data-sfl="acc-details">
    <summary>{t('查看推荐配置、价格和条款','Settings, pricing and terms')}</summary>
    <dl><dt>{t('接口地址','Base URL')}</dt><dd className="sfl-mono">{plan.baseURL}</dd>
      <dt>{t('协议','Protocol')}</dt><dd>{protocol(plan.api)}</dd>
      <dt>{t('推荐模型','Suggested model')}</dt><dd className="sfl-mono">{model}</dd></dl>
    {!preset.joinable&&<p>{t('仅保存到 DSH，这个套餐暂不能用 Smart Flash 对话。','Saved in DSH only. This plan is unavailable for Smart Flash chat.')}</p>}
    <PlanGuideDetails route={route} model={model} embedded hideLink={keyPage?'https://'+keyPage:undefined}/>
  </details></>
}

// Two plans can share one URL. Do not attribute a manually entered address to the first one in the catalog.
export function customChoice(draft:CustomDraft,loaded:Loaded){
  const result=planCustomAccount(draft,loaded)
  const {matches,shared,edition,choices,payg}=inspectAddress(draft.baseURL)
  const recommended=choices.filter(p=>loaded.sources.some(s=>s.first&&s.route===p.defaultProvider))
  let plan='plan' in result?result.plan:undefined
  if(shared&&!draft.keep)plan=undefined
  // The shared address can still have one unambiguous credential format.
  const owner=matches[0]
  if(plan&&shared&&owner&&matches.every(p=>p.credentialKind===owner.credentialKind))plan={...plan,keyPlan:owner.id}
  const error='error' in result?result.error:undefined
  return {plan,error,shared,edition,recommended,payg,different:!matches.length&&!!choices.length}
}
type Choice=ReturnType<typeof customChoice>

export function EditionNotice({edition}:{edition:SharedEdition|undefined}){
  if(!edition)return null
  return <p data-sfl="acc-edition">{edition==='enterprise'
    ?t('仅支持通用套餐个人版。个人版和企业版共用地址，无法自动区分。企业版可能按量扣费，请勿接入。','Only the General Personal plan is supported. Enterprise uses the same URL and can bill for overage. Check your edition before linking.')
    :t('仅支持个人版。个人版和团队版共用地址和密钥前缀，无法自动区分。团队版请勿接入。','Only the Personal plan is supported. Team plans use the same URL and key prefix. Check your edition before linking.')}</p>
}

export function CustomFields(p:{
  draft:CustomDraft;choice:Choice;locked:boolean;keyLocked:boolean;hasKey:boolean;keyInvalid:boolean
  keyRef:RefObject<HTMLInputElement|null>;onInputEnter:KeyboardEventHandler<HTMLInputElement>;onKeyChange:()=>void
  onDraft:(draft:CustomDraft)=>void;onPreset:(route:string,base?:string)=>void
}):JSX.Element{
  const {draft:d,choice:{error,shared,edition,recommended,payg,different}}=p
  const base=normalizeExactBase(d.baseURL.trim())
  const hint=error&&({
    name:d.name?t('请填写简短的账号名称，最多 40 个字。','Use a short account name, up to 40 characters.'):undefined,
    duplicate:t('已有同名账号，请换个名称。','That account name is taken. Choose a different name.'),
    address:d.baseURL?t('请填公开的 HTTPS 接口地址，去掉密钥、查询参数和片段。','Use a public HTTPS base URL with no key, query string or fragment.'):undefined,
    protocol:t('请选择协议。','Choose a protocol.'),
    model:d.model?t('请核对模型 ID，去掉空格和多余参数。','Check the model ID and remove spaces or extra parameters.'):undefined,
    occupied:t('没有可用的账号编号。','No account ID is available.'),
  })[error]
  const update=(part:Partial<CustomDraft>)=>p.onDraft({...d,...part})
  const field=(key:'name'|'baseURL'|'model',label:string,id:string,example:string)=>
    <label className="sfl-acc-field"><span>{label}</span>
      <input data-sfl={'acc-'+id} value={d[key]} placeholder={example} autoComplete="off" autoCapitalize="none"
        spellCheck={false} disabled={p.locked} aria-invalid={!!hint&&(key==='name'?error==='name'||error==='duplicate':key==='baseURL'?error==='address':error==='model')||undefined}
        onKeyDown={p.onInputEnter} onChange={e=>update({[key]:e.target.value,...key==='baseURL'?{keep:false}:{}})}/>
    </label>
  return <>
    <p className="sfl-acc-sub">{t('保存到 DSH。Smart Flash 不会自动加入这条线路。','Save in DSH. Smart Flash will leave automatic routing off for this account.')}</p>
    {field('name',t('名称','Name'),'name',t('账号名称','Account name'))}
    {field('baseURL',t('接口地址','Base URL'),'custom-url','https://api.example.com/v1')}
    {(shared||payg||different||recommended.length>0)&&<div className="sfl-acc-summary" data-sfl="acc-detected">
      {payg?<p>{t('这个地址按量计费。若要使用订阅，请先核对套餐地址。','This URL is for pay-as-you-go billing. Check your plan URL before using a subscription.')}</p>
        :different?<p>{t('这个域名有已收录的套餐，但接口路径不同。','The provider is listed, but the path differs from its plan URLs.')}</p>:null}
      <EditionNotice edition={edition}/>
      {recommended.map(profile=>{
        const exact=profile.exactBases.find(b=>b===base)
        return <button type="button" key={profile.id} data-sfl="acc-use-preset" className="sfl-acc-link" disabled={p.locked}
          onClick={()=>p.onPreset(profile.defaultProvider,exact)}>
          {t('使用推荐配置','Use preset')} · {profile.intro?(isEn()?profile.intro.enName:profile.intro.zhName):profile.name}
          {!exact&&<span className="sfl-mono" style={{display:'block',overflowWrap:'anywhere'}}>{profile.exactBases[0]}</span>}
        </button>
      })}
      {shared&&<button type="button" className="sfl-acc-link" data-sfl="acc-custom-keep" disabled={p.locked} aria-pressed={!!d.keep}
        onClick={()=>update({keep:!d.keep})}>{d.keep?'✓ ':''}{t('保留自填配置，仅存到 DSH','Keep my settings in DSH only')}</button>}
    </div>}
    <label className="sfl-acc-field"><span>{t('协议','Protocol')}</span>
      <select data-sfl="acc-custom-api" value={d.api} disabled={p.locked} onChange={e=>update({api:e.target.value})}>
        {CUSTOM_ACCOUNT_APIS.map(a=><option key={a} value={a}>{protocol(a)}</option>)}
      </select>
    </label>
    {field('model',t('模型 ID','Model ID'),'custom-model',t('供应商提供的准确模型名','Exact model ID from your provider'))}
    <label className="sfl-acc-field"><span>{t('对话密钥','Chat API key')}</span>
      <input ref={p.keyRef} data-sfl="acc-key" type="password" autoComplete="off" disabled={p.keyLocked}
        aria-invalid={p.keyInvalid||undefined} spellCheck={false} placeholder={p.hasKey?t('已保存','Saved'):t('请粘贴对话密钥','Paste the chat API key')}
        onKeyDown={p.onInputEnter} onChange={p.onKeyChange}/>
    </label>
    {hint&&!p.locked&&<p className="sfl-acc-err" role="status" data-sfl="acc-custom-error">{hint}</p>}
  </>
}
