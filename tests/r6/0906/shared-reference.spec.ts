import {afterEach,expect,it} from 'vitest'
import {hostFixture,GO_MODEL,textReply} from '../service/host-fixture.ts'
import * as Flash from '../../../subscription/index.ts'
import type {LiveView} from '../../../subscription/contracts.ts'
import {GO_CHAT_URL,canLinkDiscovered} from '../../../subscription/channels.ts'
import {bindEndpoint} from '../../../subscription/accounts.ts'

const builtin='opencode-go',alias='work-go',same='A10_FIXTURE_GO',separate='WORK_GO_KEY'
const bind={kind:'bindAccount' as const,ref:alias,source:builtin,route:'go',label:'Work',share:false}
const link={kind:'changePlan',change:{addProvider:alias}}
const switchLine=(key:string,enabled:boolean)=>({kind:'changePlan',change:{key,set:{enabled}}})
let close:(()=>Promise<void>)|undefined
afterEach(async()=>{await close?.();close=undefined})

async function desk(ref=same){
  const host=await hostFixture(call=>textReply(call.body.model),{
    providers:{[alias]:{apiKeyEnv:ref,baseURL:GO_CHAT_URL+'/',api:'openai-completions',models:[{id:GO_MODEL,contextWindow:200000,maxTokens:8192}]}},
    credentials:{[separate]:'offline-fixture-work'},mutable:true,
  })
  close=host.close
  await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)
  await host.create('refs')
  const rpc=(command:unknown)=>host.ctx.typertGateway.invoke({peer:host.ctx.connection.browserPeer,namespace:'smartFlashSimulation',
    method:'request',args:{sessionId:'refs',command}}) as Promise<LiveView>
  const read=()=>rpc({kind:'read'})
  const initial=await read(),id=initial.endpointPlan.endpoints.find(e=>e.route==='go'&&e.enabled)!.id
  return {read,rpc,initial,id,host}
}

it('tells the user which saved account already shares a reference without echoing it',async()=>{
  const {initial}=await desk()
  const entry=initial.discovered!.find(d=>d.providerId===alias)!
  expect(entry).toMatchObject({status:'excluded',route:'go'})
  expect(entry.reason).toMatch(/密钥/)
  expect(JSON.stringify(entry)).not.toContain(same)
  expect(canLinkDiscovered(entry)).toBe(false)
})
for(const way of ['discover','bind','addKey','bulk','bulk-reversed'] as const){
  it(way+' · does not save a second active Go entry for the same reference',async()=>{
    const {initial,rpc,read,id}=await desk()
    const source=initial.endpointPlan.endpoints.find(e=>e.id===id)!
    const plan=bindEndpoint(initial.endpointPlan,bind)
    if(way==='bulk-reversed')plan.endpoints.reverse()
    const command=way==='discover'?link:way==='bind'?bind:way==='addKey'
      ?{kind:'changePlan',change:{addKey:source.group,providerRef:alias}}
      :{kind:'saveEndpoints',plan}
    const result=await rpc(command).then(()=>'',(e:Error)=>e.message)
    expect(result).toMatch(/密钥/)
    expect(result).not.toContain(same)
    expect((await read()).endpointPlan).toEqual(initial.endpointPlan)
  })
}
it('can reopen an existing profile without multiplying the shared limit',async()=>{
  const {rpc,id}=await desk()
  await rpc(switchLine(id,false))
  const view=await rpc(link),added=view.endpointPlan.endpoints.find(e=>e.providerRef===alias)!
  expect(added.enabled).toBe(true)
  const both=await rpc(switchLine(id,true))
  expect(both.endpointPlan.endpoints.filter(e=>e.route==='go'&&e.enabled)).toHaveLength(2)
  expect(both.channels.find(c=>c.id==='go')?.limit).toBe(2)
  const restored=await rpc(switchLine(added.id,false))
  expect(restored.endpointPlan.endpoints.find(e=>e.id===id)?.enabled).toBe(true)
})
it('retains both limits for independent references to the same plan',async()=>{
  const {rpc}=await desk(separate)
  const view=await rpc(link)
  expect(view.channels.find(c=>c.id==='go')?.limit).toBe(4)
})
