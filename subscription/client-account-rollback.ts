import {ACCOUNT_CHANGED,type AdditionReceipt} from './account-edit.ts'
import type {AccountPlan} from './account-plan.ts'
import {absentProfile,checkAddedProfile,clearUnusedKey,inspectAddition,readKeyStates,removeAddedProfile,type AccountsApi} from './account-storage.ts'
import type {AccountCheck,Step} from './client-accounts-parts.tsx'
import {t} from './client-i18n.ts'

export type AdditionState={
  plan?:AccountPlan;key?:boolean;stored?:boolean;bound?:string;checkedEndpoint?:string;removed?:boolean
  prepared?:string;verifyOnly?:boolean;firstGeneration?:number;addition?:AdditionReceipt;unlinked?:boolean;unboundStamp?:string
  keyRemovalPending?:boolean;removalUnconfirmed?:boolean;verification?:AdditionReceipt;provisional?:boolean
  /** Observed after a lost key write. This is not authority to change or delete it. */
  keyWitness?:{stamp:string;line?:AdditionReceipt}
}

/** A verified key alone is not evidence that this form created the binding. */
export function rememberAddition(state:AdditionState,p:AccountPlan,bound:AccountCheck,verifyOnly:boolean){
  // The line now exists. Corrections use its receipt, never the earlier unbound-key marker.
  delete state.unboundStamp
  delete state.prepared
  const receipt=bound.addition
  const ours=p.first
    ?!p.optIn||state.bound===receipt?.id&&state.firstGeneration===receipt?.generation
    :bound.created||state.addition?.observed===receipt?.observed
  // A verified row can identify the refused key even when the create reply was lost.
  // It only permits correcting that key. Undo still requires evidence that this form created the line.
  state.verification=receipt?.id===bound.endpointId?receipt:undefined
  state.addition=!verifyOnly&&ours?state.verification:undefined
  state.checkedEndpoint=bound.endpointId
  if(bound.endpointId&&!verifyOnly&&(!p.first||p.optIn))state.bound=bound.endpointId
}

/** Offer a direct undo only for the new provider, line and key acknowledged by this setup. */
export function canUndoNewAccount(api:AccountsApi,state:AdditionState,prepared?:string):boolean{
  const {plan,stored,addition,bound}=state
  return !!(plan?.first&&plan.optIn&&stored&&prepared&&addition?.keyStamp===prepared&&addition.id===bound
    &&api.remotes.credentials.describe&&api.remotes.credentials.unset)
}

export const additionChanged=():Step=>({kind:'done',tone:'warn',text:()=>t(
  '账号或密钥已更改，或无法确认仍是这次添加的账号。已停止操作，请到「设置 → 模型」核对。',
  'This account or key changed, or this addition could not be confirmed. Stopped. Check Settings → Models.')})
export const additionGone=():Step=>({kind:'done',tone:'warn',text:()=>t(
  '账号已在别处删除。本次没有再改动密钥。','The account was deleted elsewhere. No further changes were made to the key.')})

/** A refused bind can leave an account and key in DSH without creating a line. */
export async function unboundKeyStamp(a:AccountsApi,p:AccountPlan){
  const current=await inspectAddition(a,p)
  return current?.absent?current.keyStamp:undefined
}

/** A built-in first account keeps its default line. Its original receipt must still match. */
export function cleanupIdentity(p:AccountPlan,state:AdditionState){
  const proof=state.addition,stamp=proof?.keyStamp??state.unboundStamp
  if(!state.stored||state.provisional||state.keyWitness||!stamp||state.bound)return
  if(state.unlinked)return {stamp}
  if(p.first&&!p.optIn&&proof?.observed&&proof.id===state.checkedEndpoint)return {stamp,retained:proof.observed}
}

/** Reconnect only to the exact write prepared before sending the key. Never adopt a later key or row. */
export async function resumeBinding(a:AccountsApi,p:AccountPlan,state:AdditionState){
  if(!state.prepared||state.unlinked||state.removed)return 'ok'
  const current=await inspectAddition(a,p)
  if(!current)return 'unavailable'
  const r=current.addition
  if(!current.original||state.prepared!==(r?.keyStamp??current.keyStamp))return 'changed'
  const expected=state.checkedEndpoint??state.bound
  if((expected&&r?.id!==expected)||(state.firstGeneration!==undefined&&r?.generation!==state.firstGeneration))return 'changed'
  try{await checkAddedProfile(a,p)}catch(e){return (e as {code?:string})?.code==='settings/conflict'?'changed':'unavailable'}
  if(r){
    state.addition=state.verification=r
    state.checkedEndpoint=r.id
    if(!p.first||p.optIn)state.bound=r.id
    state.firstGeneration=r.generation
    delete state.unboundStamp
  }else if(current.absent&&!state.bound&&!state.checkedEndpoint){
    state.unboundStamp=state.prepared
  }else return 'changed'
  delete state.verifyOnly
  return 'ok'
}

/** A stale dialog must stop before deleting settings or credentials, including after losing a reply. */
export async function takeBackAddition(a:AccountsApi,p:AccountPlan,state:AdditionState,undo:boolean,onChanged?:()=>void):Promise<Step>{
  if(state.provisional||state.keyWitness)return additionChanged()
  const added=undo?{added:true as const}:{}
  const waiting=():Step=>({kind:'fail',retry:'remove',...added,text:()=>t(
    '暂时无法核对账号和密钥。请恢复连接后重试。','Could not check the account and key. Reconnect and try again.')})
  if(state.prepared&&!state.unlinked&&!state.removed){
    const resumed=await resumeBinding(a,p,state)
    if(resumed!=='ok')return resumed==='changed'?additionChanged():waiting()
    // The original receipt now identifies the line, even if its removal reply is lost.
    delete state.prepared
  }
  const missing=!state.removed&&await absentProfile(a,p).catch(()=>undefined)
  if(missing===undefined)return waiting()
  // The profile write may have succeeded despite a lost reply. Resume only the guarded credential step.
  if(missing&&state.removalUnconfirmed&&cleanupIdentity(p,state))state.removed=true
  const gone=missing&&!state.removed
  const proof=state.addition,stamp=proof?.keyStamp??state.unboundStamp
  if(gone&&!state.bound)return additionGone()
  if(!gone&&!state.removed&&!state.stored&&a.remotes.credentials.describe&&(await readKeyStates(a,[p.ref])).get(p.ref)!==false)return additionChanged()
  if(!state.removed&&!state.unlinked){
    const current=await inspectAddition(a,p)
    if(!current&&stamp&&!gone)return waiting()
    if(current?.absent){
      if(gone)return additionGone()
      // After someone removed just the line, finish only our own DSH edit. Never remove a reused line ID.
      if(!proof&&(state.bound||state.checkedEndpoint||undo))return additionChanged()
      if(state.stored&&(!stamp||current.keyStamp!==stamp))return additionChanged()
      state.unlinked=true
      delete state.bound
    }else if(!gone&&(!proof||current?.addition?.observed!==proof.observed||current.addition.keyStamp!==proof.keyStamp)){
      return additionChanged()
    }
    // With the DSH profile already gone we may still remove our original orphaned line.
    // The host checks its exact generation. No setting or key will be touched.
  }
  if(state.bound)try{
    if(!proof||proof.id!==state.bound)return additionChanged()
    if(!gone)await checkAddedProfile(a,p)
    await a.host({kind:'changePlan',observed:proof.observed,
      change:{remove:[state.bound],seen:[p.route],...gone?{}:{keyStamp:proof.keyStamp}}})
    state.unlinked=true
    delete state.bound
    delete state.checkedEndpoint
    onChanged?.()
  }catch(e){
    if((e instanceof Error&&e.message.includes(ACCOUNT_CHANGED))||(e as {code?:string})?.code==='settings/conflict')return additionChanged()
    return {kind:'fail',retry:'remove',...added,text:()=>t(
      '未能确认线路是否移除，已保留 DSH 账号和密钥。请核对后重试。',
      'Could not confirm removal of the line. The DSH account and key were kept. Check the line before retrying.')}
  }
  if(gone)return additionGone()
  if(!state.removed)try{
    if(state.unlinked){
      const current=await inspectAddition(a,p)
      if(!current||!current.absent&&!current.addition)return waiting()
      if(!current?.absent||state.stored&&(!stamp||current.keyStamp!==stamp))return additionChanged()
    }
    await removeAddedProfile(a,p,()=>{state.removalUnconfirmed=true})
    state.removed=true
    onChanged?.()
  }catch(e){
    if((e as {code?:string})?.code==='settings/rejected')delete state.removalUnconfirmed
    if((e as {code?:string})?.code==='settings/conflict'){
      delete state.removalUnconfirmed
      // A different setting can race the write. Only offer retry for our unchanged profile.
      try{await checkAddedProfile(a,p)}catch{return additionChanged()}
    }
    if(state.removalUnconfirmed)return {kind:'fail',retry:'remove',...added,text:()=>t(
      '没收到删除确认。请重试，核对账号后再清理原密钥。','Deletion was not confirmed. Retry to check the account before clearing its original key.')}
    return {kind:'fail',retry:'remove',...added,text:()=>t(
      '没能删除账号，请重试或到「设置 → 模型」核对。','Could not delete the account. Try again or check Settings → Models.')}
  }
  if(state.stored)try{
    const guard=cleanupIdentity(p,state)
    if(!guard)return additionChanged()
    if(state.keyRemovalPending&&(await readKeyStates(a,[p.ref])).get(p.ref)===false){
      if(!await absentProfile(a,p))return additionChanged()
      return {kind:'done',tone:'ok',text:()=>t('账号已删除，原密钥已不在 DSH 里。','Account deleted. The original key is already gone.')}
    }
    await clearUnusedKey(a,p,guard)
  }catch(e){
    if((e as {code?:string})?.code==='settings/conflict')return additionChanged()
    if(state.removalUnconfirmed&&!state.keyRemovalPending&&e instanceof Error&&e.message==='KEY_CHECK_PENDING')return waiting()
    state.keyRemovalPending=true
    return {kind:'fail',retry:'unset',text:()=>t(
      '账号已删除，但密钥还在 DSH 里或删除结果未确认。请点「只重试删密钥」。',
      'Account deleted. Key removal could not be confirmed. Click “Retry delete key”.')}
  }
  return {kind:'done',tone:'ok',text:()=>undo?t(`已撤销，「${p.displayName}」没有加上，密钥也删了。`,`Undone. "${p.displayName}" was not added and its API key was removed.`):t(`已删除「${p.displayName}」。`,`Deleted "${p.displayName}".`)}
}
