import {expect, it, vi} from 'vitest'
import {Socket} from 'node:net'
import * as Flash from '../../../subscription/index.ts'
import type {LiveCommand,LiveView} from '../../../subscription/contracts.ts'
import {hostFixture,followup,textReply,GO_MODEL} from './host-fixture.ts'

// Both sides of the same save: a rejected account must not block the replacement subscription.
for (const {name,inFlight} of [
  {name:'原账号 401 后改绑同一行，下一条先走新订阅，不误发模拟官方',inFlight:false},
  {name:'同一请求 A 已发，保存改绑 B 后才收到 401，自动重试只发往 B',inFlight:true},
]) it(name,async()=>{
  const go='https://opencode.ai/inference/go', official='https://api.deepseek.com'
  const b='opencode-go-2'
  const credentials={A10_FIXTURE_GO:'fixture-only-A',TEST_ONLY_B:'fixture-only-B',TEST_ONLY_DS:'fixture-only-DS'}
  const profile=(apiKeyEnv:string,baseURL:string,id:string)=>({
    apiKeyEnv,api:'openai-completions' as const,baseURL,models:[{id,contextWindow:128000,maxTokens:65536}],
  })
  const rejected:string[]=[], posts:{who:string;marker:string}[]=[]
  const deny=(kind:string):never=>{rejected.push(kind);throw Error('offline only: '+kind)}
  const sockets=vi.spyOn(Socket.prototype,'connect').mockImplementation(()=>deny('socket'))
  const seen=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>()
  let h:Awaited<ReturnType<typeof hostFixture>>|undefined
  let pending:Promise<void>|undefined
  try{
    const host=h=await hostFixture(()=>deny('untracked POST'),{
      providers:{[b]:profile('TEST_ONLY_B',go+'/openai/v1',GO_MODEL),deepseek:profile('TEST_ONLY_DS',official+'/v1','deepseek-flash')},
      credentials,
    })
    const lookup=globalThis.fetch
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const req=new Request(input,init)
      if(req.method==='GET'){
        if(req.url===official+'/user/balance')return Response.json({is_available:true,balance_infos:[{currency:'CNY',total_balance:'88.50'}]})
        return lookup(req)
      }
      const auth=req.headers.get('authorization')
      const account=auth==='Bearer '+credentials.A10_FIXTURE_GO?'A':auth==='Bearer '+credentials.TEST_ONLY_B?'B'
        :auth==='Bearer '+credentials.TEST_ONLY_DS?'official':deny('unknown credential')
      const url=account==='official'?official+'/v1/chat/completions':go+'/openai/v1/chat/completions'
      if(req.method!=='POST'||req.url!==url)return deny('unrecognized mock call')
      const body=await req.json() as {model:string;messages:unknown}
      const marker=JSON.stringify(body.messages).includes('TEST_ONLY_OLD')?'old':'other'
      posts.push({who:account,marker})
      if(inFlight&&account==='A'&&marker==='old'){seen.resolve();await resume.promise}
      if(account==='A')return Response.json({error:{message:'invalid api key'}},{status:401})
      return textReply(body.model,'fixture-'+account)
    })
    await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}})
    const rpc=(sessionId:string,command:LiveCommand)=>host.ctx.typertGateway.invoke({
      peer:host.ctx.connection.browserPeer,namespace:'smartFlashSimulation',method:'request',args:{sessionId,command},
    }) as Promise<LiveView>
    const goRow=(v:LiveView)=>v.endpoints.find(e=>e.route==='go')!
    const old=await host.create('owner-old')
    const plan=structuredClone((await rpc('owner-old',{kind:'read'})).endpointPlan)
    for(const ep of plan.endpoints)if(ep.route==='ollama')ep.enabled=false
    await rpc('owner-old',{kind:'saveEndpoints',plan})
    await rpc('owner-old',{kind:'setOfficial',on:true})
    const editor=inFlight?'manager':'owner-old'
    if(inFlight)await host.create(editor)
    pending=followup(old,'TEST_ONLY_OLD')
    if(inFlight){
      await Promise.race([seen.promise,pending.then(()=>{throw Error('请求提前结束，A 没有收到消息')})])
    }else await pending
    const before=await rpc(editor,{kind:'read'})
    const endpointId=goRow(before).id
    if(inFlight){
      expect(posts).toEqual([{who:'A',marker:'old'}])
      expect(goRow(before)).toMatchObject({providerRef:'opencode-go',inFlight:1})
    }else{
      expect(goRow(before).reason).toContain('密钥无效')
      expect(posts.map(p=>p.who)).toContain('A')
      expect(posts.map(p=>p.who)).not.toContain('B')
    }
    const saved=await rpc(editor,{kind:'changePlan',change:{key:endpointId,set:{providerRef:b}}})
    expect(saved.endpointPlan.revision).toBe(before.endpointPlan.revision+1)
    expect(goRow(saved)).toMatchObject({id:endpointId,providerRef:b,state:'ready',inFlight:inFlight?1:0})
    const cut=posts.length
    if(inFlight){
      resume.resolve()
      await pending
      expect(posts).toEqual([{who:'A',marker:'old'},{who:'B',marker:'old'}])
    }else{
      await followup(await host.create('owner-new'),'TEST_ONLY_NEW')
      expect(posts.slice(cut).map(p=>p.who)).toEqual(['B'])
    }
    const after=await rpc(editor,{kind:'read'})
    const projection=host.ctx.get('smartFlashSubscriptions')!.project!(inFlight?'owner-old':'owner-new')
    expect(rejected).toEqual([])
    expect(sockets).not.toHaveBeenCalled()
    expect(after.endpointPlan.revision).toBe(saved.endpointPlan.revision)
    expect(goRow(after)).toMatchObject({id:endpointId,providerRef:b,state:'ready',inFlight:0})
    expect(projection.lastReceipt).toMatchObject({route:'go',endpointId,provider:b,state:'ok'})
    expect(projection.lastFailureCode).toBeUndefined()
  }finally{
    resume.resolve()
    try{await pending?.catch(()=>{})}finally{
      try{await h?.close()}finally{sockets.mockRestore()}
    }
  }
},15000)
