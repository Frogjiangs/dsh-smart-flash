import type {AccountPlan} from './account-plan.ts'
import {accountRemoved,addKeyIfOwned,checkAddedProfile,inspectAddition,readKeyStates,sameAddition,prepareAccountConfig,type AccountsApi,type Loaded} from './account-storage.ts'
import {additionChanged,additionGone,type AdditionState} from './client-account-rollback.ts'
import type {Step} from './client-accounts-parts.tsx'
import {t} from './client-i18n.ts'

/** Routes written whose key or Smart Flash step did not finish, so reopening resumes them. Never holds a key. */
type Unfinished={plan:AccountPlan;key:boolean;flash:boolean;share:boolean;source:string;custom?:boolean;bound?:string;checkedEndpoint?:string;firstGeneration?:number;prepared?:string;verifyOnly?:boolean;unboundStamp?:string;provisional?:boolean;keyWitness?:AdditionState['keyWitness']}
export type AccountSession={id:number;unfinished:Map<string,Unfinished>;writing?:Promise<void>}
const sessions=new WeakMap<AccountsApi,AccountSession>()
let nextSession=0
// A new DSH connection must not inherit another connection's pending writes or draft input.
export function accountSession(api:AccountsApi):AccountSession {
  let current=sessions.get(api)
  if(!current){
    current={id:++nextSession,unfinished:new Map()}
    sessions.set(api,current)
  }
  return current
}

export const unconfirmedSetup=():Step=>({kind:'done',tone:'warn',text:()=>t(
  '无法确认这次保存的结果。没有重复提交，请到「设置 → 模型」核对账号和密钥。',
  'Could not confirm the save. Nothing was submitted again. Check the account and key under Settings → Models.')})

export const profileFound=(p:AccountPlan):Step=>({kind:'fail',retry:'key',text:()=>t(
  `「${p.displayName}」已在 DSH 中，还没有密钥。请核对账号，填好密钥后点「只重试密钥」。`,
  `“${p.displayName}” is already in DSH without an API key. Check the account, enter the key and click “Retry key”.`)})

/** Read both settings layers and the credential state. Seeing the profile alone never proves who wrote it. */
export async function matchingEmptyProfile(a:AccountsApi,p:AccountPlan){
  try{
    await checkAddedProfile(a,p)
    return (await readKeyStates(a,[p.ref])).get(p.ref)===false
  }catch{return false}
}

/** On transport failure DSH may already have written the intended row. Avoid retrying as a new account. */
export async function startProfile(a:AccountsApi,p:AccountPlan,reload:()=>void,custom?:Loaded):Promise<{plan:AccountPlan;provisional:boolean}|Step>{
  let attempted=false
  try{
    const pending=await prepareAccountConfig(a,p,custom)
    p=pending.plan
    attempted=true
    await pending.save()
    return {plan:p,provisional:false}
  }catch(e){
    if(e instanceof Error&&e.message==='CANNOT_CHECK_KEY')return {kind:'fail',retry:'all',text:()=>t(
      '无法确认密钥位置是否空闲，账号尚未保存。请稍后重试。','DSH could not confirm that the key slot is free. Nothing was saved. Try again later.')}
    if(e instanceof Error&&e.message==='CUSTOM_SLOTS_FULL')return {kind:'fail',text:()=>t(
      '自定义账号编号已用完。请到「设置 → 模型」核对已有账号。','All custom account numbers are in use. Check existing accounts in Settings → Models.')}
    if(e instanceof Error&&e.message==='ACCOUNT_KEY_IN_USE')return {kind:'fail',text:()=>t(
      'DSH 已有这把密钥。请到「设置 → 模型」核对已有账号，原密钥已保留。',
      'DSH already has a key for this name. Check the account under Settings → Models. The key was left unchanged.')}
    const conflict=(e as {code?:string})?.code==='settings/conflict'
    // A rejected revision never mutated DSH. A lost reply has to be checked independently.
    if(conflict)reload()
    else if(attempted&&!await accountRemoved(a,p)){
      if(await matchingEmptyProfile(a,p))return {plan:p,provisional:true}
      return unconfirmedSetup()
    }
    return {kind:'fail',retry:'all',text:()=>conflict
      ?t('设置刚被别处改过，没有保存。请重试。','Settings changed elsewhere; nothing was saved. Try again.')
      :t('没有保存，账号还没加上。请重试；还不行就重启 DSH 再加。','Could not save the account. Try again, or restart DSH and retry.')}
  }
}

export const keyFound=(p:AccountPlan):Step=>({kind:'fail',retry:'flash',text:()=>t(
  `「${p.displayName}」在 DSH 中已有密钥，但没收到这次保存的确认。核对后点「只重试接入」，使用 DSH 当前的密钥。`,
  `“${p.displayName}” already has a key in DSH, but the save wasn’t confirmed. Check the account, then click “Retry connect” to use its current key.`)})

export const savedKeyRefused=():Step=>({kind:'done',tone:'warn',text:()=>t(
  'DSH 当前的密钥没通过检查。请到「设置 → 模型」核对账号和密钥。',
  'The current key in DSH failed verification. Check the account and key in Settings → Models.')})

async function presentKey(a:AccountsApi,p:AccountPlan){
  try{
    await checkAddedProfile(a,p)
    return (await readKeyStates(a,[p.ref])).get(p.ref)===true
  }catch{return false}
}

export async function currentKeyMatches(a:AccountsApi,p:AccountPlan,seen:NonNullable<AdditionState['keyWitness']>){
  if(!await presentKey(a,p))return false
  if(seen.line)return sameAddition(a,p,seen.line)
  const now=await inspectAddition(a,p)
  return !!now?.absent&&now.keyStamp===seen.stamp
}

/** A failed response is not proof that DSH rejected a write. Never send a second write automatically. */
export async function saveKeyStep(a:AccountsApi,p:AccountPlan,state:AdditionState,draft:string,connect:boolean):Promise<Step|undefined>{
  if(state.stored&&!await sameAddition(a,p,state.verification))return await accountRemoved(a,p)?additionGone():additionChanged()
  let attempted=false
  try{
    // Arm the host before a new credential write. A missing acknowledgement never receives the marker.
    const armed=connect&&!state.stored&&!state.provisional
      ?await a.host({kind:'accountCatalog',provider:p.route,inspectAddition:true,prepareKey:true}).catch(()=>undefined) as {prepared?:string;retained?:{id:string;generation:number}}|undefined
      :undefined
    await addKeyIfOwned(a,p,draft.trim(),!!state.stored,()=>{attempted=true})
    if(armed?.prepared){
      state.prepared=armed.prepared
      if(armed.retained){state.checkedEndpoint=armed.retained.id;state.firstGeneration=armed.retained.generation}
    }
    state.key=state.stored=true
    delete state.provisional
    return
  }catch{
    if(await accountRemoved(a,p))return additionGone()
    if(state.provisional&&!await matchingEmptyProfile(a,p))return unconfirmedSetup()
    if(a.remotes.credentials.describe){
      const active=(await readKeyStates(a,[p.ref])).get(p.ref)
      if(active===undefined)return unconfirmedSetup()
      if(active){
        if(!attempted||state.stored||!connect||!await presentKey(a,p))return unconfirmedSetup()
        const now=await inspectAddition(a,p,true)
        const stamp=now?.addition?.keyStamp??(now?.absent?now.keyStamp:undefined)
        if(!stamp)return unconfirmedSetup()
        state.keyWitness={stamp,...now?.addition?{line:now.addition}:{}}
        state.key=true
        return keyFound(p)
      }
    }
    return {kind:'fail',retry:'key',text:()=>t(
      `「${p.displayName}」已加上，但密钥没存上。请点「只重试密钥」。`,
      `"${p.displayName}" was added, but the API key could not be saved. Click "Retry key".`)}
  }
}
