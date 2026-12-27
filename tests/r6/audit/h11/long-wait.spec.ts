// H11 long waits (run alone, about two minutes): T3 -> Bridge -> Smart Flash -> offline provider -> receipt, in the private rc.2
// test host. Every scenario records what T3 got back, the Bridge journal and the Flash
// projection side by side in tmp/0216/H11/results.json. Offline wire and usage only.
import {appendFileSync,mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {expect,it,vi} from 'vitest'
import {SessionId} from '@deepseek-ai/dsh-session'
import {hostFixture,textReply,GO_MODEL,OLLAMA_MODEL,type WireCall} from '../../service/host-fixture.ts'
import * as Bridge from '../../../../../harness-bridge/src/live-index.ts'
import {subscriptionsOf} from '../../../../../harness-bridge/src/live-service.ts'
import {enrollDevice} from '../../../../../harness-bridge/src/remembered-device.ts'
import {RememberedClient} from '../../../../../harness-bridge/src/remembered-client.ts'
import {JobStore} from '../../../../../harness-bridge/src/store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {'h11-title':true}
}

// 这份题走真的时钟、真的等，钟拨不动：当作两家都不翻倍。翻倍的钟点里新任务先去哪家，另有题（service/cheap-hours.spec.ts）。
vi.mock('../../../../subscription/double-hours.ts',()=>({doubleNow:()=>false}))

const OUT=resolve(import.meta.dirname,'../../../../../tmp/0216/H11')
mkdirSync(OUT,{recursive:true})
const record=(scenario:string,row:unknown)=>appendFileSync(join(OUT,'results.jsonl'),JSON.stringify({scenario,at:new Date().toISOString(),row})+'\n')
const endpointOf=(c:WireCall|undefined)=>c===undefined?undefined:c.body.model===GO_MODEL?'go-1':c.body.model===OLLAMA_MODEL?'ollama-1':c.body.model

type Opts=Parameters<typeof hostFixture>[1]&{balanceUsd?:number}
async function boot(sid:string,reply:(c:WireCall,i:number)=>Response|Promise<Response>,opts:Opts={}){
  const host=await hostFixture(reply,opts)
  if(opts.balanceUsd!==undefined){
    const inner=globalThis.fetch
    vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=new Request(input,init).url
      if(url==='https://ollama.com/api/balance'){
        host.fetched.push('GET '+url)
        return Response.json({included:{balance_usd:opts.balanceUsd,allowance_usd:14}})
      }
      return inner(input,init)
    })
  }
  vi.stubEnv('HOME',host.home);vi.stubEnv('USERPROFILE',host.home)
  const dir=join(host.home,'state','harness-bridge')
  enrollDevice(dir,sid,true)
  const db=new JobStore(join(dir,Bridge.LIVE_JOBS_FILE),{maxEventsPerJob:50}),client=new RememberedClient(dir)
  const sandbox=new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js',import.meta.url).href
  const {SandboxPolicyService}=await import(/* @vite-ignore */ sandbox)
  await host.ctx.plugin(SandboxPolicyService,{mode:'read-only',workspaceRoot:host.home})
  await host.ctx.plugin(await import('../../../../subscription/index.ts'))
  await host.ctx.plugin(Bridge)
  const agent=await host.create(sid)
  const scope='live:'+sid
  const submit=async(requestId:string)=>(await client.handle({kind:'submit',requestId,text:'T3:'+requestId}) as {id:string}).id
  const status=async(id:string)=>client.handle({kind:'status',id,trace:true}) as Promise<Record<string,unknown>&{trace?:{endpoint?:string;steps:{phase:string}[]}}>
  const markers=(id:string)=>db.events(scope,id).filter(e=>e.type==='status.route').map(e=>(e.data as {endpoint:string}).endpoint)
  const flash=()=>{
    const s=(host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    if(!s)return {service:'missing'}
    const p=s.project(sid)
    const v=s.view(sid) as {pick?:unknown;receipts?:{endpointId?:string;state?:string}[];note?:unknown}
    return {pick:v.pick,receipts:v.receipts?.map(r=>({endpointId:r.endpointId,state:r.state})),note:v.note,
      active:p.active?.endpointId,last:p.lastReceipt&&{endpointId:p.lastReceipt.endpointId,state:p.lastReceipt.state},
      aux:p.auxiliary&&{last:p.auxiliary.lastReceipt?.endpointId,state:p.auxiliary.lastReceipt?.state}}
  }
  const close=async()=>{client.close();db.close();await host.close()}
  return {host,db,client,agent,scope,submit,status,markers,flash,close}
}

function gates(){
  const g=new Map<number,PromiseWithResolvers<void>>()
  const at=(i:number)=>{let d=g.get(i);if(!d){d=Promise.withResolvers<void>();g.set(i,d)}return d}
  return {wait:(i:number)=>at(i).promise,open:(i:number)=>at(i).resolve(),all:()=>{for(let i=0;i<16;i++)at(i).resolve()}}
}

async function directCall(host:Awaited<ReturnType<typeof hostFixture>>,sessionId:string,purpose?:'h11-title'){
  const events:string[]=[]
  try{
    const call=await host.ctx.llm.prepareCall({provider:'smart-flash-live',model:'flash-1214',maxTokens:32})
    for await(const e of call.stream({...call.config,sessionId:SessionId(sessionId),...(purpose?{purpose}:{}),
      messages:[{role:'user',content:[{type:'text',text:'S:'+sessionId}]}]}) as AsyncIterable<Record<string,unknown>>){
      events.push(JSON.stringify(e).slice(0,200))
    }
    const bad=events.filter(e=>/error|abort/i.test(e))
    return {ok:bad.length===0,bad,last:events.at(-1)}
  }catch(e){return {ok:false,thrown:(e as Error).message}}
}


const LONG=130_000
const FAKE_CLOCK={toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance'] as ('setTimeout'|'clearTimeout'|'setInterval'|'clearInterval'|'Date'|'performance')[]}
const realSetTimeout=globalThis.setTimeout
const ioYield=(ms=2)=>new Promise<void>(r=>{realSetTimeout(r,ms)})
// The Bridge caps one wait; keep asking until a terminal state or LONG has passed.
async function waitLong(client:RememberedClient,id:string,fake=false){
  const end=Date.now()+LONG
  let last:{job:Record<string,unknown>}
  do{
    const timeoutMs=Math.min(15_000,Math.max(1000,end-Date.now()))
    if(!fake){
      last=await client.handle({kind:'wait',id,until:'terminal',timeoutMs}) as {job:Record<string,unknown>}
    }else{
      let settled=false
      const req=(client.handle({kind:'wait',id,until:'terminal',timeoutMs}) as Promise<{job:Record<string,unknown>}>)
        .finally(()=>{settled=true})
      await ioYield(5)
      let advanced=0
      while(!settled&&advanced<timeoutMs+2_000){
        await vi.advanceTimersByTimeAsync(500)
        advanced+=500
        await ioYield(2)
      }
      last=await req
    }
  }while(!['completed','failed','cancelled','uncertain'].includes(String(last.job.state))&&Date.now()<end)
  return last
}
it('GL: Go usage read fails, Ollama empty; how long T3 waits and what it is finally told',async()=>{
  const sid='h11-gl'
  let goReads=0
  const env=await boot(sid,async({body})=>textReply(body.model,'offline answer'),{
    goUsage:async()=>{goReads++;return new Response('nope',{status:500})},balanceUsd:0})
  try{
    const t0=Date.now()
    const id=await env.submit('usage-failed')
    const t3=await waitLong(env.client,id)
    record('GL',{ms:Date.now()-t0,goReads,t3:{state:t3.job.state,error:t3.job.error},wire:env.host.requests.map(endpointOf),
      fetchedPosts:env.host.fetched.filter(f=>f.startsWith('POST')),bridge:{markers:env.markers(id),
      events:env.db.events(env.scope,id).map(e=>e.type+':'+JSON.stringify(e.data).slice(0,100))},flash:env.flash()})
    // 0.3.0 (lite/a DESIGN「额度检查不再是发送前的闸」): a failed Go reading does not hold T3's task: it goes out once on
    // Go (a subscription) and completes; the empty Ollama is not used; nothing is sent to a paid line.
    expect(env.host.requests.map(endpointOf)).toEqual(['go-1'])
    expect(env.host.fetched.filter(f=>f.startsWith('POST')).every(f=>/^POST https:\/\/opencode\.ai\//.test(f))).toBe(true)
    expect(t3.job.state).toBe('completed')
    expect(goReads).toBeGreaterThanOrEqual(1)
  }finally{await env.close()}
// The wait itself can take all of LONG; booting and closing the host need more than 20 s when busy.
},LONG+60_000)

it('E2L: T3 pins Go, Go answers 429 every time; what happens over two minutes',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-e2l'
  const env=await boot(sid,async({body})=>body.model===GO_MODEL
    ?Response.json({error:{message:'capacity',type:'rate_limit_error'}},{status:429,headers:{'retry-after':'5'}})
    :textReply(body.model,'offline answer'))
  try{
    await env.client.handle({kind:'route',pick:'go'})
    const t0=Date.now()
    const id=await env.submit('pinned-go-long')
    const t3=await waitLong(env.client,id,true)
    record('E2L',{ms:Date.now()-t0,t3:{state:t3.job.state,error:t3.job.error,result:t3.job.result},
      wire:env.host.requests.map(endpointOf),bridge:{markers:env.markers(id),
      events:env.db.events(env.scope,id).map(e=>e.type+':'+JSON.stringify(e.data).slice(0,100))},flash:env.flash()})
  }finally{vi.useRealTimers();await env.close()}
},LONG+20_000)
