// DSH owns credentials. Only a configured yes/no is kept in the account picker.
import {PI_AI_NS,keyRefOf,listSources,record,settingsOps,shownName,type AccountPlan,type AccountSource,type DirectoryRow,type Unavailable} from './account-plan.ts'
import {availableCustomRoutes,claimsCustomKey} from './custom-account.ts'
import type {AdditionReceipt} from './account-edit.ts'
import {keyNamed} from './channels-helpers.ts'

export type Res<T>={ok:true;value:T}|{ok:false;error:{code?:string;message?:string}}
export type NsView={ns:string;value?:unknown;user?:unknown;revision:number}
export type AccountRemotes={
  settings:{describe():Promise<Res<{namespaces:NsView[]}>>;mutate(ns:string,ops:unknown[],rev:number|undefined):Promise<Res<unknown>>}
  credentials:{describe?(refs:string[]):Promise<Res<Record<string,{configured:boolean}>>>;set(ref:string,value:string):Promise<Res<unknown>>;unset?(ref:string):Promise<Res<unknown>>}
  llm:{listConfigurableProviders():Promise<Res<DirectoryRow[]>>}
}
/** What the form needs from DSH; tests pass a fake. */
export type AccountsApi={remotes:AccountRemotes;host(command:unknown):Promise<unknown>}
export type Loaded={rows:DirectoryRow[];sources:AccountSource[];unavailable:Unavailable[];routes:string[];names:string[];refs:string[]}

export function unwrap<T>(r:Res<T>|T):T {
  if(r&&typeof r==='object'&&'ok' in r){
    const res=r as Res<T>
    if(res.ok)return res.value
    throw Object.assign(Error('DSH_REFUSED'),{code:res.error.code})
  }
  return r as T
}

export async function loadAccounts(a:AccountsApi,options?:{includeCatalog?:boolean}):Promise<Loaded> {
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
  const {sources,unavailable}=listSources(rows,profiles,elsewhere,options)
  const names=[...rows.map(r=>shownName(r.provider,r.displayName)),...Object.values(profiles).map(p=>(p as {displayName?:unknown})?.displayName).filter((n):n is string=>typeof n==='string')]
  // 「不能再加」 names only providers in the owner's own list: DSH's separate sections (DeepSeek API / Account)
  // hold default settings even when never set up, so naming them listed providers the owner never configured.
  const named=unavailable.filter(u=>Object.hasOwn(profiles,u.route))
  return {rows,sources,unavailable:named,refs:providerRefs(profiles),routes:[...rows.map(r=>r.provider),...Object.keys(profiles)],names}
}


function providerRefs(providers:Record<string,unknown>):string[]{
  return Object.values(providers).flatMap(p=>record(p)&&typeof p.apiKeyEnv==='string'&&keyNamed(p.apiKeyEnv)?[p.apiKeyEnv]:[])
}

/** DSH caps each read at 64. An unreadable state is distinct from a missing key. */
export async function readKeyStates(a:AccountsApi,refs:readonly string[]):Promise<Map<string,boolean>>{
  const states=new Map<string,boolean>(),credentials=a.remotes.credentials
  if(!credentials.describe)return states
  const unique=[...new Set(refs.filter(keyNamed))]
  for(let i=0;i<unique.length;i+=64){
    const batch=unique.slice(i,i+64)
    try{
      const result=unwrap(await credentials.describe(batch))
      for(const ref of batch)if(Object.hasOwn(result,ref)&&typeof result[ref]?.configured==='boolean')
        states.set(ref,result[ref]!.configured)
    }catch{/* Unknown. A retry reads DSH again. */}
  }
  return states
}

const conflict=()=>Object.assign(Error('CONFLICT'),{code:'settings/conflict'})
function providerLayer(layer:unknown){
  if(!record(layer)||layer.providers!==undefined&&!record(layer.providers))throw Error('DSH_REFUSED')
  return layer.providers??{}
}
async function snapshot(a:AccountsApi){
  const described=unwrap(await a.remotes.settings.describe())
  const ns=described.namespaces.find(n=>n.ns===PI_AI_NS)
  if(!ns)throw Error('DSH_REFUSED')
  const providers=providerLayer(ns.value)
  // DSH expands the effective profile with defaults (limits, headers, model compat).
  // Only the user layer describes the actual settings edit.
  const user=ns.user===undefined?providers:providerLayer(ns.user)
  return {providers,user,revision:ns.revision}
}

function otherRef(providers:Record<string,unknown>,ref:string,except?:string){
  const numbered=/^CUSTOM_[1-9]\d{0,2}_API_KEY$/.test(ref)
  return Object.entries(providers).some(([id,p])=>{
    if(id===except)return false
    const named=record(p)?p.apiKeyEnv:undefined
    return numbered?claimsCustomKey(id,named,ref):typeof named==='string'&&named.toUpperCase()===ref.toUpperCase()
  })
}

type CustomNames = Pick<Loaded, 'routes' | 'refs'>

/** Only a fresh, automatically numbered account can move. A saved alias or a fixed
 * preset must keep its own reference. Look up configured flags, never key values. */
async function nextCustomPlan(a:AccountsApi,p:AccountPlan,known:CustomNames,layers:Record<string,unknown>[]):Promise<AccountPlan>{
  if(p.first||p.subscription||p.optIn||p.route!==availableCustomRoutes(known).next().value
    ||p.ref!==keyRefOf(p.route)||p.profile.apiKeyEnv!==p.ref)throw Error('ACCOUNT_KEY_IN_USE')
  const candidates=Array.from(availableCustomRoutes({
    routes:[...known.routes,...layers.flatMap(layer=>Object.keys(layer))],
    refs:[p.ref,...known.refs,...layers.flatMap(providerRefs)],
  }))
  for(let i=0;i<candidates.length;i+=64){
    const routes=candidates.slice(i,i+64)
    const states=await readKeyStates(a,routes.map(keyRefOf))
    for(const route of routes){
      const ref=keyRefOf(route),used=states.get(ref)
      if(used===undefined)throw Error('CANNOT_CHECK_KEY')
      if(!used&&!layers.some(layer=>otherRef(layer,ref)))
        return {...p,route,ref,profile:{...p.profile,apiKeyEnv:ref}}
    }
  }
  throw Error('CUSTOM_SLOTS_FULL')
}

/** Keep the actual destination available to the caller even if the write reply is lost. */
export async function prepareAccountConfig(a:AccountsApi,p:AccountPlan,custom?:CustomNames){
  const {providers,user,revision}=await snapshot(a)
  const layers=[providers,user]
  if(layers.some(layer=>Object.keys(layer).some(k=>k.toLowerCase()===p.route.toLowerCase())))throw conflict()
  const claimed=layers.some(layer=>otherRef(layer,p.ref))
  if(claimed&&!custom)throw Error('ACCOUNT_KEY_IN_USE')
  if(a.remotes.credentials.describe||custom){
    const used=claimed||(await readKeyStates(a,[p.ref])).get(p.ref)
    if(used===undefined)throw Error('CANNOT_CHECK_KEY')
    if(used){
      if(!custom)throw Error('ACCOUNT_KEY_IN_USE')
      p=await nextCustomPlan(a,p,custom,layers)
    }
  }
  const plan=p
  return {plan,save:async()=>{unwrap(await a.remotes.settings.mutate(PI_AI_NS,settingsOps(plan),revision))}}
}

export async function writeAccountConfig(a:AccountsApi,p:AccountPlan):Promise<void>{
  const prepared=await prepareAccountConfig(a,p)
  await prepared.save()
}

// A provider can be edited, moved or replaced between the settings write, saving a key and undo.
// Do not rely on a fresh revision alone: that revision would authorize changing the replacement.
function same(a:unknown,b:unknown):boolean{
  if(a===b)return true
  if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>same(v,b[i]))
  if(!record(a)||!record(b))return false
  return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]))
}

/** Distinguish a confirmed absence from a failed read when retrying cleanup. */
export async function absentProfile(a:AccountsApi,p:Pick<AccountPlan,'route'>){
  const {providers,user}=await snapshot(a)
  return !Object.hasOwn(providers,p.route)&&!Object.hasOwn(user,p.route)
}
export function accountRemoved(a:AccountsApi,p:AccountPlan):Promise<boolean>{
  return absentProfile(a,p).catch(()=>false)
}

/** Re-adding a deleted DSH profile may leave the Smart Flash row intact. Never turn an old one back on.
 * A lost reply does not tell us who created it, so only an acknowledged addition can be undone here. */
export async function linkFirstAccount(a:AccountsApi,p:AccountPlan,track=false,prepared?:string){
  try{
    const view=await a.host({kind:'changePlan',change:{addProvider:p.route},...track?{trackAddition:true}:{},...prepared?{prepared}:{}}) as
      {linkedAccount?:{id:string;generation:number};endpointPlan?:{endpoints?:{id:string;route:string;providerRef?:string}[]}}|undefined
    const joined=view?.endpointPlan?.endpoints?.find(e=>e.route===p.subscription&&e.providerRef===p.route)
    return {existing:false,id:joined?.id,firstGeneration:joined&&view?.linkedAccount?.id===joined.id?view.linkedAccount.generation:undefined}
  }catch(error){
    if(prepared){
      const current=await inspectAddition(a,p),line=current?.addition
      if(current?.original&&line?.keyStamp===prepared)
        return {existing:false,id:line.id,firstGeneration:line.generation}
      throw error
    }
    // The same directory lookup also works on the Models page with no open chat.
    const saved=await a.host({kind:'accountCatalog',provider:p.route}).catch(()=>undefined) as {taken?:string[]}|undefined
    if(!saved?.taken?.includes(p.route))throw error
    return {existing:true,id:undefined}
  }
}

export async function inspectAddition(a:AccountsApi,p:Pick<AccountPlan,'route'>,watchKey=false){
  return await a.host({kind:'accountCatalog',provider:p.route,inspectAddition:true,...watchKey?{watchKey:true}:{}}).catch(()=>undefined) as
    {addition?:AdditionReceipt;absent?:boolean;keyStamp?:string;original?:true}|undefined
}

/** Check both the binding and its credential-change marker. No key material is returned. */
export async function sameAddition(a:AccountsApi,p:Pick<AccountPlan,'route'>,receipt?:AdditionReceipt):Promise<boolean>{
  if(!receipt)return false
  const seen=(await inspectAddition(a,p))?.addition
  return !!seen&&seen.id===receipt.id&&seen.generation===receipt.generation&&seen.observed===receipt.observed&&seen.keyStamp===receipt.keyStamp
}

export async function checkAddedProfile(a:AccountsApi,p:AccountPlan,correcting=false){
  const {providers,user,revision}=await snapshot(a)
  const actual=providers[p.route],saved=user[p.route],expected=settingsOps(p)[0]!.value
  // Only a key correction may keep a renamed row. Undo and the initial write require an exact match.
  const matches=correcting&&record(saved)
    ?same({...saved,displayName:undefined},{...expected,displayName:undefined}):same(saved,expected)
  if(!Object.hasOwn(user,p.route)||!matches
    ||!record(actual)||actual.apiKeyEnv!==p.ref||otherRef(providers,p.ref,p.route)||otherRef(user,p.ref,p.route)
    ||actual.baseURL!==undefined&&actual.baseURL!==p.baseURL||actual.api!==undefined&&actual.api!==p.api
    ||record(actual.headers)&&Object.keys(actual.headers).length)throw conflict()
  return revision
}

export async function addKeyIfOwned(a:AccountsApi,p:AccountPlan,draft:string,replaceRefused=false,onWrite?:()=>void):Promise<void>{
  if(a.remotes.credentials.describe){
    const state=(await readKeyStates(a,[p.ref])).get(p.ref)
    if(state===undefined||state&&!replaceRefused)throw conflict()
  }
  await checkAddedProfile(a,p,replaceRefused)
  onWrite?.()
  unwrap(await a.remotes.credentials.set(p.ref,draft))
}

export async function removeAddedProfile(a:AccountsApi,p:AccountPlan,onLostReply:()=>void):Promise<void>{
  const revision=await checkAddedProfile(a,p)
  const reply=await a.remotes.settings.mutate(PI_AI_NS,[{op:'unset',path:['providers',p.route]}],revision)
    .catch(error=>{onLostReply();throw error})
  // DSH can turn a lost transport reply into a failed result even after applying the write.
  if(!reply.ok&&reply.error.code==='gateway/internal')onLostReply()
  unwrap(reply)
}

export async function clearUnusedKey(a:AccountsApi,p:Pick<AccountPlan,'route'|'ref'>,guard?:{stamp:string;retained?:string}):Promise<void>{
  if(!a.remotes.credentials.unset)throw Error('DSH_REFUSED')
  const {providers,user}=await snapshot(a)
  if([providers,user].some(layer=>Object.hasOwn(layer,p.route)||otherRef(layer,p.ref)))throw conflict()
  if(guard){
    const now=await inspectAddition(a,p)
    if(!now||!now.addition&&!now.absent)throw Error('KEY_CHECK_PENDING')
    const matches=guard.retained
      ?now.addition?.observed===guard.retained&&now.addition.keyStamp===guard.stamp
      :now.absent&&now.keyStamp===guard.stamp
    if(!guard.stamp||!matches)throw conflict()
  }
  unwrap(await a.remotes.credentials.unset(p.ref))
}

export async function stillConfigured(a:AccountsApi,s:AccountSource,copy?:AccountPlan):Promise<boolean>{
  const ref=s.profile.apiKeyEnv
  if(typeof ref!=='string'||!(await readKeyStates(a,[ref])).get(ref))return false
  if(copy){
    // A just-saved copy is a user-layer edit. Recheck ownership and the effective endpoint,
    // without comparing the draft to DSH's expanded defaults for headers and model limits.
    if(copy.route!==s.route||copy.ref!==ref)return false
    try{await checkAddedProfile(a,copy);return true}
    catch(error){if(error instanceof Error&&error.message==='CONFLICT')return false;throw error}
  }
  const {providers}=await snapshot(a)
  return Object.hasOwn(providers,s.route)&&same(providers[s.route],s.profile)
}
