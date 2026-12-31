import {useLayoutEffect,useRef,useState,type JSX,type KeyboardEventHandler,type RefObject} from 'react'
import type {AccountPlan,AccountSource} from './account-plan.ts'
import {catalogSubscriptionPlanOf,coreSubscriptionOf,knownModelId,type CatalogAddPlan} from './profiles/builtin.ts'
import {getCatalogProfile,getCatalogProfileByBase,normalizeExactBase} from './profiles/catalog-0615.mjs'
import type {Loaded} from './account-storage.ts'
import {CUSTOM_ACCOUNT_APIS,customAccountAddress,planCustomAccount,validAccountModel,type CustomAccountDraft} from './custom-account.ts'
import {holdsKey} from './secret-shape.ts'
import {catalogSiteRoot,hasTeamId,filterAccountSources,inspectAddress,type PlanLimit,type SharedEdition} from './setup-address.ts'
import {PlanGuideDetails,PlanSummary} from './client-plan-guide.tsx'
import {isEn,t} from './client-i18n.ts'
import {labelProblem} from './client-providers.ts'
import {openDshModelSettings} from './client-open-settings.ts'

export type Entry='saved'|'new'|'custom'
export type CustomDraft=CustomAccountDraft&{keep?:boolean}
export const emptyDraft=():CustomDraft=>({name:'',baseURL:'',api:'openai-completions',model:''})
export const fromPlan=(p:AccountPlan):CustomDraft=>({name:p.displayName,baseURL:p.baseURL,api:p.api,model:String(p.profile.models[0]?.id??''),keep:true})

/** Opening DSH settings belongs to this form. A late result must not close a newly opened account. */
export function useAccountModels(onOpened:()=>void){
  const [modelsFallback,setFallback]=useState(false)
  const pending=useRef<AbortController|null>(null)
  function cancel(){
    pending.current?.abort()
    pending.current=null
  }
  useLayoutEffect(()=>cancel,[])
  function resetModels(){
    cancel()
    setFallback(false)
  }
  async function openModels(doc:Document){
    if(pending.current)return
    const attempt=pending.current=new AbortController()
    setFallback(false)
    const ok=await openDshModelSettings(doc,{page:'models',signal:attempt.signal,confirmModels:true}).catch(()=>false)
    if(attempt.signal.aborted)return
    pending.current=null
    if(ok)onOpened()
    else setFallback(true)
  }
  return {modelsFallback,openModels,resetModels}
}

/** A draft belongs to one destination. Only an explicit preset switch moves keyboard focus. */
export function useDraftKey(route:string,entry:Entry){
  const keyRef=useRef<HTMLInputElement>(null)
  const focusNext=useRef(false)
  useLayoutEffect(()=>{
    const field=keyRef.current
    if(field)field.value=''
    if(focusNext.current)field?.focus()
    focusNext.current=false
  },[route,entry])
  return {keyRef,focusNext}
}

/** A host or an API base narrows the menu, even when just one preset is visible.
 * Only a unique name can select a route without another click. */
export function useAccountSearch(loaded:Loaded|undefined,subscriptions:boolean|undefined,route:string,onRoute:(next:string)=>void){
  const [search,setSearch]=useState('')
  const [selection,setSelection]=useState<{base?:string}>()
  const before=useRef<{route:string;base?:string}>({route:''})
  function selectRoute(next:string,base?:string){
    setSelection({base})
    onRoute(next)
  }
  function changeSearch(q:string){
    if(!search.trim())before.current={route,base:selection?.base}
    setSearch(q)
    if(!loaded||q.trim()===search.trim())return
    if(!q.trim()){
      if(!route&&before.current.route)selectRoute(before.current.route,before.current.base)
      return
    }
    const {matches,byHost,limit}=filterAccountSources(loaded.sources,subscriptions,route,q)
    const next=!limit&&!byHost&&matches.length===1?matches[0]!.route:''
    if(next!==route)selectRoute(next)
    else if(next&&!selection)setSelection({})
  }
  return {search,selection,selectRoute,changeSearch,clearSearch:()=>setSearch('')}
}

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

/** Only display the fields the new DSH profile will actually store. Never echo a raw URL or protocol as a fallback. */
function previewAddress(value:unknown):string|undefined {
  if(typeof value!=='string'||value.length>512||(!customAccountAddress(value)&&!catalogSiteRoot(value)))return
  const url=new URL(value)
  // Only ordinary canonical public paths are suitable for a preview, even if DSH allows more.
  if(url.href.replace(/\/+$/,'')!==value.replace(/\/+$/,'')||!/^[a-z0-9./_~-]*$/i.test(url.pathname))return
  const path=url.pathname.split('/')
  if(path.some(part=>/^(?:api[-_]?key|access[-_]?token|keys?|(?:api|auth)?[-_]?token|bearer|secret|auth(?:orization)?|password)$/i.test(part)))return
  if([...url.hostname.split('.'),...path].some(part=>holdsKey(part)))return
  return value
}
const previewProtocol=(api:unknown)=>typeof api==='string'&&CUSTOM_ACCOUNT_APIS.includes(api)?protocol(api):undefined

/** Number only duplicate labels. A saved nickname is not necessarily a preset for that provider. */
export function sourceLabels(sources:readonly AccountSource[],title:(source:AccountSource)=>string){
  const labels=sources.map(title)
  const counts=new Map<string,number>()
  const keys=labels.map(label=>label.normalize('NFKC').trim().toLowerCase())
  for(const key of keys)counts.set(key,(counts.get(key)??0)+1)
  return labels.map((label,i)=>{
    const key=keys[i]!,s=sources[i]!
    if(counts.get(key)===1)return label
    if(s.first)return label+' · '+t('推荐配置','Preset')
    const address=previewAddress(s.profile.baseURL)
    return label+' · DSH '+(i+1)+(address?' · '+new URL(address).host:'')
  })
}

// Custom paths and aliases can be private even when they contain no key. Keep them out of the DOM until requested.
function publicAddress(url:string|undefined){
  if(!url||getCatalogProfileByBase(url))return url
  const {origin,pathname}=new URL(url)
  return pathname==='/'?url:origin+'/…'
}

export function CopyPreview({source,plan}:{source:AccountSource;plan:AccountPlan}):JSX.Element{
  const [review,setReview]=useState(false)
  const {baseURL,api,models}=plan.profile
  const first=models[0],id=first?.id
  const url=previewAddress(baseURL),kind=previewProtocol(api)
  const listed=typeof id==='string'?knownModelId(id):undefined
  const model=listed??(typeof id==='string'&&/^[a-z0-9._/:+-]{1,160}$/i.test(id)&&validAccountModel(id)
    &&!id.split('/').some(part=>holdsKey(part))?id:undefined)
  const ownURL=first?.baseURL!==undefined&&first.baseURL!==baseURL
  const ownAPI=first?.api!==undefined&&first.api!==api
  const modelURL=ownURL?previewAddress(first.baseURL):undefined
  const modelAPI=ownAPI?previewProtocol(first.api):undefined
  const laterOverride=models.some((m,i)=>i>0&&((m.baseURL!==undefined&&m.baseURL!==baseURL)||(m.api!==undefined&&m.api!==api)))
  const hidden=!url||!kind||!model||(ownURL&&!modelURL)||(ownAPI&&!modelAPI)
  const custom=url!==publicAddress(url)||modelURL!==publicAddress(modelURL)||model!==listed
  const old=source.profile
  const core=coreSubscriptionOf(source.subscription)
  const changed=core&&((old.baseURL&&old.baseURL!==baseURL)||(old.api&&old.api!==api))
  const filled=!old.baseURL||!old.api||!Array.isArray(old.models)||!old.models.length
  const presetFirst=core&&catalogSubscriptionPlanOf(core)?.model===id
  const count=isEn()?models.length+(models.length===1?' model':' models'):models.length+' 个模型'
  const omitted=plan.dropped.map(name=>labelProblem(name)||holdsKey(name)?t('已隐藏','Hidden'):name)
  return <div className="sfl-acc-summary" data-sfl="acc-copy-preview" style={{overflowWrap:'anywhere'}}>
    <strong>{t('新账号配置','New account settings')} · {count}</strong>
    {changed?<p>{t('新账号使用套餐默认地址和协议。原账号不变。','The new account uses the plan URL and protocol. The original account stays unchanged.')}</p>
      :filled?<p>{core?t('已按套餐补全配置。','Missing settings come from the plan.'):t('已用 DSH 本地目录补全配置。','Missing settings come from the DSH catalog.')}</p>:null}
    {url&&<span className="sfl-mono">{review?url:publicAddress(url)}</span>}
    {kind&&<span>{kind}</span>}
    {model&&<span>{presetFirst?t('首个模型（套餐默认）','First model (plan default)'):t('首个模型','First model')} · <span className="sfl-mono">{review||listed?model:t('自定义模型','Custom model')}</span></span>}
    {(ownURL||ownAPI)&&<p>{t('首个模型另有配置','First model overrides')}{modelURL&&<> · <span className="sfl-mono">{review?modelURL:publicAddress(modelURL)}</span></>}{modelAPI&&<> · {modelAPI}</>}</p>}
    {custom&&<button type="button" className="sfl-acc-link" data-sfl="acc-review-custom" aria-expanded={review}
      onClick={()=>setReview(!review)}>{review?t('隐藏自填内容','Hide custom details'):t('核对自填内容','Review custom details')}</button>}
    {laterOverride&&<p>{t('其他模型另有配置。请到「设置 → 模型」核对。','Other models have separate settings. Check Settings → Models.')}</p>}
    {hidden&&!laterOverride&&<p>{t('部分信息已隐藏。请先到「设置 → 模型」核对。','Some details are hidden. Check Settings → Models before adding a key.')}</p>}
    {!!omitted.length&&!plan.subscription&&<p>{isEn()?'Skipped models with a different protocol: '+omitted.join(', '):'这些模型的协议不同，没复制过来：'+omitted.join('、')}</p>}
  </div>
}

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

export function PresetTarget({plan}:{plan:AccountPlan}):JSX.Element{
  return <p className="sfl-acc-sub" data-sfl="acc-target" style={{overflowWrap:'anywhere'}}>
    {t('对话接口','Chat endpoint')} · {protocol(plan.api)}<br/>
    <span className="sfl-mono">{plan.baseURL}</span>
  </p>
}

export const officialAddressNote=()=>t('DeepSeek 官方接口按量计费。请在 DSH「设置 → 模型」填写官方密钥。使用订阅请搜索套餐名称。',
  'The DeepSeek API is billed by usage. Enter its key in DSH Settings → Models. For a subscription, search by plan name.')

/** Show the exact endpoint and protocol the preset will write. No remote lookup. */
export function PlanDetails({plan,preset,model,keyPage}:{plan:AccountPlan;preset:CatalogAddPlan;model:string;keyPage?:string}):JSX.Element{
  const route=preset.route
  return <>
  <PlanSummary route={route} model={model}/>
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
  const {matches,shared,edition,choices,payg,official,page,limit}=inspectAddress(draft.baseURL)
  const recommended=choices.filter(p=>loaded.sources.some(s=>s.first&&s.route===p.defaultProvider))
  let plan='plan' in result?result.plan:undefined
  if(shared&&!draft.keep)plan=undefined
  // The shared address can still have one unambiguous credential format.
  const owner=matches[0]
  if(plan&&shared&&owner&&matches.every(p=>p.credentialKind===owner.credentialKind))plan={...plan,keyPlan:owner.id}
  const error='error' in result?result.error:undefined
  return {plan,error,shared,edition,recommended,payg,official,page,limit,different:!matches.length&&!!choices.length}
}
type Choice=ReturnType<typeof customChoice>

export function PlanLimitNote({limit}:{limit:PlanLimit}){
  const text=()=>{
    switch(limit){
      case 'provider':return t('多家服务商都有 Coding Plan。请先确认服务商。百炼 Coding Plan 不能接入 Smart Flash。',
        'Several providers have a Coding Plan. Check the provider first. Smart Flash does not support Bailian Coding Plan.')
      case 'team':return t('百炼 Token Plan 团队版暂不支持接入。请勿用团队版密钥添加个人版。',
        'Smart Flash does not support Bailian Token Plan Team. Do not use a team key for a personal plan.')
      case 'bailian':return t('百炼 Coding Plan 和 Token Plan 是两种套餐。请核对地区，只有 Token Plan 个人版可接入。',
        'Bailian Coding Plan and Token Plan are different plans. Check your region. Only Token Plan Personal can be linked.')
      case 'coding-path':return t('域名属于百炼 Coding Plan，但接口路径未收录。请核对地址。Smart Flash 不能接入这个套餐。',
        'This host belongs to Bailian Coding Plan, but the path is unlisted. Check the URL. Smart Flash cannot use this plan.')
      default:{
        const region=limit==='coding-cn'?t('（中国区）',' (China)'):limit==='coding-intl'?t('（国际区）',' (Global)'):''
        return t('百炼 Coding Plan'+region+' 仅限交互式编程工具，不支持接入 Smart Flash。请勿将它的密钥填入 Token Plan。',
          'Bailian Coding Plan'+region+' is for interactive coding tools only. Smart Flash cannot use it. Do not enter its key for Token Plan.')
      }
    }
  }
  return <p className="sfl-acc-note" role="status" data-sfl="acc-plan-limit">{text()}</p>
}

export function TeamCopyNotice({provider,edition}:{provider:string;edition?:SharedEdition}){
  if(edition!=='team'||!hasTeamId(provider))return null
  return <p className="sfl-warn-text" data-sfl="acc-team-copy" role="status">
    {t('账号编号沿用了百炼团队版格式。请到百炼控制台核对，只有个人版密钥才能接入。',
      'This ID follows the Bailian Team format. Check the Bailian console and link only a Personal key.')}
  </p>
}

export function EditionNotice({edition}:{edition:SharedEdition|undefined}){
  if(!edition)return null
  return <p data-sfl="acc-edition">{edition==='enterprise'
    ?t('仅支持通用套餐个人版。个人版和企业版共用地址，无法自动区分。企业版可能按量扣费，请勿接入。','Only the General Personal plan is supported. Enterprise uses the same URL and can bill for overage. Check your edition before linking.')
    :t('百炼 Token Plan 仅支持个人版。个人版和团队版共用地址和密钥前缀，无法自动区分。团队版请勿接入。Coding Plan 也用 sk-sp- 开头的密钥，请勿填在这里。','Only the Personal plan is supported. Team plans use the same URL and key prefix. Check your edition before linking. Coding Plan keys also start with sk-sp-. Do not use them for Token Plan.')}</p>
}

export function CustomFields(p:{
  draft:CustomDraft;choice:Choice;locked:boolean;keyLocked:boolean;hasKey:boolean;keyInvalid:boolean
  keyRef:RefObject<HTMLInputElement|null>;onInputEnter:KeyboardEventHandler<HTMLInputElement>;onKeyChange:()=>void
  onDraft:(draft:CustomDraft)=>void;onPreset:(route:string,base?:string)=>void
}):JSX.Element{
  const {draft:d,choice:{error,shared,edition,recommended,payg,official,different,page,limit}}=p
  const base=normalizeExactBase(d.baseURL.trim())
  const hint=error&&({
    name:d.name?t('请填写简短的账号名称，最多 40 个字。','Use a short account name, up to 40 characters.'):undefined,
    duplicate:t('已有同名账号，请换个名称。','That account name is taken. Choose a different name.'),
    address:d.baseURL&&!page&&!official?t('请填公开的 HTTPS 接口地址，去掉密钥、查询参数和片段。','Use a public HTTPS base URL with no key, query string or fragment.'):undefined,
    protocol:t('请选择协议。','Choose a protocol.'),
    model:d.model?t('请核对模型 ID，去掉空格和多余参数。','Check the model ID and remove spaces or extra parameters.'):undefined,
    occupied:t('没有可用的账号编号。','No account ID is available.'),
  })[error]
  const update=(part:Partial<CustomDraft>)=>p.onDraft({...d,...part})
  const field=(key:'name'|'baseURL'|'model',label:string,id:string,example:string)=>
    <label className="sfl-acc-field"><span>{label}</span>
      <input data-sfl={'acc-'+id} value={d[key]} placeholder={example} autoComplete="off" autoCapitalize="none"
        spellCheck={false} disabled={p.locked} aria-invalid={key==='baseURL'&&(page||official)||!!hint&&(key==='name'?error==='name'||error==='duplicate':key==='baseURL'?error==='address':error==='model')||undefined}
        onKeyDown={p.onInputEnter} onChange={e=>update({[key]:e.target.value,...key==='baseURL'?{keep:false}:{}})}/>
    </label>
  return <>
    <p className="sfl-acc-sub">{t('保存到 DSH。Smart Flash 不会自动加入这条线路。','Save in DSH. Smart Flash will leave automatic routing off for this account.')}</p>
    {field('name',t('名称','Name'),'name',t('账号名称','Account name'))}
    {field('baseURL',t('接口地址','Base URL'),'custom-url','https://api.example.com/v1')}
    {(limit||page||shared||payg||different||recommended.length>0)&&<div className="sfl-acc-summary" data-sfl="acc-detected">
      {official?<p role="status">{officialAddressNote()}</p>
        :limit?<PlanLimitNote limit={limit}/>
        :page?<p role="status">{recommended.length
          ?t('这是服务商的网页。请选择推荐配置，或改填对话 API 地址。','This is a provider page. Choose a preset or enter the chat API URL.')
          :t('这是服务商的网页。请填写对话 API 地址，或到「设置 → 模型」核对已有账号。','This is a provider page. Enter the chat API URL or check existing accounts in Settings → Models.')}</p>
        :payg?<p>{t('这个地址按量计费。若要使用订阅，请先核对套餐地址。','This URL is for pay-as-you-go billing. Check your plan URL before using a subscription.')}</p>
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
