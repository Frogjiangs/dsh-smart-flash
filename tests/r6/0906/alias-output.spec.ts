import {expect,it,vi} from 'vitest'
import {SessionId} from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import type {LiveView} from '../../../subscription/contracts.ts'
import {followup,GO_MODEL,OLLAMA_MODEL,hostFixture,textReply} from '../service/host-fixture.ts'

const url='https://api.commandcode.ai/provider/v1', model='deepseek/deepseek-v4.1-flash'
const room={contextWindow:1_000_000,maxTokens:393_216}
const reset=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString()

async function first(id:string){
  const host=await hostFixture(call=>textReply(call.body.model),{
    providers:{
      'opencode-go':{apiKeyEnv:'A10_FIXTURE_GO',models:[{id:GO_MODEL,...room}]},
      'ollama-cloud':{apiKeyEnv:'A10_FIXTURE_OLLAMA',api:'openai-completions',baseURL:'https://ollama.com/v1',models:[{id:OLLAMA_MODEL,...room}]},
      [id]:{api:'openai-completions',baseURL:url,apiKeyEnv:'C_OFFLINE_REF',models:[{id:model,...room}]},
    },
    credentials:{C_OFFLINE_REF:'fixture-command'},realSettings:true,
  })
  const limits:number[]=[],fixture=globalThis.fetch
  try{
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const req=new Request(input,init),address=new URL(req.url)
      if(address.hostname!=='api.commandcode.ai')return fixture(input,init)
      if(address.pathname.endsWith('/chat/completions')){
        const data=await req.json()
        limits.push(data.max_tokens??data.max_completion_tokens)
        return textReply(data.model,'ok')
      }
      return Response.json(address.pathname.endsWith('/credits')?
        {credits:{monthlyCredits:18,monthlyAllowance:20},windowLimits:{fiveHour:{used:10,cap:100,resetAt:reset(3)}}}:
        {success:true,data:{status:'active',planId:'example',currentPeriodStart:reset(-100),currentPeriodEnd:reset(500)}})
    })
    await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)
    const agent=await host.create('cc-output')
    const ask=(command:unknown)=>host.ctx.typertGateway.invoke({peer:host.ctx.connection.browserPeer,namespace:'smartFlashSimulation',
      method:'request',args:{sessionId:'cc-output',command}}) as Promise<LiveView>
    const item=(await ask({kind:'read'})).discovered?.find(d=>d.providerId===id)!
    expect(item).toMatchObject({guideId:'command-code',route:id})
    await ask({kind:'changePlan',change:{addProvider:id}})
    await ask({kind:'refresh'})
    host.ctx.get('smartFlashSubscriptions')!.pick(SessionId('cc-output'),item.route!)
    await followup(agent,'hello')
    expect(limits.length).toBeGreaterThan(0)
    return limits[0]
  }finally{await host.close()}
}
it('a Command Code account named synthetic keeps the same requested output size',async()=>{
  const normal=await first('my-cmd')
  expect(normal).toBeGreaterThan(65_536)
  expect(await first('synthetic')).toBe(normal)
})
