// A second account for a provider DSH already has. DSH keys a provider by its route, so the
// second account is a new route in the llm-pi-ai `providers` dictionary. A route that is not an
// installed pi-ai provider inherits nothing: api, baseURL and models must all be written out.
// The key never passes through here: the client stores it with credentials.set under `ref`.
// Pure planning shared by the settings-page form and the Host; no Node, no host loader.
import {
  DEFAULT_REGISTRY,SUPPORTED_NEW_APIS,createChannelRegistry,customBaseURL,customRouteId,isLiveRouteId,
  isReservedProviderId,keyNamed,matchFlashModel,providerNamed,unsafeHeaders,
  type ChannelRegistry,type StoredProviderProfile,
} from './channels.ts'
import {
  CATALOG_SUBSCRIPTION_PLANS,CORE_SUBSCRIPTION_ROUTES,SUBSCRIPTION_PLANS,
  catalogSubscriptionPlanOf,catalogSubscriptionRank,coreSubscriptionOf,matchCustomHost,type CoreSubscriptionRoute,
} from './profiles/builtin.ts'
import {optInProduct} from './profiles/resolve.ts'
import {getCatalogProfile,isValidCredentialForKind} from './profiles/catalog-0615.mjs'
import {typedKey} from './secret-shape.ts'

export const PI_AI_NS='llm-pi-ai'

/** The host and the probe button must select the same saved provider and revision. */
export function savedProviderRow(provider:string, directory:readonly {provider:string;settingsNs:unknown;settingsPath?:readonly string[]}[],
  sections:readonly {ns:unknown;value?:unknown;revision:number}[]) {
  const lookup=(ns:string,path:readonly string[])=>{
    const section=sections.find(s=>String(s.ns)===ns)
    let row=section?.value
    for(const part of path)row=record(row)&&Object.hasOwn(row,part)?row[part]:undefined
    return {ns,revision:section?.revision,row}
  }
  for(let i=directory.length-1;i>=0;i--){
    const item=directory[i]!
    if(item.provider!==provider||String(item.settingsNs)===PI_AI_NS)continue
    const saved=lookup(String(item.settingsNs),item.settingsPath??[])
    if(saved.row!=null&&(!record(saved.row)||Object.keys(saved.row).length))return saved
  }
  return lookup(PI_AI_NS,['providers',provider])
}
export type AccountRoute=string
/** Must stay equal to native.mjs subscriptionProfile, which re-checks every binding on the Host. */
export const SUBSCRIPTIONS:Readonly<Record<CoreSubscriptionRoute,{readonly provider:string;readonly api:string;readonly baseURL:string;readonly model:string}>>=SUBSCRIPTION_PLANS

export type CatalogModel={
  id:string;name?:string;api?:string;baseURL?:string;contextWindow?:number;maxTokens?:number
  reasoningEfforts?:Record<string,string|null>;compat?:Record<string,unknown>;input?:string[]
}
export type StoredProfile={displayName?:unknown;api?:unknown;baseURL?:unknown;apiKeyEnv?:unknown;models?:unknown;headers?:unknown}
export type DirectoryRow={
  provider:string;displayName:string;settingsNs:string
  declared?:boolean;defaultBaseURL?:string;nativeAuth?:{env:readonly string[];oauth:boolean}
}
export type AccountSource={
  route:string;displayName:string;subscription?:AccountRoute;profile:StoredProfile
  /** Not in DSH yet: adding it makes the provider itself, not a second account. */
  first?:true
  /** Non-core catalog subscription: requires explicit opt-in (`addProvider`) after saving config. */
  optIn?:true
}
export type Unavailable={route:string;displayName:string;reason:string}

export const str=(v:unknown):string|undefined=>typeof v==='string'&&v.trim()?v.trim():undefined
export const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)

export function subscriptionOf(route:string,profile:StoredProfile,registry?:ChannelRegistry):AccountRoute|undefined {
  const url=str(profile.baseURL)?.replace(/\/+$/,'')
  for(const key of CORE_SUBSCRIPTION_ROUTES){
    const s=SUBSCRIPTIONS[key]
    if(route===s.provider||url===s.baseURL)return key
  }
  // The copy-account form defaults to joining a subscription. Opt-in products
  // are added through the explicit addProvider action after the key is saved.
  if(DEFAULT_REGISTRY.matchProvider(route,profile)?.enrollment==='opt-in')return undefined
  const lower=route.toLowerCase()
  for(const ch of DEFAULT_REGISTRY.list()){
    if(ch.billing!=='subscription'||ch.enrollment==='opt-in')continue
    if([ch.defaultProvider,...ch.match.providerIds??[]].some(id=>id?.toLowerCase()===lower))return ch.id
    if(url&&[...ch.match.baseURLs??[],...ch.approvedBaseURLs??[]].some(u=>u.replace(/\/+$/,'')===url))return ch.id
  }
  if(registry){
    const matched=registry.matchProvider(route,profile)
    return matched?.billing==='subscription'?matched.id:undefined
  }
  if(isReservedProviderId(route)||!providerNamed(route)||typedKey(route))return undefined
  const safeUrl=customBaseURL(profile.baseURL)
  if(!safeUrl||DEFAULT_REGISTRY.list().some(c=>c.approvedBaseURLs.includes(safeUrl)))return undefined
  if(profile.api!==undefined&&(typeof profile.api!=='string'||!SUPPORTED_NEW_APIS.has(profile.api)))return undefined
  if(profile.apiKeyEnv!==undefined&&!keyNamed(profile.apiKeyEnv))return undefined
  if(unsafeHeaders(profile.headers))return undefined
  if(profile.models!==undefined){
    if(!Array.isArray(profile.models))return undefined
    const match=matchFlashModel(profile.models,undefined,route)
    if(match.kind!=='confirmed'&&match.kind!=='unconfirmed')return undefined
  }
  const rule=matchCustomHost(new URL(safeUrl).hostname.replace(/\.+$/,'').toLowerCase())
  if(!rule||rule.billing!=='subscription')return undefined
  const id=customRouteId(route)
  return isLiveRouteId(id)?id:undefined
}

/** DSH calls a built-in provider by its id until the owner names it; a subscription we know is shown by its own name. */
export const shownName=(provider:string,name:string):string=>name!==provider?name
  :DEFAULT_REGISTRY.list().find(c=>c.billing==='subscription'&&c.defaultProvider===provider)?.name??name

/**
 * Providers an account can be added to: the configured ones, Go and Ollama first, then Go or Ollama that DSH does not
 * have yet, since their address and model are fixed and only the key is missing. `profiles` is the
 * resolved llm-pi-ai `providers` dictionary; only routes it holds are configured there.
 */
export function listSources(rows:readonly DirectoryRow[],profiles:Record<string,unknown>,
  configuredElsewhere:ReadonlySet<string>=new Set(),options?:{includeCatalog?:boolean}):{sources:AccountSource[];unavailable:Unavailable[]} {
  const sources:AccountSource[]=[],unavailable:Unavailable[]=[]
  const validProfiles:Record<string,StoredProviderProfile>=Object.create(null)
  for(const [k,v] of Object.entries(profiles))if(record(v))validProfiles[k]=v as StoredProviderProfile
  const customRegistry=createChannelRegistry(()=>validProfiles)
  for(const row of rows){
    if(row.settingsNs!==PI_AI_NS){
      // Its own settings section, not a providers entry: a copy would not be read the same way.
      if(configuredElsewhere.has(row.provider))unavailable.push({route:row.provider,displayName:row.displayName,reason:'要到它自己的设置里加'})
      continue
    }
    if(!Object.hasOwn(profiles,row.provider))continue
    const profile=record(profiles[row.provider])?profiles[row.provider] as StoredProfile:{}
    const displayName=shownName(row.provider,str(profile.displayName)??row.displayName)
    // A sign-in route stores its login under its own route id; an alias route could not reuse it.
    if(row.nativeAuth?.oauth&&!row.nativeAuth.env.length&&!str(profile.apiKeyEnv)){
      unavailable.push({route:row.provider,displayName,reason:'只支持登录，没有密钥'});continue
    }
    const subscription=subscriptionOf(row.provider,profile,customRegistry)
    sources.push({route:row.provider,displayName,...subscription?{subscription}:{},profile})
  }
  const have=new Set(Object.keys(profiles).map(id=>id.toLowerCase()))
  for(const plan of CATALOG_SUBSCRIPTION_PLANS){
    if((options?.includeCatalog||plan.core)&&!have.has(plan.provider.toLowerCase()))
      sources.push({route:plan.provider,displayName:plan.name,profile:{},first:true,...plan.joinable?{subscription:plan.route}:{},...plan.optIn?{optIn:true}:{}})
  }
  const rank=(s:AccountSource)=>catalogSubscriptionRank(s.subscription??(s.first?s.route:undefined))
  sources.sort((a,b)=>Number(!!a.first)-Number(!!b.first)||rank(a)-rank(b)||a.displayName.localeCompare(b.displayName,'zh'))
  return {sources,unavailable}
}

/** "OpenCode Go 2", "OpenCode Go 3", …: the first number neither the names nor the routes use. A first account is the
 * provider itself, under the id Smart Flash and the Models page already know. */
export function suggestName(source:AccountSource,routes:Iterable<string>,names:Iterable<string>):{name:string;route:string} {
  if(source.first)return {name:source.displayName,route:source.route}
  const taken=new Set([...routes].map(r=>r.toLowerCase())),used=new Set(names)
  const base=source.displayName.replace(/\s*\d+$/,'')||source.route
  const stem=routeStem(source)
  for(let n=2;n<1000;n++){
    const route=`${stem}-${n}`,name=`${base} ${n}`
    if(!taken.has(route)&&!used.has(name))return {name,route}
  }
  throw Error('ACCOUNT_NAMES_EXHAUSTED')
}

function routeStem(source:AccountSource):string {
  const own=source.route.toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/-\d+$/,'').replace(/^-+|-+$/g,'')
  // DSH takes no key name that starts with a digit, and the key is named after the route.
  return (/^\d/.test(own)?'api-'+own:own||'provider').slice(0,48)
}

/** `<ROUTE>_API_KEY`, the reference the Models page itself derives, so its delete also clears the key. */
export function keyRefOf(route:string):string { return route.toUpperCase().replace(/[^A-Z0-9]+/g,'_')+'_API_KEY' }

export type AccountPlan={
  route:string;ref:string;displayName:string;api:string;baseURL:string
  profile:{displayName:string;api:string;baseURL:string;apiKeyEnv:string;models:Record<string,unknown>[]}
  /** Models of the source the new route cannot carry, because one route speaks one protocol. */
  dropped:string[]
  /** Credential policy follows the source even when joining the pool still needs opt-in. */
  keyPlan?:string
  subscription?:AccountRoute
  first?:true
  optIn?:true
}

const PROTOCOL_ORDER=['openai-completions','openai-responses','anthropic-messages','google-generative-ai']

/** The protocol most of the models speak; ties go to the more common protocol. */
export function chooseProtocol(models:readonly CatalogModel[]):{api?:string;kept:CatalogModel[];dropped:CatalogModel[]} {
  const counts=new Map<string,number>()
  for(const m of models)if(m.api)counts.set(m.api,(counts.get(m.api)??0)+1)
  const order=(a:string)=>{const i=PROTOCOL_ORDER.indexOf(a);return i<0?PROTOCOL_ORDER.length:i}
  const api=[...counts.keys()].sort((a,b)=>counts.get(b)!-counts.get(a)!||order(a)-order(b))[0]
  if(!api)return {kept:[],dropped:[...models]}
  return {api,kept:models.filter(m=>m.api===api),dropped:models.filter(m=>m.api!==api)}
}

const posInt=(v:unknown):number|undefined=>Number.isSafeInteger(v)&&(v as number)>0?v as number:undefined
function modelFields(m:CatalogModel|Record<string,unknown>,clone:boolean) {
  const cw=posInt(m.contextWindow),mt=posInt(m.maxTokens),inp=modalities(m.input)
  const re=record(m.reasoningEfforts)&&Object.keys(m.reasoningEfforts).length?m.reasoningEfforts:undefined
  const cp=record(m.compat)&&Object.keys(m.compat).length?m.compat:undefined
  return {
    ...cw?{contextWindow:cw}:{},...mt?{maxTokens:mt}:{},
    ...re?{reasoningEfforts:(clone?{...re}:re) as Record<string,string|null>}:{},
    ...cp?{compat:clone?{...cp}:cp}:{},...inp?{input:inp}:{},
  }
}

export function modelEntry(m:CatalogModel):Record<string,unknown> {
  return {id:m.id,...m.name&&m.name!==m.id?{name:m.name}:{},...modelFields(m,false)}
}

function ownCatalogModel(m:Record<string,unknown>,fallbackApi?:string):CatalogModel {
  const api=str(m.api)??fallbackApi,name=str(m.name)
  return {id:String(m.id),...name?{name}:{},...api?{api}:{},...modelFields(m,true)}
}

/** A model's declared input kinds, when it declares any. */
export const modalities=(v:unknown):string[]|undefined=>Array.isArray(v)&&v.length&&v.every(x=>typeof x==='string')?[...v as string[]]:undefined

/**
 * The new route's profile, copied from the source: a profile that already names api, baseURL and
 * models is copied as it is; otherwise the installed catalog decides. Throws SOURCE_INCOMPLETE when
 * neither says where the provider lives or what it serves.
 */
export function planAccount(source:AccountSource,input:{name:string;route:string},
  catalog:readonly CatalogModel[]|undefined,row?:Pick<DirectoryRow,'defaultBaseURL'>):AccountPlan {
  const coreSub=coreSubscriptionOf(source.subscription)
  const p=source.profile,sub=coreSub?SUBSCRIPTIONS[coreSub]:undefined
  const catPlan=!sub&&source.first?catalogSubscriptionPlanOf(source.subscription??source.route):undefined
  const parsedModels=Array.isArray(p.models)?p.models.filter(record).filter(m=>str(m.id)):[]
  const ownModels=parsedModels.length?parsedModels:undefined
  let api=str(p.api),baseURL=str(p.baseURL),models:Record<string,unknown>[]=[],dropped:string[]=[]
  if(catPlan){
    api=catPlan.api;baseURL=catPlan.baseURL
    models=catPlan.models.map(m=>({...m,...m.input?{input:[...m.input]}:{},...m.compat?{compat:{...m.compat}}:{}}))
  }else if(!sub&&api&&baseURL&&ownModels?.length){
    models=ownModels.map(m=>({...m}))
  }else{
    if(sub){api=sub.api;baseURL=sub.baseURL}
    const byId=new Map((catalog??[]).map(m=>[m.id,m]))
    const pool=ownModels?ownModels.map(m=>byId.get(String(m.id))??ownCatalogModel(m,api)):catalog??[]
    const pick=api?{api,kept:pool.filter(m=>(m.api??api)===api),dropped:pool.filter(m=>(m.api??api)!==api)}:chooseProtocol(pool)
    api=pick.api
    if(sub&&!pick.kept.some(m=>m.id===sub.model))pick.kept.unshift({id:sub.model})
    if(!sub){
      const urls=new Set(pick.kept.map(m=>m.baseURL).filter(Boolean))
      baseURL??=urls.size===1?[...urls][0]:row?.defaultBaseURL
    }
    models=pick.kept.map(modelEntry);dropped=pick.dropped.map(m=>m.name??m.id)
  }
  if(!api||!baseURL||!models.length)throw Error('SOURCE_INCOMPLETE')
  const name=input.name.trim()
  if(!name||[...name].length>40||/\p{C}/u.test(name))throw Error('BAD_NAME')
  if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.route))throw Error('BAD_ROUTE')
  const product=optInProduct(source.route,{api,baseURL,models})
  if(product?.overageConsent&&product.supportsDeveloperRole===false)models=models.map(m=>({
    ...m,compat:{...record(m.compat)?m.compat:{},supportsDeveloperRole:false},
  }))
  const ref=keyRefOf(input.route)
  return {route:input.route,ref,displayName:name,api,baseURL,dropped,...product?{keyPlan:product.id}:{},
    profile:{displayName:name,api,baseURL,apiKeyEnv:ref,models},
    ...source.subscription?{subscription:source.subscription}:{},...source.first?{first:true}:{},...source.optIn?{optIn:true}:{}}
}

/** The single fenced edit: add the route, never touch another one. DSH ships OpenCode Go itself: as on its own Models
 * page only the key's name is written, so the address and all of its models stay DSH's. */
export const settingsOps=(plan:AccountPlan)=>[{op:'set' as const,path:['providers',plan.route],
  value:plan.first&&!plan.optIn&&(DEFAULT_REGISTRY.get(plan.subscription!)?.match.allowBuiltinBare||catalogSubscriptionPlanOf(plan.subscription)?.allowBuiltinBare)?{apiKeyEnv:plan.ref}:plan.profile}]

const KEY_PREFIX_HINT:Readonly<Record<string,string>>={
  'bearer-tp':'tp-','bearer-sk-sp':'sk-sp-','bearer-sk-tp':'sk-tp-',
  'bearer-sk-cp':'sk-cp-','bearer-sk-kimi':'sk-kimi-','bearer-sk-ss-v1':'sk-ss-v1-',
}

/** Same rules as the Models page key box, plus strict plan key prefix validation when a catalog plan requires one. */
export function keyProblem(draft:string,subscription?:string):string|undefined {
  const v=draft.trim()
  if(!v)return '请填写 API 密钥'
  if(/^sk-(?:mg-v1|nano-mgmt)-/.test(v))return '这是管理密钥，请填写对话密钥'
  if(/^[A-Z][A-Z0-9_]*=[^=]/.test(v)||/^(["'`]).*\1$/.test(v)||!/^[\x21-\x7E]+$/.test(v))return '密钥里有空格、引号或其他不能用的字符'
  const kind=subscription?getCatalogProfile(subscription)?.credentialKind:undefined
  if(kind&&!isValidCredentialForKind(kind,v)){
    const prefix=KEY_PREFIX_HINT[kind]
    return prefix?`这个套餐要用 ${prefix} 开头的专用密钥`:'这个密钥不是该套餐支持的格式'
  }
  return undefined
}
