import {useState} from 'react'
import type {AccountPlan} from './account-plan.ts'
import {absentProfile,clearUnusedKey,readKeyStates,type AccountsApi} from './account-storage.ts'
import {cleanupIdentity,type AdditionState} from './client-account-rollback.ts'
import type {Step} from './client-accounts-parts.tsx'
import {t} from './client-i18n.ts'

// A closed dialog can leave an unreferenced key. Keep only its identity, in this window.
type Pending=Pick<AccountPlan,'ref'|'route'|'displayName'>&{stamp:string;retained?:string}
const pending=new WeakMap<AccountsApi,Map<string,Pending>>()

export function forgetCleanup(a:AccountsApi,route:string){
  pending.get(a)?.delete(route)
}

export function rememberCleanup(a:AccountsApi,p:AccountPlan,state:AdditionState,result:Step){
  const guard=cleanupIdentity(p,state)
  if(!guard)return
  const rows=pending.get(a)??new Map<string,Pending>()
  if(result.kind==='fail'&&(state.removed||state.removalUnconfirmed)){
    rows.set(p.route,{route:p.route,ref:p.ref,displayName:p.displayName,...guard})
    pending.set(a,rows)
  }else if(rows.get(p.route)?.stamp===guard.stamp)rows.delete(p.route)
}

const messages={
  gone:()=>t('原密钥已不在 DSH 里。','The original key is already gone.'),
  cleared:()=>t('原密钥已清除，可以重新添加账号。','Original key cleared. You can add the account again.'),
  changed:()=>t('账号或密钥有变动，已停止清理。请到「设置 → 模型」核对。','The account or key changed. Cleanup stopped. Check Settings → Models.'),
  retry:()=>t('暂时无法确认清理结果。请重试，仍失败请到「设置 → 模型」核对。','Could not confirm cleanup. Try again or check Settings → Models.'),
}
async function retry(a:AccountsApi,row:Pending):Promise<keyof typeof messages>{
  if(pending.get(a)?.get(row.route)!==row)return 'changed'
  try{
    if(!await absentProfile(a,row))return 'changed'
    const set=(await readKeyStates(a,[row.ref])).get(row.ref)
    if(set===undefined)return 'retry'
    if(!set)return 'gone'
    await clearUnusedKey(a,row,row)
    return 'cleared'
  }catch(e){return (e as {code?:string})?.code==='settings/conflict'?'changed':'retry'}
}

type Props={api:AccountsApi;busy:boolean;once:(run:()=>Promise<void>)=>Promise<void>;onBusy:(v:boolean)=>void;onChanged?:()=>void}

export function AccountCleanup({api:a,busy,once,onBusy,onChanged}:Props){
  const [notice,setNotice]=useState<{row:Pending;message:keyof typeof messages}>()
  const entries=Array.from(pending.get(a)?.values()??[])
  async function run(item:Pending){
    onBusy(true)
    try{
      const message=await retry(a,item),rows=pending.get(a)
      if(message!=='retry'&&rows?.get(item.route)===item)rows.delete(item.route)
      setNotice({row:item,message})
      if(message==='cleared'||message==='gone')onChanged?.()
    }finally{onBusy(false)}
  }
  if(!entries.length&&!notice)return null
  return <div className="sfl-acc-note">
    {notice&&<div role="status" data-sfl="acc-cleanup-status">{notice.row.displayName} · {messages[notice.message]()}</div>}
    {entries.map(row=><div key={row.route}>{t(`上次删除「${row.displayName}」时，未能确认原密钥是否已清除。`,`When removing “${row.displayName}”, we could not confirm that the original key was cleared.`)}{' '}
      <button type="button" className="sfl-acc-link" data-sfl="acc-cleanup" disabled={busy}
        aria-label={t(`核对并清理「${row.displayName}」的原密钥`,`Check and clear the original key for “${row.displayName}”`)}
        onClick={()=>void once(()=>run(row))}>{t('核对并清理原密钥','Check and clear original key')}</button></div>)}
  </div>
}
