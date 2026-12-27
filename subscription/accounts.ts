// Host side of a second account: Smart Flash binding, the pi-ai catalog and account completion.
// The planning the settings-page form also uses lives in account-plan.ts and is re-exported here
// unchanged, so the client bundle never reaches the Host loader below.
import type {EndpointConfig,EndpointPlan} from '../src/endpoints.ts'
import {DEFAULT_REGISTRY,isLiveRouteId,isOfficialBalanceRoute} from './channels.ts'
import {ROUTE_DEFAULT_PROVIDERS,coreSubscriptionOf} from './profiles/builtin.ts'
import {hideSecrets} from './secret-shape.ts'
import {
  SUBSCRIPTIONS,chooseProtocol,keyProblem,keyRefOf,listSources,modalities,planAccount,record,settingsOps,str,
  subscriptionOf,suggestName,
  type AccountPlan,type AccountRoute,type AccountSource,type CatalogModel,type DirectoryRow,type StoredProfile,type Unavailable,
} from './account-plan.ts'

export {SUBSCRIPTIONS,chooseProtocol,keyProblem,keyRefOf,listSources,planAccount,settingsOps,subscriptionOf,suggestName}
export type {AccountPlan,AccountSource,CatalogModel,DirectoryRow,Unavailable}

/** Wire-compat switches that dsh-llm-pi-ai offers on declared routes, by protocol (excludes withheld vendor-only fields). */
const COMPLETIONS_COMPAT=new Set([
  'supportsStore','supportsDeveloperRole','supportsReasoningEffort','supportsUsageInStreaming','supportsFinishReason',
  'maxTokensField','requiresToolResultName','requiresAssistantAfterToolResult','requiresNonNullAssistantContent',
  'requiresToolsWithToolHistory','requiresThinkingAsText','requiresReasoningContentOnAssistantMessages','thinkingFormat',
  'chatTemplateKwargs','chatTemplateArgs','supportsThinkingTokenBudget','thinkingTokenBudgetField','vllmPriority',
  'supportsStrictMode','cacheControlFormat','promptCacheKeyMode','supportsLongCacheRetention',
])
const RESPONSES_COMPAT=new Set(['supportsDeveloperRole','supportsMaxOutputTokens','supportsStrictMode','promptCacheKeyMode','supportsLongCacheRetention'])
const ANTHROPIC_COMPAT=new Set([
  'supportsEagerToolInputStreaming','supportsLongCacheRetention','supportsCacheControlOnTools','supportsTemperature',
  'forceAdaptiveThinking','allowEmptySignature','supportsStrictTools','supportsMessageThreads',
  'supportsMidConvoSystemMessages','supportsMidConvoToolChanges',
])
const STRICT_ONLY_COMPAT=new Set(['supportsStrictMode'])
const OFFERED_COMPAT:Readonly<Record<string,ReadonlySet<string>>>={
  'openai-completions':COMPLETIONS_COMPAT,
  'openai-responses':RESPONSES_COMPAT,
  'azure-openai-responses':RESPONSES_COMPAT,
  'openai-codex-responses':RESPONSES_COMPAT,
  'anthropic-messages':ANTHROPIC_COMPAT,
  'bedrock-converse-stream':STRICT_ONLY_COMPAT,
  'mistral-conversations':STRICT_ONLY_COMPAT,
  'google-generative-ai':STRICT_ONLY_COMPAT,
  'google-vertex':STRICT_ONLY_COMPAT,
}

/** Convert pi-ai's thinkingLevelMap (where null means unsupported) to DSH reasoningEfforts (omitting unsupported levels). */
function effortsOf(m:Record<string,unknown>):Record<string,string>|undefined {
  if(m.reasoning!==true||!record(m.thinkingLevelMap))return undefined
  const out:Record<string,string>={}
  let hasNonOff=false
  for(const [level,wire] of Object.entries(m.thinkingLevelMap)){
    if(typeof wire==='string'&&wire.length>0){
      out[level]=wire
      if(level!=='off')hasNonOff=true
    }
  }
  return hasNonOff?out:undefined
}

/** Keep only the compat fields dsh-llm-pi-ai allows on a declared route for `api`. */
function compatOf(api:string|undefined,raw:unknown):Record<string,unknown>|undefined {
  if(!api||!record(raw))return undefined
  const allowed=OFFERED_COMPAT[api]
  if(!allowed)return undefined
  const out:Record<string,unknown>={}
  for(const [k,v] of Object.entries(raw)){
    if(!allowed.has(k)||v==null)continue
    if(record(v)&&Object.keys(v).length===0)continue
    out[k]=v
  }
  return Object.keys(out).length?out:undefined
}

// ---- Smart Flash binding (Host side) ----

export type BindAccount={kind:'bindAccount';route:AccountRoute;ref:string;label:string;source:string;share:boolean}
export type AccountCatalog={kind:'accountCatalog';provider:string}
export type AccountCommand=BindAccount|AccountCatalog

export function isAccountCommand(v:unknown):v is AccountCommand {
  if(!record(v))return false
  if(v.kind==='accountCatalog')return typeof v.provider==='string'&&/^[a-z0-9._-]{1,64}$/i.test(v.provider)
  // A second account is a subscription: the official balance is turned on only by its own switch.
  return v.kind==='bindAccount'&&isLiveRouteId(v.route)&&!isOfficialBalanceRoute(v.route)&&typeof v.ref==='string'&&
    typeof v.label==='string'&&typeof v.source==='string'&&typeof v.share==='boolean'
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
async function piAiTable():Promise<Record<string,unknown>> {
  const [{createRequire},{dirname,join},{existsSync,realpathSync},{pathToFileURL}]=await Promise.all([
    hostModule<typeof import('node:module')>('node:module'),hostModule<typeof import('node:path')>('node:path'),
    hostModule<typeof import('node:fs')>('node:fs'),hostModule<typeof import('node:url')>('node:url')])
  const req=createRequire(import.meta.url)
  for(const anchor of ['@deepseek-ai/dsh-llm-pi-ai/package.json','@deepseek-ai/dsh-llm/package.json']){
    let dir:string
    try{dir=dirname(realpathSync(req.resolve(anchor)))}catch{continue}
    for(;;){
      const file=join(dir,'node_modules','@earendil-works','pi-ai','dist','models.generated.js')
      if(existsSync(file)){
        const mod=await import(pathToFileURL(file).href) as {MODELS?:unknown}
        if(record(mod.MODELS))return mod.MODELS
      }
      const up=dirname(dir)
      if(up===dir)break
      dir=up
    }
  }
  throw Error('PI_AI_UNAVAILABLE')
}

/** The installed chat models of one pi-ai provider, with the protocol and address of each. */
export async function catalogOf(provider:string):Promise<CatalogModel[]|undefined> {
  try{
    const table=await piAiTable()
    const rows=table[provider]
    if(!record(rows))return undefined
    return Object.values(rows).filter(record).filter(m=>typeof m.id==='string'&&m.type!=='classifier').map(m=>{
      const api=typeof m.api==='string'?m.api:undefined
      const reasoningEfforts=effortsOf(m)
      const compat=compatOf(api,m.compat)
      return {id:String(m.id),
        ...typeof m.name==='string'?{name:m.name}:{},...api?{api}:{},
        ...typeof m.baseUrl==='string'?{baseURL:m.baseUrl}:{},
        ...typeof m.contextWindow==='number'?{contextWindow:m.contextWindow}:{},
        ...typeof m.maxTokens==='number'?{maxTokens:m.maxTokens}:{},
        ...reasoningEfforts?{reasoningEfforts}:{},
        ...compat?{compat}:{},
        ...modalities(m.input)?{input:modalities(m.input)!}:{}}
    })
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

/** Whether this plugin added the account: the key name it gives one, and a Smart Flash endpoint using it. */
export function addedHere(route:string,profile:StoredProfile,bound:readonly string[]):boolean {
  return profile.apiKeyEnv===keyRefOf(route)&&bound.some(ref=>ref.toLowerCase()===route.toLowerCase())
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

/** Host handler for the two account commands; needs no session, so the settings page can call it. An account an endpoint
 * already uses (a first account, or a key pasted again) is only switched on if it was off, then its key is read. */
export async function runAccountCommand(cmd:AccountCommand,host:AccountHost):Promise<unknown> {
  if(cmd.kind==='accountCatalog')return {models:await catalogOf(cmd.provider)??null,taken:boundRefs(host)}
  const inForce=host.read(),used=inForce.endpoints.find(e=>e.route===cmd.route&&refOf(e)===cmd.ref.toLowerCase())
  const plan=!used?bindEndpoint(inForce,cmd)
    :used.enabled?inForce:{...inForce,endpoints:inForce.endpoints.map(e=>e===used?{...e,enabled:true}:e)}
  const ep=used?plan.endpoints.find(e=>e.id===used.id)!:plan.endpoints.at(-1)!
  host.check(ep)
  if(plan!==inForce)host.save(plan)
  const done={endpointId:ep.id}
  if(!host.verify)return done
  try{
    const r=await host.verify(ep) as {eligible?:boolean;quotaUnknown?:boolean;transientError?:boolean;reason?:string;windows?:{status?:unknown;percent?:unknown}[]}|undefined
    if(r?.transientError===true||r?.quotaUnknown===true)return {...done,verified:false,reason:hideSecrets(str(r.reason)??'QUOTA_UNAVAILABLE')}
    // Expired-only windows (all ok and <100%) are still routable, not exhausted.
    const staleOnly=r?.eligible===false&&!r.reason&&Array.isArray(r.windows)&&r.windows.length>0
      &&r.windows.every(w=>w?.status==='ok'&&typeof w.percent==='number'&&w.percent<100)
    return {...done,verified:true,...r?.eligible===false&&!staleOnly?{reason:'QUOTA_LOW'}:{}}
  }catch(e){return {...done,verified:false,reason:hideSecrets(e instanceof Error?e.message:String(e))}}
}
