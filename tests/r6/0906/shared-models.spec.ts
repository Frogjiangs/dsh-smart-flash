import {afterEach,expect,it,vi} from 'vitest'
import {SessionId} from '@deepseek-ai/dsh-session'
import {installModelSelection} from '@deepseek-ai/dsh-agent'
import {LIVE_PROVIDER,type LiveView} from '../../../subscription/contracts.ts'
import {GO_CHAT_URL,linkSelection} from '../../../subscription/channels.ts'
import * as Flash from '../../../subscription/index.ts'
import {GO_MODEL,followup,hostFixture,textReply} from '../service/host-fixture.ts'

const id='extension',primary='opencode-go',same='A10_FIXTURE_GO',separate='OTHER_GO_FIXTURE'
const spec=(model:string,contextWindow=200_000)=>({id:model,contextWindow,maxTokens:8192})
const chat='shared-models',other='glm-5.3'
let close:(()=>Promise<void>)|undefined
afterEach(async()=>{await close?.();close=undefined;vi.restoreAllMocks()})
async function setup(ref=same,extra?:ReturnType<typeof spec>,override?:string){
  const base={api:'openai-completions' as const,baseURL:GO_CHAT_URL,models:[spec(GO_MODEL)]}
  const host=await hostFixture(c=>textReply(c.body.model,'ok'),{mutable:true,credentials:{[separate]:'offline-other'},
    providers:{[primary]:{...base,apiKeyEnv:same},[id]:{...base,apiKeyEnv:ref,models:[spec(GO_MODEL),...extra?[extra]:[]]}}})
  close=host.close
  if(override){
    const get=host.ctx.settings.describe.bind(host.ctx.settings),list=host.ctx.llm.listConfigurableProviders.bind(host.ctx.llm)
    vi.spyOn(host.ctx.settings,'describe').mockImplementation((...args)=>[...get(...args),
      {ns:'independent-profile',value:{row:{...base,apiKeyEnv:override}}} as never])
    vi.spyOn(host.ctx.llm,'listConfigurableProviders').mockImplementation(()=>[...list(),
      {provider:primary,settingsNs:'independent-profile',settingsPath:['row']} as never])
  }
  await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)
  const agent=await host.create(chat)
  installModelSelection(agent.ctx)
  const ask=(command:unknown)=>host.ctx.typertGateway.invoke({peer:host.ctx.connection.browserPeer,namespace:'smartFlashSimulation',
    method:'request',args:{sessionId:chat,command}}) as Promise<LiveView>
  const read=()=>ask({kind:'read'})
  const find=async()=>(await read()).discovered!.find(d=>d.providerId===id)!
  const link=()=>ask({kind:'changePlan',change:{addProvider:id}})
  const change=async(key:string)=>{
    await host.ctx.settings.mutate('llm-pi-ai' as never,[{op:'set',path:['providers',id,'apiKeyEnv'],value:key}] as never)
    await ask({kind:'refresh'})
  }
  return {host,agent,read,ask,find,link,change}
}

it('keeps an extra model usable without counting its key or allowance twice',async()=>{
  const {find,ask,read,link,host,agent}=await setup(same,spec(other))
  const offer=await find()
  expect(offer).toMatchObject({sharedCredential:true,route:'go'})
  expect(JSON.stringify(offer)).not.toContain(same)
  const linked=await link()
  expect(linked.channels.find(c=>c.id==='go')?.limit).toBe(2)
  await vi.waitFor(async()=>expect((await read()).models?.some(m=>m.id===other)).toBe(true))
  await ask({kind:'setModel',id:other,on:true})
  agent.model.select({provider:LIVE_PROVIDER,model:other} as never)
  host.ctx.get('smartFlashSubscriptions')!.pick(SessionId(chat),'go')
  await followup(agent,'hello')
  expect(host.requests.some(c=>c.body.model===other)).toBe(true)
  expect((await read()).receipts.some(r=>r.provider===id&&r.state==='ok')).toBe(true)
})
it('does not count a model the router cannot use as extra coverage',async()=>{
  const {find,link}=await setup(same,spec(other,64_000))
  expect((await find()).status).toBe('excluded')
  await expect(link()).rejects.toThrow(/密钥/)
})
it('detects a duplicate only present in the effective DSH profile',async()=>{
  const {find,link,read}=await setup(separate,undefined,separate)
  const before=await read()
  expect((await find()).status).toBe('excluded')
  await expect(link()).rejects.toThrow(/密钥/)
  expect((await read()).endpointPlan).toEqual(before.endpointPlan)
})
it('allows independent live references when the stored profile looks like a duplicate',async()=>{
  const {find,link}=await setup(same,undefined,separate)
  expect((await find()).status).not.toBe('excluded')
  expect((await link()).channels.find(c=>c.id==='go')?.limit).toBe(4)
})
it('rejects a stale one-click link after its shared account becomes independent',async()=>{
  const {find,change,ask,read}=await setup(same,spec(other))
  const offer=await find()
  await change(separate)
  const before=await read()
  await expect(ask({kind:'changePlan',change:linkSelection(offer)})).rejects.toThrow(/改过|更改|变化/)
  expect((await read()).endpointPlan).toEqual(before.endpointPlan)
})
it('can turn a legacy alias off and back on without duplicating capacity',async()=>{
  const {link,change,ask}=await setup(separate)
  const ep=(await link()).endpointPlan.endpoints.find(e=>e.providerRef===id)!
  await change(same)
  for(const enabled of [false,true]){
    const v=await ask({kind:'changePlan',change:{key:ep.id,set:{enabled}}})
    expect(v.endpointPlan.endpoints.find(e=>e.id===ep.id)?.enabled).toBe(enabled)
    expect(v.channels.find(c=>c.id==='go')?.limit).toBe(2)
  }
})
