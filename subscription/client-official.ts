import {useCallback,useRef,useState} from 'react'
import {followEdit,observedAccount} from './account-edit.ts'
import type {Saves} from './client-cells.tsx'
import {refCell} from './client-endpoints.tsx'
import {isOfficialBalanceRoute,type LiveState,type Mutation} from './client-live.tsx'
import {DEFAULT_REF} from './client-providers.ts'

/** Keep the last click even as the panel closes. An old click cannot approve the current payer by accident. */
export function useOfficialSwitch(live:LiveState,saves:Saves,main:boolean){
  const view=live.view
  const [officialError,setOfficialError]=useState<string|undefined>(undefined)
  const officialWant=useRef<Extract<Mutation,{kind:'setOfficial'}>|null>(null)
  const officialRunning=useRef(false)
  const [officialPending,setOfficialPending]=useState<boolean|undefined>(undefined)
  const clearOfficialError=useCallback(()=>setOfficialError(undefined),[])
  const onSetOfficial=async(on:boolean,targetId?:string)=>{
    const row=on?view?.endpointPlan.endpoints.find(e=>isOfficialBalanceRoute(e.route)&&(targetId===undefined||e.id===targetId)):undefined
    const change=row&&saves.of(refCell(row.id))
    const provider=row&&((change&&(change.state==='saving'||change.state==='failed'&&main)?change.want:row.providerRef)
      ||(view?.channels.find(c=>c.id===row.route)?.defaultProvider??DEFAULT_REF[row.route]))
    officialWant.current={kind:'setOfficial',on,...targetId===undefined||!on?{}:{id:targetId},...provider?{provider}:{}}
    const observed=observedAccount(officialWant.current,view,change?.state==='saving'?change.want:undefined)
    if(observed)officialWant.current.observed=observed
    setOfficialPending(on);setOfficialError(undefined)
    if(officialRunning.current)return
    officialRunning.current=true
    try{
      while(officialWant.current){
        const want=officialWant.current
        officialWant.current=null
        const result=await live.run(want)
        if(officialWant.current&&result.ok)officialWant.current=followEdit(officialWant.current,result.view.editApplied)
        setOfficialError(result.ok?undefined:result.error)
      }
    }finally{officialWant.current=null;officialRunning.current=false;setOfficialPending(undefined)}
  }
  return {officialError,officialPending,onSetOfficial,clearOfficialError}
}
