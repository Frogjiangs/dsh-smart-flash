import {it,expect,vi} from 'vitest'
import {runAccountCommand} from '../../../subscription/accounts.ts'
import {accountWrites} from '../../../subscription/host-account-writes.ts'
import {linkFirstAccount,type AccountsApi} from '../../../subscription/account-storage.ts'
import {takeBackAddition,type AdditionState} from '../../../subscription/client-account-rollback.ts'
import type {AccountPlan} from '../../../subscription/account-plan.ts'

const ref='STEP_TEST',route='stepfun-step-plan-cn',url='https://api.stepfun.com/step_plan/v1'
const profile={apiKeyEnv:ref,baseURL:url,api:'openai-completions',displayName:'Step',models:[{id:'deepseek-v4.1-flash'}]}
const plan:AccountPlan={displayName:'Step',profile,route,ref,baseURL:url,api:profile.api,dropped:[],first:true,optIn:true,subscription:'stepfun-step-plan-cn'}
const receipt={observed:'row-4',generation:4,id:'step-1',keyStamp:'mine'}

function tracker(){
  let rev=1,changed:(ref:string)=>void=()=>{},updated:()=>void=()=>{}
  let endpoints:{id:string;enabled:boolean;providerRef:string}[]=[]
  const writes=accountWrites({
    ctx:{on:(_name:string,f:typeof changed)=>{changed=f}},
    providers:()=>({[route]:profile}),
    store:{planStamp:()=>({revision:rev,generation:4})},
    lines:{endpointPlan:()=>({revision:rev,endpoints}),onPlanChanged:(f:()=>void)=>{updated=f}},
  } as never)
  return {writes,write:()=>changed(ref),edit:(name?:string,skip=false)=>{
    ++rev;endpoints=name?[{id:'step-1',providerRef:name,enabled:true}]:[]
    if(!skip)updated()
  }}
}

it('renews a waiting marker only until DSH reports the first write',()=>{
  const t=tracker(),a=t.writes.prepare(route,1)!,b=t.writes.prepare(route,1)!
  expect(b).toBeTruthy()
  expect(b).not.toBe(a)
  expect(t.writes.valid(route,b)).toBe(false)
  t.write()
  expect(t.writes.valid(route,b)).toBe(true)
  expect(t.writes.valid(route,a)).toBe(false)
  expect(t.writes.prepare(route,1)).toBeUndefined()
  t.write()
  expect(t.writes.valid(route,b)).toBe(false)
})

it('follows unrelated edits but never a provider that was linked then removed',()=>{
  const t=tracker(),s=t.writes.prepare(route,1)!
  t.write()
  t.edit('other')
  t.edit('elsewhere')
  expect(t.writes.valid(route,s)).toBe(true)
  t.edit(route)
  t.edit()
  expect(t.writes.valid(route,s)).toBe(false)
})

it('does not assume that a gap between revisions was unrelated',()=>{
  const t=tracker(),s=t.writes.prepare(route,1)!
  t.write()
  t.edit(route,true)
  t.edit()
  expect(t.writes.valid(route,s)).toBe(false)
})

it.each(['same','switched','unknown'])('checks the first opt-in receipt when its acknowledgement was lost (%s)',async mode=>{
  const host=vi.fn(async(raw:unknown)=>{
    if((raw as {kind:string}).kind==='changePlan')throw Error('TIMEOUT')
    return {addition:mode==='switched'?{...receipt,keyStamp:'other'}:receipt,original:mode!=='unknown'}
  })
  const call=linkFirstAccount({host} as unknown as AccountsApi,plan,true,'mine')
  if(mode==='same')await expect(call).resolves.toEqual({existing:false,id:receipt.id,firstGeneration:4})
  else await expect(call).rejects.toThrow('TIMEOUT')
  expect(host.mock.calls.filter(([c])=>(c as {kind:string}).kind==='changePlan')).toHaveLength(1)
})

it('resumes undo after the add and the line removal both lose their responses',async()=>{
  let linked=true,stored=true
  const unset=vi.fn(async()=>({ok:true as const,value:null}))
  const host=vi.fn(async(raw:unknown)=>{
    if((raw as {kind:string}).kind==='changePlan'){linked=false;throw Error('TIMEOUT')}
    return linked?{original:true,addition:receipt}:{absent:true,keyStamp:receipt.keyStamp}
  })
  const api:AccountsApi={host,remotes:{
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:2,value:{providers:stored?{[route]:profile}:{}}}]}}),
      mutate:async()=>{stored=false;return {ok:true,value:null}}},
    llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
    credentials:{set:vi.fn(),unset},
  }}
  const state:AdditionState={key:true,stored:true,prepared:receipt.keyStamp,verifyOnly:true}
  expect(await takeBackAddition(api,plan,state,false)).toMatchObject({kind:'fail',retry:'remove'})
  expect(await takeBackAddition(api,plan,state,false)).toMatchObject({kind:'done',tone:'ok'})
  expect(host.mock.calls.filter(([c])=>(c as {kind:string}).kind==='changePlan')).toHaveLength(1)
  expect(stored).toBe(false)
  expect(unset).toHaveBeenCalledTimes(1)
})

for(const [key,name] of [['go','opencode-go'],['ollama','ollama-cloud']] as const){
  it.each(['enabled','off','stale','alternate'])('tracks only the original enabled '+name+' route, %s',async state=>{
    const provider=state==='alternate'?name+'-2':name
    const row={id:key+'-1',route:key,group:key+'g',providerRef:provider,enabled:state!=='off'}
    const prepare=vi.fn(()=>receipt.keyStamp)
    const seen=await runAccountCommand({kind:'accountCatalog',provider,inspectAddition:true,prepareKey:true},{
      read:()=>({revision:1,groups:[],endpoints:[row]}) as never,
      check:vi.fn(),save:vi.fn(),prepare,stamp:()=>({revision:state==='stale'?2:1,generation:3}),
    })
    if(state==='enabled'){
      expect(prepare).toHaveBeenCalledWith(provider,1,{id:row.id,generation:3})
      expect(seen).toEqual({prepared:receipt.keyStamp,retained:{id:row.id,generation:3}})
    }else expect(prepare).not.toHaveBeenCalled()
  })
}
