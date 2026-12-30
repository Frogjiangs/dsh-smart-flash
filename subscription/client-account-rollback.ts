import {ACCOUNT_CHANGED,type AdditionReceipt} from './account-edit.ts'
import type {AccountPlan} from './account-plan.ts'
import {accountRemoved,checkAddedProfile,clearUnusedKey,inspectAddition,readKeyStates,removeAddedProfile,type AccountsApi} from './account-storage.ts'
import type {AccountCheck,Step} from './client-accounts-parts.tsx'
import {t} from './client-i18n.ts'

export type AdditionState={
  plan?:AccountPlan;key?:boolean;stored?:boolean;bound?:string;checkedEndpoint?:string;removed?:boolean
  verifyOnly?:boolean;firstGeneration?:number;addition?:AdditionReceipt;unlinked?:boolean;unboundStamp?:string
  removalUnconfirmed?:boolean;verification?:AdditionReceipt
}

/** A verified key alone is not evidence that this form created the binding. */
export function rememberAddition(state:AdditionState,p:AccountPlan,bound:AccountCheck,verifyOnly:boolean){
  // The line now exists. Corrections use its receipt, never the earlier unbound-key marker.
  delete state.unboundStamp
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

/** A stale dialog must stop before deleting settings or credentials, including after losing a reply. */
export async function takeBackAddition(a:AccountsApi,p:AccountPlan,state:AdditionState,undo:boolean,onChanged?:()=>void):Promise<Step>{
  const added=undo?{added:true as const}:{}
  const missing=!state.removed&&await accountRemoved(a,p)
  // The profile write may have succeeded despite a lost reply. Resume only the guarded credential step.
  if(missing&&state.removalUnconfirmed&&state.unlinked&&state.stored)state.removed=true
  const gone=missing&&!state.removed
  const proof=state.addition,stamp=proof?.keyStamp??state.unboundStamp
  if(gone&&!state.bound)return additionGone()
  if(!gone&&!state.removed&&!state.stored&&a.remotes.credentials.describe&&(await readKeyStates(a,[p.ref])).get(p.ref)!==false)return additionChanged()
  if(!state.removed&&!state.unlinked){
    const current=await inspectAddition(a,p)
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
      if(!current?.absent||state.stored&&(!stamp||current.keyStamp!==stamp))return additionChanged()
    }
    await removeAddedProfile(a,p,()=>{state.removalUnconfirmed=true})
    state.removed=true
    onChanged?.()
  }catch(e){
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
  if(state.stored){
    const current=await inspectAddition(a,p)
    if(!stamp||(state.unlinked?(!current?.absent||current.keyStamp!==stamp):
      (!proof||current?.addition?.observed!==proof.observed||current.addition.keyStamp!==stamp)))return additionChanged()
  }
  if(state.stored)try{await clearUnusedKey(a,p)}catch{
    return {kind:'fail',retry:'unset',text:()=>t(
      '账号已删除，但密钥还在 DSH 里或删除结果未确认。请点「只重试删密钥」。',
      'Account deleted. Key removal could not be confirmed. Click “Retry delete key”.')}
  }
  return {kind:'done',tone:'ok',text:()=>undo?t(`已撤销，「${p.displayName}」没有加上，密钥也删了。`,`Undone. "${p.displayName}" was not added and its API key was removed.`):t(`已删除「${p.displayName}」。`,`Deleted "${p.displayName}".`)}
}
