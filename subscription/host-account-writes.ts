import { randomUUID } from 'node:crypto'
import type { EndpointStore } from '../src/endpoints.ts'
import type { Providers } from './host-providers-helpers.ts'
import type { Lines } from './lines.ts'

type WriteDeps={
  ctx:{on(event:'credentials/reference-updated',listener:(ref:string)=>void):void}
  providers:Providers
  store:Pick<EndpointStore,'planStamp'>
  lines:Pick<Lines,'endpointPlan'|'onPlanChanged'>
}

type LineIdentity={id:string;generation:number}
type Write={ref:string;stamp:string;setup?:{waiting:boolean;revision:number;line?:LineIdentity}}

/** Only this host can tie one observed credential write to its own line creation.
 * No API key, client draft or marker is written to disk. */
export function accountWrites({ctx,providers,store,lines}:WriteDeps){
  const pending=new Map<string,Write>()
  let watching=false
  const current=(provider:string)=>pending.get(provider.toLowerCase())
  function keyStamp(provider:string){
    const entry=current(provider)
    return entry?.setup?.waiting?undefined:entry?.stamp
  }
  function rememberWrite(provider:string,revision?:number,line?:LineIdentity){
    const id=provider.toLowerCase(),ref=providers()?.[provider]?.apiKeyEnv
    if(typeof ref!=='string'||!ref){pending.delete(id);return}
    if(!watching){
      ctx.on('credentials/reference-updated',changed=>{
        for(const [k,entry] of pending)if(entry.ref===String(changed).toUpperCase()){
          if(entry.setup?.waiting)entry.setup.waiting=false
          else pending.delete(k)
        }
      })
      // Only carry an unbound marker across consecutive plans that still have no row for this provider.
      // A missed revision could hide an intervening link and removal.
      lines.onPlanChanged?.(()=>{
        const plan=lines.endpointPlan()
        const linked=new Set(plan.endpoints.map(e=>e.providerRef?.toLowerCase()))
        for(const [id,{setup}] of pending){
          if(setup&&!setup.line&&plan.revision===setup.revision+1&&!linked.has(id))setup.revision=plan.revision
        }
      })
      watching=true
    }
    const stamp=randomUUID()
    pending.delete(id)
    pending.set(id,{ref:ref.toUpperCase(),stamp,...revision===undefined?{}:{setup:{revision,waiting:true,...line?{line}:{}}}})
    if(pending.size>256)pending.delete(pending.keys().next().value!)
    return stamp
  }
  function prepare(provider:string,revision:number,retained?:LineIdentity){
    const prior=current(provider),mark=store.planStamp?.(retained?.id)
    if(prior&&!prior.setup?.waiting||mark?.revision!==revision||retained&&mark.generation!==retained.generation)return
    return rememberWrite(provider,revision,retained)
  }
  function valid(provider:string,stamp:string,expected?:string){
    const entry=current(provider),s=entry?.setup
    const ref=providers()?.[provider]?.apiKeyEnv
    if(!entry||!s||s.waiting||stamp!==entry.stamp||typeof ref!=='string'||ref.toUpperCase()!==entry.ref)return false
    const mark=store.planStamp?.(expected)
    if(!mark||mark.revision!==lines.endpointPlan().revision)return false
    return s.line
      ?s.line.id===expected&&s.line.generation===mark.generation&&lines.endpointPlan().endpoints.some(e=>e.id===expected&&e.enabled)
      :expected===undefined&&s.revision===mark.revision
  }
  function track(provider:string,prepared?:string,expected?:string){
    if(prepared===undefined){rememberWrite(provider);return}
    if(!valid(provider,prepared,expected))throw Error('ACCOUNT_LINK_CHANGED')
  }
  function created(provider:string,prepared:string,link:LineIdentity){
    const entry=current(provider)
    if(entry?.stamp===prepared&&entry.setup&&!entry.setup.waiting&&!entry.setup.line)
      entry.setup.line={id:link.id,generation:link.generation}
  }
  return {keyStamp,rememberWrite,prepare,valid,track,created}
}
