// H11 version mix: T3 -> Bridge -> Smart Flash -> offline provider -> receipt, in the private rc.2
// test host. Every scenario records what T3 got back, the Bridge journal and the Flash
// projection side by side in tmp/0216/H11/results.json. Offline wire and usage only.
import {appendFileSync,mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createRequire,registerHooks} from 'node:module'
import {pathToFileURL} from 'node:url'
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


const RELEASE=resolve(import.meta.dirname,'../../../../../release/desktop-0.2.15')
async function mixed(sid:string,which:'flash'|'bridge',reply:(c:WireCall,i:number)=>Response|Promise<Response>){
  const host=await hostFixture(reply)
  vi.stubEnv('HOME',host.home);vi.stubEnv('USERPROFILE',host.home)
  const dir=join(host.home,'state','harness-bridge')
  enrollDevice(dir,sid,true)
  const db=new JobStore(join(dir,Bridge.LIVE_JOBS_FILE),{maxEventsPerJob:50}),client=new RememberedClient(dir)
  const sandbox=new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js',import.meta.url).href
  const {SandboxPolicyService}=await import(/* @vite-ignore */ sandbox)
  await host.ctx.plugin(SandboxPolicyService,{mode:'read-only',workspaceRoot:host.home})
  const file=resolve(RELEASE,which==='flash'?'smart-flash':'bridge','lib','index.js')
  const entry=pathToFileURL(file).href
  const peers=registerHooks({resolve(id,context,next){
    return next(id,context.parentURL===entry&&id.startsWith('@deepseek-ai/')?{...context,parentURL:import.meta.url}:context)
  }})
  const states:Record<string,number>={}
  try{
    const load=createRequire(import.meta.url)
    if(which==='flash'){
      states.oldFlash=(await host.ctx.plugin(load(file))).state
      states.newBridge=(await host.ctx.plugin(Bridge)).state
    }else{
      states.newFlash=(await host.ctx.plugin(await import('../../../../subscription/index.ts'))).state
      states.oldBridge=(await host.ctx.plugin(load(file))).state
    }
  }finally{peers.deregister()}
  const agent=await host.create(sid)
  return {host,db,client,agent,states,scope:'live:'+sid}
}

it('V1: only the Bridge is upgraded (0.2.16 source) beside the shipped 0.2.15 Smart Flash; 429 handover',async()=>{
  const sid='h11-v1'
  const env=await mixed(sid,'flash',async({body},i)=>i===0
    ?Response.json({error:{message:'capacity',type:'rate_limit_error'}},{status:429}):textReply(body.model,'offline answer'))
  try{
    const health=await env.client.handle({kind:'health'}).catch((e:Error)=>({thrown:e.message})) as Record<string,unknown>
    const route=await env.client.handle({kind:'route'}).catch((e:Error)=>({thrown:e.message}))
    let job:unknown,markers:unknown,trace:unknown
    try{
      const id=(await env.client.handle({kind:'submit',requestId:'v1',text:'T3:v1'}) as {id:string}).id
      job=((await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:8000})) as {job:Record<string,unknown>}).job
      markers=env.db.events(env.scope,id).filter(e=>e.type==='status.route').map(e=>(e.data as {endpoint:string}).endpoint)
      trace=((await env.client.handle({kind:'status',id,trace:true})) as {trace:unknown}).trace
    }catch(e){job={thrown:(e as Error).message}}
    const raw=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    record('V1',{states:env.states,health:{canSendNow:health.canSendNow,sessionState:health.sessionState,flashAvailable:health.flashAvailable,thrown:health.thrown},
      route,job,markers,trace,wire:env.host.requests.map(endpointOf),
      flash:{apiVersion:raw?.apiVersion,hasProject:typeof raw?.project,hasObserve:typeof raw?.observeDispatch,
        receipts:raw?.view(sid)?.receipts?.map((r:{endpointId:string;state:string})=>r.endpointId+':'+r.state)}})
  }finally{env.client.close();env.db.close();await env.host.close()}
},40_000)

it('V2: A1 comparison — shipped 0.2.15 Smart Flash fails while current source completes',async()=>{
  const sid='h11-v2'
  // Baseline: shipped 0.2.15 Smart Flash still has H11-1 (auxiliary blocks main task on same session).
  const oldHold=Promise.withResolvers<void>()
  const oldEnv=await mixed(sid,'flash',async({body},i)=>{if(i===0)await oldHold.promise;return textReply(body.model,'answer '+i)})
  let oldRow:Record<string,unknown>
  try{
    const call=await oldEnv.host.ctx.llm.prepareCall({provider:'smart-flash-live',model:'flash-1214',maxTokens:32})
    const title=(async()=>{const ev:string[]=[];for await(const e of call.stream({...call.config,sessionId:SessionId(sid),purpose:'h11-title',
      messages:[{role:'user',content:[{type:'text',text:'S:title'}]}]}) as AsyncIterable<Record<string,unknown>>)ev.push(JSON.stringify(e).slice(0,160));return ev.at(-1)})()
    await expect.poll(()=>oldEnv.host.requests.length,{timeout:4000}).toBe(1)
    const id=(await oldEnv.client.handle({kind:'submit',requestId:'v2-old',text:'T3:v2-old'}) as {id:string}).id
    await new Promise(r=>setTimeout(r,1000))
    oldHold.resolve()
    const job=((await oldEnv.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000})) as {job:Record<string,unknown>}).job
    const raw=(oldEnv.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    const receipts=raw?.view(sid)?.receipts?.map((r:{endpointId:string;state:string})=>r.endpointId+':'+r.state) as string[]|undefined
    oldRow={states:oldEnv.states,t3:{state:job.state,error:job.error},title:await title,wire:oldEnv.host.requests.map(endpointOf),receipts}
    expect(job.state).toBe('failed')
    expect(oldEnv.host.requests).toHaveLength(1)
    expect(receipts?.some(r=>r.endsWith(':unsent'))).toBe(true)
  }finally{oldHold.resolve();oldEnv.client.close();oldEnv.db.close();await oldEnv.host.close()}

  // Fixed: current source separates main and auxiliary lanes so both complete cleanly.
  const fixedSid='h11-v2-fixed'
  const fixedHold=Promise.withResolvers<void>()
  const fixedEnv=await boot(fixedSid,async({body},i)=>{if(i===0)await fixedHold.promise;return textReply(body.model,'answer '+i)})
  try{
    const title=directCall(fixedEnv.host,fixedSid,'h11-title')
    await expect.poll(()=>fixedEnv.host.requests.length,{timeout:4000}).toBe(1)
    const id=await fixedEnv.submit('v2-fixed')
    const t3=await fixedEnv.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    fixedHold.resolve()
    const titleResult=await title
    await fixedEnv.agent.whenIdle()
    record('V2',{old0215:oldRow,currentSource:{t3:{state:t3.job.state,result:t3.job.result},titleResult,
      wire:fixedEnv.host.requests.map(endpointOf),flash:fixedEnv.flash()}})
    expect(t3.job.state).toBe('completed')
    expect(t3.job.result).toBe('answer 1')
    expect(titleResult.ok).toBe(true)
    expect(fixedEnv.host.requests).toHaveLength(2)
  }finally{fixedHold.resolve();await fixedEnv.close()}
},40_000)
