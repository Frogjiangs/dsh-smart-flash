// Host side of a second account: Smart Flash binding, the pi-ai catalog and account completion.
// The planning the settings-page form also uses lives in account-plan.ts and is re-exported here
// unchanged, so the client bundle never reaches the Host loader below.
import {existsSync,realpathSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname,join} from 'node:path'
import type {EndpointConfig,EndpointPlan,PlanStamp} from '../src/endpoints.ts'
import {DEFAULT_REGISTRY,isLiveRouteId,isOfficialBalanceRoute} from './channels.ts'
import {ROUTE_DEFAULT_PROVIDERS,coreSubscriptionOf} from './profiles/builtin.ts'
import {getCatalogProfile,normalizeExactBase} from './profiles/catalog-0615.mjs'
import {filterOfferedCompat,isChatCatalogModel,normalizeOfferedEfforts} from './dsh-compat.mjs'
import {observedAccount,type AdditionReceipt} from './account-edit.ts'
import {hideSecrets} from './secret-shape.ts'
import {
  SUBSCRIPTIONS,chooseProtocol,keyProblem,keyRefOf,listSources,modalities,planAccount,record,settingsOps,str,
  subscriptionOf,suggestName,
  type AccountPlan,type AccountRoute,type AccountSource,type CatalogModel,type DirectoryRow,type StoredProfile,type Unavailable,
} from './account-plan.ts'

export {SUBSCRIPTIONS,chooseProtocol,keyProblem,keyRefOf,listSources,planAccount,settingsOps,subscriptionOf,suggestName}
export type {AccountPlan,AccountSource,CatalogModel,DirectoryRow,Unavailable}

// ---- Smart Flash binding (Host side) ----

export type BindAccount={kind:'bindAccount';route:AccountRoute;ref:string;label:string;source:string;share:boolean;expectedEndpoint?:string;preserveDisabled?:true;trackAddition?:true;prepared?:string}
export type AccountCatalog={kind:'accountCatalog';provider:string;inspectAddition?:true;watchKey?:true;prepareKey?:true}
export type AccountCommand=BindAccount|AccountCatalog

export function isAccountCommand(v:unknown):v is AccountCommand {
  if(!record(v))return false
  if(v.kind==='accountCatalog')return (v.inspectAddition===undefined||v.inspectAddition===true)&&
    (v.prepareKey===undefined||v.prepareKey===true&&v.inspectAddition===true&&v.watchKey===undefined)&&
    (v.watchKey===undefined||v.watchKey===true&&v.inspectAddition===true)&&typeof v.provider==='string'&&/^[a-z0-9._-]{1,64}$/i.test(v.provider)
  // A second account is a subscription: the official balance is turned on only by its own switch.
  return v.kind==='bindAccount'&&isLiveRouteId(v.route)&&!isOfficialBalanceRoute(v.route)&&typeof v.ref==='string'&&
    typeof v.label==='string'&&typeof v.source==='string'&&typeof v.share==='boolean'&&
    (v.expectedEndpoint===undefined||typeof v.expectedEndpoint==='string'&&v.expectedEndpoint.length>0)&&
    (v.prepared===undefined||v.trackAddition===true&&typeof v.prepared==='string'&&v.prepared.length===36)&&
    (v.trackAddition===undefined||v.trackAddition===true)&&(v.preserveDisabled===undefined||v.preserveDisabled===true)
}

const refOf=(e:EndpointConfig)=>(e.providerRef??ROUTE_DEFAULT_PROVIDERS[e.route]??DEFAULT_REGISTRY.get(e.route)?.defaultProvider??'').toLowerCase()

/**
 * Add one enabled endpoint for `ref`. A separate account gets its own quota group sized like the
 * source's; another key of the same account joins the source's group, so the two share its limit.
 */
export function bindEndpoint(plan:EndpointPlan,cmd:BindAccount):EndpointPlan {
  if(isOfficialBalanceRoute(cmd.route))throw Error('官方余额只能用闪电面板左下角或「管理线路和账号」里的开关打开')
  if(plan.endpoints.some(e=>refOf(e)===cmd.ref.toLowerCase()))throw Error('ACCOUNT_ALREADY_BOUND')
  const own=plan.endpoints.filter(e=>e.route===cmd.route)
  const from=own.find(e=>refOf(e)===cmd.source.toLowerCase())??own[0]
  const groups=plan.groups.filter(g=>g.route===cmd.route)
  const group=groups.find(g=>g.id===from?.group)??groups[0]
  const free=(prefix:string,ids:Set<string>)=>{let n=2;while(ids.has(prefix+n))n++;return prefix+n}
  const label=[...cmd.label].slice(0,32).join('').replace(/[:/\\@]/g,' ').trim()||'新账号'
  const fallbackLimit=DEFAULT_REGISTRY.get(cmd.route)?.defaultLimit??1
  let groupId=group?.id,next=plan.groups
  if(!cmd.share||!group){
    groupId=free(cmd.route+'-g',new Set(plan.groups.map(g=>g.id)))
    next=[...plan.groups,{id:groupId,route:cmd.route,label,limit:group?.limit??from?.limit??fallbackLimit}]
  }
  const limit=Math.min(from?.limit??fallbackLimit,next.find(g=>g.id===groupId)!.limit)
  const id=free(cmd.route+'-',new Set(plan.endpoints.map(e=>e.id)))
  return {...plan,groups:next,endpoints:[...plan.endpoints,{id,label,route:cmd.route,group:groupId!,limit,enabled:true,providerRef:cmd.ref}]}
}

export type AccountHost={
  read():EndpointPlan;check(ep:EndpointConfig):void;save(plan:EndpointPlan):void
  stamp?(endpoint:string):PlanStamp|undefined
  keyStamp?(provider:string):string|undefined
  prepare?(provider:string,revision:number,retained?:{id:string;generation:number}):string|undefined
  currentWrite?(provider:string,stamp:string,expected?:string):boolean
  created?(provider:string,stamp:string,link:{id:string;generation:number}):void
  /** One quota read with the stored key, so the form reports what the key does rather than promises. */
  verify?(ep:EndpointConfig):Promise<{eligible?:boolean;quotaUnknown?:boolean;transientError?:boolean;reason?:string}|unknown>
}

/**
 * pi-ai is a dependency of DSH's adapter, not of this plugin: a bare import fails from here, so
 * look for it beside the DSH packages this plugin already resolves. Its exports are import-only
 * and do not list the generated table, so the file is imported by path.
 */
// Keep DSH-dependent imports on the host. The settings form uses account-plan.ts.
const hostModule=<T,>(id:string):Promise<T>=>import(id) as Promise<T>
const PI_AI_ANCHORS=['@deepseek-ai/dsh-llm-pi-ai/package.json','@deepseek-ai/dsh-llm/package.json'] as const
let cachedDistDirs:readonly string[]|undefined
function piAiDistDirs():readonly string[] {
  if(cachedDistDirs)return cachedDistDirs
  const req=createRequire(import.meta.url),found:string[]=[],seen=new Set<string>()
  for(const anchor of PI_AI_ANCHORS){
    let dir:string
    try{dir=dirname(realpathSync(req.resolve(anchor)))}catch{continue}
    for(;;){
      const dist=join(dir,'node_modules','@earendil-works','pi-ai','dist')
      if(!seen.has(dist)&&(existsSync(join(dist,'models.generated.js'))||existsSync(join(dist,'providers','all.js')))){
        seen.add(dist);found.push(dist)
      }
      const up=dirname(dir)
      if(up===dir)break
      dir=up
    }
  }
  return cachedDistDirs=found
}
function piAiRowsSync(provider:string):unknown[]|undefined {
  const req=createRequire(import.meta.url)
  for(const dist of piAiDistDirs()){
    const table=join(dist,'models.generated.js')
    if(existsSync(table)){
      try{
        const {MODELS}=req(table) as {MODELS?:unknown}
        if(record(MODELS)){
          const rows=Object.hasOwn(MODELS,provider)?MODELS[provider]:undefined
          return record(rows)?Object.values(rows):undefined
        }
      }catch{ /* Try the same installed adapter's provider catalog below. */ }
    }
    const providers=join(dist,'providers','all.js')
    if(existsSync(providers)){
      try{
        const catalog=req(providers) as {getBuiltinModels?(provider:string):unknown}
        const rows=catalog.getBuiltinModels?.(provider)
        if(Array.isArray(rows)&&rows.length)return rows
      }catch{ /* Fall through to async import if needed. */ }
    }
  }
  return undefined
}
async function piAiRows(provider:string):Promise<unknown[]|undefined> {
  const [{createRequire:loadRequire},{dirname:dirOf,join:joinPath},{existsSync:hasFile,realpathSync:realPath},{pathToFileURL:toUrl}]=await Promise.all([
    hostModule<typeof import('node:module')>('node:module'),hostModule<typeof import('node:path')>('node:path'),
    hostModule<typeof import('node:fs')>('node:fs'),hostModule<typeof import('node:url')>('node:url')])
  const req=loadRequire(import.meta.url)
  for(const anchor of PI_AI_ANCHORS){
    let dir:string
    try{dir=dirOf(realPath(req.resolve(anchor)))}catch{continue}
    for(;;){
      const dist=joinPath(dir,'node_modules','@earendil-works','pi-ai','dist')
      const table=joinPath(dist,'models.generated.js')
      if(hasFile(table)){
        try{
          const {MODELS}=await hostModule<{MODELS?:unknown}>(toUrl(table).href)
          if(record(MODELS)){
            const rows=Object.hasOwn(MODELS,provider)?MODELS[provider]:undefined
            return record(rows)?Object.values(rows):undefined
          }
        }catch{ /* Try the same installed adapter's provider catalog below. */ }
      }
      const providers=joinPath(dist,'providers','all.js')
      if(hasFile(providers)){
        const catalog=await hostModule<{getBuiltinModels?(provider:string):unknown}>(toUrl(providers).href)
        const rows=catalog.getBuiltinModels?.(provider)
        return Array.isArray(rows)&&rows.length?rows:undefined
      }
      const up=dirOf(dir)
      if(up===dir)break
      dir=up
    }
  }
  return undefined
}

/** Copy only chat models and wire fields accepted by the host's declared-route schema. */
export function copyChatCatalog(rows:readonly unknown[]):CatalogModel[] {
  return rows.filter(isChatCatalogModel).map(m=>{
    const api=typeof m.api==='string'?m.api:undefined
    const reasoningEfforts=normalizeOfferedEfforts(m)
    const compat=filterOfferedCompat(api,m.compat)
    const input=modalities(m.input)
    return {id:m.id,
      ...typeof m.name==='string'?{name:m.name}:{},...api?{api}:{},
      ...typeof m.baseUrl==='string'?{baseURL:m.baseUrl}:{},
      ...typeof m.contextWindow==='number'?{contextWindow:m.contextWindow}:{},
      ...typeof m.maxTokens==='number'?{maxTokens:m.maxTokens}:{},
      ...reasoningEfforts?{reasoningEfforts}:{},
      ...compat?{compat}:{},
      ...input?{input}:{}}
  })
}

const builtinCatalogCache=new Map<string,readonly CatalogModel[]|undefined>()
/** Synchronous cached lookup of DSH's installed pi-ai catalog for a built-in provider; never mutates settings. */
export function builtinCatalogOf(provider:string):readonly CatalogModel[]|undefined {
  if(builtinCatalogCache.has(provider))return builtinCatalogCache.get(provider)
  let result:readonly CatalogModel[]|undefined
  try{
    const rows=piAiRowsSync(provider)
    result=rows?copyChatCatalog(rows):undefined
  }catch{result=undefined}
  builtinCatalogCache.set(provider,result)
  return result
}

type WithCatalog<T> = T & Pick<StoredProfile,'api'|'baseURL'|'models'>

const UNREADABLE_CATALOG_PROFILES=new WeakSet<object>()
export const isCatalogUnreadable=(profile:unknown):boolean=>!!profile&&typeof profile==='object'&&UNREADABLE_CATALOG_PROFILES.has(profile)

/**
 * Fill omitted api, baseURL and models for a built-in Tier A/B catalog provider from DSH's installed pi-ai table
 * without mutating stored settings. Fails closed if the installed table is missing or disagrees with approved bases.
 */
export function materializeBuiltinProvider<T extends Record<string,unknown>>(
  providerId:string,
  row:T,
  readCatalog:(provider:string)=>readonly CatalogModel[]|undefined=builtinCatalogOf,
):WithCatalog<T> {
  if(!record(row))return row
  const product=getCatalogProfile(providerId.toLowerCase())
  if(!product||(product.tier!=='A'&&product.tier!=='B')||product.defaultProvider!==providerId)return row
  if(row.api!==undefined&&row.api!==product.api)return row
  if(row.baseURL!==undefined){
    const norm=normalizeExactBase(row.baseURL)
    if(!norm||!(product.exactBases as readonly string[]).includes(norm))return row
  }
  if(row.models!==undefined&&!Array.isArray(row.models))return row
  // If a bare/no-URL Tier A/B built-in cannot verify its catalog, block allowBuiltinBare from fabricating exactBases[0]/1214.
  const failClosed=():T=>{
    if(!product.allowBuiltinBare||row.baseURL!==undefined)return row
    const closed={...row,baseURL:''}
    UNREADABLE_CATALOG_PROFILES.add(closed)
    return closed
  }
  const catalog=readCatalog(providerId)
  if(!catalog?.length)return failClosed()
  const apis=new Set<string>(),bases=new Set<string>()
  for(const m of catalog){
    const normBase=normalizeExactBase(m.baseURL)
    if(typeof m.api!=='string'||!m.api||!normBase)return failClosed()
    apis.add(m.api);bases.add(normBase)
  }
  if(apis.size!==1||bases.size!==1)return failClosed()
  const [sharedApi]=apis,[sharedBase]=bases
  if(sharedApi!==product.api||!(product.exactBases as readonly string[]).includes(sharedBase!))return failClosed()
  const byId=new Map(catalog.map(m=>[m.id,m]))
  const overrides=record(row.modelOverrides)?row.modelOverrides:undefined
  const existing=Array.isArray(row.models)?row.models:undefined
  const models=existing&&existing.length>0
    ?existing.map(item=>{
      if(!record(item)||typeof item.id!=='string')return item
      const c=byId.get(item.id.trim())
      if(!c)return item
      return {
        ...item,
        ...(item.name===undefined&&c.name!==undefined?{name:c.name}:{}),
        ...(item.api===undefined&&c.api!==undefined?{api:c.api}:{}),
        ...(item.contextWindow===undefined&&c.contextWindow!==undefined?{contextWindow:c.contextWindow}:{}),
      }
    })
    :catalog.map(c=>{
      const ov=overrides&&Object.hasOwn(overrides,c.id)&&record(overrides[c.id])?overrides[c.id] as Record<string,unknown>:undefined
      return {
        ...(ov?Object.fromEntries(Object.entries(ov).filter(([k,v])=>v!==undefined&&k!=='id'&&k!=='__proto__'&&k!=='constructor'&&k!=='prototype')):{}),
        id:c.id,
        ...(c.name!==undefined&&ov?.name===undefined?{name:c.name}:{}),
        ...(c.api!==undefined&&ov?.api===undefined?{api:c.api}:{}),
        ...(c.contextWindow!==undefined&&ov?.contextWindow===undefined?{contextWindow:c.contextWindow}:{}),
      }
    })
  return {
    ...row,
    ...(row.api===undefined?{api:sharedApi}:{}),
    ...(row.baseURL===undefined?{baseURL:sharedBase}:{}),
    models,
  }
}

export function materializeBuiltinProviders<T extends Record<string,unknown>>(
  rows:Record<string,T>|undefined,
  readCatalog:(provider:string)=>readonly CatalogModel[]|undefined=builtinCatalogOf,
):Record<string,WithCatalog<T>>|undefined {
  if(!rows||typeof rows!=='object')return rows
  let changed=false
  const entries=Object.entries(rows).map(([id,row]):[string,WithCatalog<T>]=>{
    const next=materializeBuiltinProvider(id,row,readCatalog)
    if(next!==row)changed=true
    return [id,next]
  })
  return changed?Object.fromEntries(entries):rows
}

/** Missing or incompatible local catalogs never trigger a network discovery or a settings write. */
export async function catalogOf(provider:string):Promise<CatalogModel[]|undefined> {
  try{
    const rows=await piAiRows(provider)
    return rows?copyChatCatalog(rows):undefined
  }catch{return undefined}
}

// ---- Accounts an older Smart Flash added without these fields (0.2.21 and before) ----

const COMPLETED_FIELDS=['reasoningEfforts','compat','input'] as const
// DSH's settings form shows an absent list or section as empty, and materializes empty nested dicts (e.g. compat.chatTemplateKwargs: {}).
// Inside a record, an explicit `null` or `[]` counts as user-configured; only `undefined` and empty nested records are absent.
const emptyNested=(v:unknown):boolean=>v===undefined||record(v)&&Object.values(v).every(emptyNested)
const absent=(v:unknown):boolean=>v==null||Array.isArray(v)&&v.length===0||record(v)&&Object.values(v).every(emptyNested)
export type SettingsSet={op:'set';path:string[];value:unknown}

/** Settings edits adding to each model of one account what DSH's catalog has for it and the stored entry lacks; [] when complete. */
export function completionOps(route:string,profile:StoredProfile,catalog:readonly CatalogModel[]):SettingsSet[] {
  const api=str(profile.api)
  const byId=new Map(catalog.filter(m=>!api||!m.api||m.api===api).map(m=>[m.id,m]))
  const models=Array.isArray(profile.models)?profile.models as unknown[]:[]
  return models.flatMap((m,i)=>{
    const c=record(m)&&typeof m.id==='string'?byId.get(m.id):undefined
    if(!c||!record(m))return []
    return COMPLETED_FIELDS.flatMap(key=>c[key]!==undefined&&absent(m[key])
      ?[{op:'set' as const,path:['providers',route,'models',String(i),key],value:structuredClone(c[key])}]:[])
  })
}

/** Older copies used the catalog provider, a numbered display name and the matching key reference.
 * DSH derives the same key names for hand-written providers. Leave unrecognized rows for explicit completion. */
export function addedHere(route:string,profile:StoredProfile,bound:readonly string[]):boolean {
  const provider=sourceOf(route,profile),product=DEFAULT_REGISTRY.get(subscriptionOf(route,profile)??'')
  if(!provider||!product||!route.startsWith(provider+'-'))return false
  const n=route.slice(provider.length+1)
  return /^(?:[2-9]|[1-9]\d{1,2})$/.test(n)&&profile.displayName===product.name+' '+n
    &&profile.apiKeyEnv===keyRefOf(route)&&bound.some(ref=>ref.toLowerCase()===route.toLowerCase())
}

/** The catalog provider a second account copies its models from; none for the provider itself. */
function sourceOf(route:string,profile:StoredProfile):string|undefined {
  const sub=subscriptionOf(route,profile),core=coreSubscriptionOf(sub)
  const provider=core?SUBSCRIPTIONS[core].provider:sub?DEFAULT_REGISTRY.get(sub)?.defaultProvider:undefined
  return provider&&provider.toLowerCase()!==route.toLowerCase()?provider:undefined
}

export type ProfileHost={
  /** The llm-pi-ai providers as the user layer stores them, and that section's revision. */
  read():{providers:Record<string,unknown>;revision:number}|undefined
  write(ops:SettingsSet[],revision:number):Promise<void>
  /** Providers Smart Flash endpoints use. */
  bound():string[]
}

/**
 * Add to each second account what DSH's catalog has for its models and the account lacks; nothing else is touched.
 * An account this plugin cannot tell it added is only reported, for the user to confirm (`only` names one they did).
 * @returns the providers left for the user to confirm.
 */
export async function completeAccounts(host:ProfileHost,only?:string):Promise<string[]> {
  const ask:string[]=[]
  let state=host.read()
  for(const route of Object.keys(state?.providers??{})){
    if(only!==undefined&&route!==only)continue
    const profile=state?.providers[route]
    if(!state||!record(profile))continue
    const source=sourceOf(route,profile)
    const catalog=source?await catalogOf(source):undefined
    const ops=catalog?completionOps(route,profile,catalog):[]
    if(!ops.length)continue
    if(only===undefined&&!addedHere(route,profile,host.bound())){ask.push(route);continue}
    try{await host.write(ops,state.revision)}catch(e){if(only!==undefined)throw e/* else left for the next run */}
    // A write moves the revision: read again before the next one.
    state=host.read()
  }
  return ask
}

/** Providers Smart Flash endpoints still point at, deleted ones included: a new account must not inherit them. */
const boundRefs=(host:AccountHost):string[]=>{
  try{return host.read().endpoints.flatMap(e=>e.providerRef?[e.providerRef]:[])}catch{return []}
}

/** Observe one binding without resolving a key or contacting a provider. */
function additionReceipt(host:AccountHost,ep:EndpointConfig,revision:number,stamp=host.stamp?.(ep.id)):AdditionReceipt|undefined{
  const keyStamp=host.keyStamp?.(refOf(ep))
  if(!stamp||stamp.revision!==revision||!keyStamp)return
  const {id}=ep
  const observed=observedAccount({kind:'changePlan',change:{remove:[id]}},
    {endpointPlan:{revision,endpoints:[ep]},editEpochs:{[id]:stamp.generation}})
  if(observed&&observed!=='?')return {id,generation:stamp.generation,keyStamp,observed}
}

/** Host handler for the two account commands; needs no session, so the settings page can call it. An account an endpoint
 * already uses (a first account, or a key pasted again) is only switched on if it was off, then its key is read. */
export async function runAccountCommand(cmd:AccountCommand,host:AccountHost):Promise<unknown> {
  if(cmd.kind==='accountCatalog'){
    if(!cmd.inspectAddition)return {models:await catalogOf(cmd.provider)??null,taken:boundRefs(host)}
    const plan=host.read(),ep=plan.endpoints.find(row=>refOf(row)===cmd.provider.toLowerCase())
    if(ep){
      // The two built-in lines already exist. Record their identity without claiming the line itself.
      if(cmd.prepareKey&&ep.enabled&&coreSubscriptionOf(ep.route)&&ROUTE_DEFAULT_PROVIDERS[ep.route]===cmd.provider){
        const mark=host.stamp?.(ep.id)
        if(mark?.revision===plan.revision){
          const prepared=host.prepare?.(cmd.provider,plan.revision,{id:ep.id,generation:mark.generation})
          if(prepared)return {prepared,retained:{id:ep.id,generation:mark.generation}}
        }
      }
      const addition=additionReceipt(host,ep,plan.revision)
      return addition?{addition,...host.currentWrite?.(cmd.provider,addition.keyStamp,addition.id)?{original:true}:{}}:{}
    }
    if(host.stamp?.('')?.revision!==plan.revision)return {}
    if(cmd.prepareKey){
      const prepared=host.prepare?.(cmd.provider,plan.revision)
      return prepared?{absent:true,prepared}:{absent:true}
    }
    const keyStamp=host.keyStamp?.(cmd.provider)
    return keyStamp?{absent:true,keyStamp,...host.currentWrite?.(cmd.provider,keyStamp)?{original:true}:{}}:{absent:true}
  }
  const inForce=host.read(),used=inForce.endpoints.find(e=>e.route===cmd.route&&refOf(e)===cmd.ref.toLowerCase())
  // A retry verifies an existing link. It cannot recreate a removed link or override a later switch-off.
  if(cmd.expectedEndpoint!==undefined&&(!used?.enabled||used.id!==cmd.expectedEndpoint))throw Error('ACCOUNT_LINK_CHANGED')
  // A lost reply cannot authorize creation. A new secondary account must not reopen a link saved elsewhere.
  if((cmd.preserveDisabled&&!used?.enabled)||(used&&!used.enabled&&cmd.ref!==cmd.source))throw Error('ACCOUNT_LINK_CHANGED')
  const plan=!used?bindEndpoint(inForce,cmd)
    :used.enabled?inForce:{...inForce,endpoints:inForce.endpoints.map(e=>e===used?{...e,enabled:true}:e)}
  const ep=used?plan.endpoints.find(e=>e.id===used.id)!:plan.endpoints.at(-1)!
  host.check(ep)
  if(plan!==inForce)host.save(plan)
  if(!host.verify)return {endpointId:ep.id}
  // Never apply a reply (including a refused key) to an account switched off or replaced during verification.
  const before=host.stamp?.(ep.id)
  if(host.stamp&&(!before||before.revision!==host.read().revision))throw Error('ACCOUNT_LINK_CHANGED')
  const addition=cmd.trackAddition?additionReceipt(host,ep,inForce.revision+Number(plan!==inForce),before):undefined
  if(cmd.prepared&&!used&&addition)host.created?.(cmd.ref,cmd.prepared,addition)
  const result=await verifySaved(ep,host.verify)
  if(before&&host.stamp?.(ep.id)?.generation!==before.generation)throw Error('ACCOUNT_LINK_CHANGED')
  if(addition&&host.keyStamp?.(refOf(ep))!==addition.keyStamp)throw Error('ACCOUNT_LINK_CHANGED')
  return cmd.trackAddition?{...result,...addition?{addition}:{},created:!used}:result
}

async function verifySaved(ep:EndpointConfig,verify:NonNullable<AccountHost['verify']>){
  const done={endpointId:ep.id}
  try{
    const r=await verify(ep) as {eligible?:boolean;prepaid?:boolean;billingUnverified?:boolean;quotaUnknown?:boolean;transientError?:boolean;reason?:string;windows?:{status?:unknown;percent?:unknown}[]}|undefined
    if(r?.transientError===true||(r?.quotaUnknown===true&&!(r.prepaid===true&&r.eligible===true)))return {...done,verified:false,reason:hideSecrets(str(r.reason)??'QUOTA_UNAVAILABLE')}
    if(r?.billingUnverified)return {...done,verified:false,reason:'SUBSCRIPTION_UNPROVEN'}
    // Expired-only windows (all ok and <100%) are still routable, not exhausted.
    const staleOnly=r?.eligible===false&&!r.reason&&Array.isArray(r.windows)&&r.windows.length>0
      &&r.windows.every(w=>w?.status==='ok'&&typeof w.percent==='number'&&w.percent<100)
    return {...done,verified:true,...r?.eligible===false&&!staleOnly?{reason:'QUOTA_LOW'}:{}}
  }catch(e){return {...done,verified:false,reason:hideSecrets(e instanceof Error?e.message:String(e))}}
}
