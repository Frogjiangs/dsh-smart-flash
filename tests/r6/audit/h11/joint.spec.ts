// H11: T3 -> Bridge -> Smart Flash -> offline provider -> receipt, in the private rc.2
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

const FAKE_CLOCK={toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance'] as ('setTimeout'|'clearTimeout'|'setInterval'|'clearInterval'|'Date'|'performance')[]}
const realSetTimeout=globalThis.setTimeout
const ioYield=(ms=2)=>new Promise<void>(r=>{realSetTimeout(r,ms)})
async function waitIo<T>(check:()=>T,want:T,timeoutMs=4000){
  const start=performance.now()
  let got=check()
  let tries=0
  while(got!==want&&tries<timeoutMs/5){await ioYield(5);tries++;got=check()}
  expect(got,`poll timeout after ${Math.round(performance.now()-start)}ms`).toBe(want)
}
async function driveFake<T>(work:Promise<T>,maxMs=15_000,stepMs=250):Promise<T>{
  let done=false
  const p=work.finally(()=>{done=true})
  await ioYield(5)
  let advanced=0
  while(!done&&advanced<maxMs){await vi.advanceTimersByTimeAsync(stepMs);advanced+=stepMs;await ioYield(2)}
  return await p
}

it('A1: DSH title request already in flight on the same session, then T3 submits a task',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-a1',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const title=directCall(env.host,sid,'h11-title')
    await waitIo(()=>env.host.requests.length,1)
    const titleEndpoint=endpointOf(env.host.requests[0])
    const id=await env.submit('t3-during-title')
    await vi.advanceTimersByTimeAsync(1500)
    await ioYield(5)
    const wireAfterSubmit=env.host.requests.length
    const midStatus=await env.status(id)
    g.all()
    const t3=await driveFake(env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as Promise<{job:Record<string,unknown>}>)
    const titleResult=await title
    await env.agent.whenIdle()
    const row={titleEndpoint,titleResult,wireAfterSubmit,wire:env.host.requests.map(endpointOf),
      t3:{state:t3.job.state,error:t3.job.error,result:t3.job.result,mid:{state:midStatus.state,trace:midStatus.trace}},
      bridge:{job:env.db.get(env.scope,id),markers:env.markers(id),timeline:env.db.timeline(env.scope,id)},
      flash:env.flash()}
    record('A1',row)
    // The title is a side request: it must not fail or cancel the user's T3 task.
    expect(t3.job.state).toBe('completed')
  }finally{vi.useRealTimers();g.all();await env.close()}
},30_000)

it('A2: T3 task in flight, then DSH asks for a title on the same session',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-a2',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const id=await env.submit('t3-before-title')
    await waitIo(()=>env.host.requests.length,1)
    const title=directCall(env.host,sid,'h11-title')
    await vi.advanceTimersByTimeAsync(1000)
    await ioYield(5)
    const wireAfterTitle=env.host.requests.length
    g.all()
    const t3=await driveFake(env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as Promise<{job:Record<string,unknown>}>)
    const titleResult=await title
    await env.agent.whenIdle()
    const row={wireAfterTitle,titleResult,wire:env.host.requests.map(endpointOf),
      t3:{state:t3.job.state,error:t3.job.error},
      bridge:{markers:env.markers(id),timeline:env.db.timeline(env.scope,id)},flash:env.flash()}
    record('A2',row)
    expect(t3.job.state).toBe('completed')
    expect(titleResult.ok).toBe(true)
  }finally{vi.useRealTimers();g.all();await env.close()}
},30_000)

it('A3: auxiliary starts first and finishes after T3 task completes with exact answer, endpoint, and separated receipts',async()=>{
  const sid='h11-a3',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const title=directCall(env.host,sid,'h11-title')
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(1)
    const titleEndpoint=endpointOf(env.host.requests[0])
    const id=await env.submit('t3-finishes-before-title')
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(2)
    const mainEndpoint=endpointOf(env.host.requests[1])
    // Let the main T3 task finish while the auxiliary title request stays in flight.
    g.open(1)
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    await env.agent.whenIdle()
    const st=await env.status(id)
    const svc=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    const midProj=svc.project(sid)
    expect(t3.job.state).toBe('completed')
    expect(t3.job.result).toBe('offline answer 1')
    expect(st.trace?.endpoint).toBe(mainEndpoint)
    expect(env.markers(id)).toEqual([mainEndpoint])
    expect(midProj.active).toBeUndefined()
    expect(midProj.lastReceipt).toMatchObject({endpointId:mainEndpoint,state:'ok'})
    expect(midProj.auxiliary?.active).toMatchObject({endpointId:titleEndpoint})
    expect(midProj.auxiliary?.lastReceipt).toBeUndefined()
    // Now finish the earlier auxiliary request and verify neither receipt displaces the other.
    g.open(0)
    const titleResult=await title
    const afterProj=svc.project(sid)
    const afterView=svc.view(sid) as {active?:string;receipts:{endpointId:string;state:string;auxiliary?:boolean}[]}
    record('A3',{titleEndpoint,mainEndpoint,titleResult,t3:{state:t3.job.state,result:t3.job.result},
      markers:env.markers(id),midProj,afterProj,receipts:afterView.receipts})
    expect(titleResult.ok).toBe(true)
    expect(afterProj.active).toBeUndefined()
    expect(afterProj.lastReceipt).toMatchObject({endpointId:mainEndpoint,state:'ok'})
    expect(afterProj.auxiliary?.active).toBeUndefined()
    expect(afterProj.auxiliary?.lastReceipt).toMatchObject({endpointId:titleEndpoint,state:'ok'})
    expect(afterView.active).toBe(mainEndpoint)
    expect(afterView.receipts).toEqual([
      expect.objectContaining({endpointId:titleEndpoint,state:'ok',auxiliary:true}),
      expect.objectContaining({endpointId:mainEndpoint,state:'ok'}),
    ])
    expect(afterView.receipts[1]?.auxiliary).toBeUndefined()
  }finally{g.all();await env.close()}
},30_000)

it('A4: T3 main task runs on Go while DSH title lands on Ollama; both complete with separated receipts',async()=>{
  const sid='h11-a4',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const svc=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    svc.pick(sid,'go')
    const id=await env.submit('t3-go-title-ollama')
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(1)
    expect(endpointOf(env.host.requests[0])).toBe('go-1')

    svc.pick(sid,'ollama')
    const title=directCall(env.host,sid,'h11-title')
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(2)
    expect(endpointOf(env.host.requests[1])).toBe('ollama-1')
    expect(svc.owns('opencode-go',GO_MODEL,sid)).toBe(true)
    expect(svc.owns('ollama-cloud',OLLAMA_MODEL,sid)).toBe(false)
    expect(svc.owns('ollama-cloud',OLLAMA_MODEL,sid,'h11-title')).toBe(true)

    g.all()
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    const titleResult=await title
    await env.agent.whenIdle()
    const proj=svc.project(sid)
    record('A4',{wire:env.host.requests.map(endpointOf),t3:{state:t3.job.state,result:t3.job.result},titleResult,markers:env.markers(id),proj})
    expect(t3.job.state).toBe('completed')
    expect(t3.job.result).toBe('offline answer 0')
    expect(titleResult.ok).toBe(true)
    expect(env.markers(id)).toEqual(['go-1'])
    expect(proj.lastReceipt).toMatchObject({endpointId:'go-1',state:'ok'})
    expect(proj.auxiliary?.lastReceipt).toMatchObject({endpointId:'ollama-1',state:'ok'})
  }finally{g.all();await env.close()}
},30_000)

it('A5: T3 task waits in Go queue while DSH title dispatches and finishes on Ollama first',async()=>{
  const sid='h11-a5',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const svc=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    const fillers=['h11-a5-fill-0','h11-a5-fill-1']
    for(const f of fillers){await env.host.create(f);svc.pick(f,'go')}
    const fillCalls=fillers.map(f=>directCall(env.host,f))
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(2)
    expect(env.host.requests.map(endpointOf)).toEqual(['go-1','go-1'])

    // Queue T3 task on Go (both Go slots occupied), then dispatch title on Ollama while T3 is still queued.
    svc.pick(sid,'go')
    const id=await env.submit('t3-queued-before-title')
    await new Promise(r=>setTimeout(r,400))
    expect(env.host.requests).toHaveLength(2)

    // 0.3.0: a session's pick is read when its turn is served (lines.ts #pickOf; pick() serves the queue at once), so
    // switching this session to Ollama moves its queued T3 step there too: the title and the T3 step both land on
    // Ollama, neither waits behind the full Go, and Go gets nothing more.
    svc.pick(sid,'ollama')
    g.open(2);g.open(3)
    const titleResult=await directCall(env.host,sid,'h11-title')
    expect(titleResult.ok).toBe(true)
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(4)
    expect(env.host.requests.slice(2).map(endpointOf)).toEqual(['ollama-1','ollama-1'])

    // Free Go slots so the queued T3 task acquires go-1 and finishes cleanly.
    g.all()
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    await Promise.all(fillCalls)
    await env.agent.whenIdle()
    const proj=svc.project(sid)
    record('A5',{wire:env.host.requests.map(endpointOf),t3:{state:t3.job.state,result:t3.job.result},titleResult,markers:env.markers(id),proj})
    const t3At=env.host.requests.findIndex(c=>JSON.stringify(c.body.messages).includes('T3:t3-queued-before-title'))
    expect(t3At).toBeGreaterThanOrEqual(2)
    expect(env.host.requests.filter(c=>JSON.stringify(c.body.messages).includes('T3:t3-queued-before-title'))).toHaveLength(1)
    expect(t3.job.state).toBe('completed')
    expect(t3.job.result).toBe('offline answer '+t3At)
    expect(env.markers(id)).toEqual(['ollama-1'])
    expect(proj.lastReceipt).toMatchObject({endpointId:'ollama-1',state:'ok'})
    expect(proj.auxiliary?.lastReceipt).toMatchObject({endpointId:'ollama-1',state:'ok'})
    expect(env.host.requests.filter(c=>endpointOf(c)==='go-1')).toHaveLength(2)
  }finally{g.all();await env.close()}
},30_000)

it('A6: forged purpose without a lease or to paid provider is blocked without failing the active T3 task',async()=>{
  const sid='h11-a6',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const svc=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    svc.pick(sid,'go')
    const id=await env.submit('t3-forged-purpose')
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(1)

    const drainStream=async(provider:string,model:string)=>{
      let last:Record<string,unknown>|undefined
      for await(const chunk of env.host.ctx.llm.stream({
        provider,model,sessionId:SessionId(sid),purpose:'h11-title',
        messages:[{role:'user',content:[{type:'text',text:'forged'}]}],
      }) as AsyncIterable<Record<string,unknown>>)last=chunk
      return last
    }
    const forgedOllama=await drainStream('ollama-cloud',OLLAMA_MODEL)
    const forgedPaid=await drainStream('deepseek','deepseek-chat')
    expect(forgedOllama).toMatchObject({type:'finish',reason:{kind:'error',failure:{code:'DESKTOP_AGENT_ROUTE_BLOCKED'}}})
    expect(forgedPaid).toMatchObject({type:'finish',reason:{kind:'error',failure:{code:'DESKTOP_AGENT_ROUTE_BLOCKED'}}})
    expect(env.host.requests).toHaveLength(1)

    g.all()
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    await env.agent.whenIdle()
    record('A6',{wire:env.host.requests.map(endpointOf),forgedOllama,forgedPaid,t3:{state:t3.job.state,result:t3.job.result}})
    expect(t3.job.state).toBe('completed')
    expect(t3.job.result).toBe('offline answer 0')
    expect(env.host.requests).toHaveLength(1)
  }finally{g.all();await env.close()}
},30_000)

it('B: T3 task waits for a slot behind two other sessions; what T3 sees, then cancel',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-b',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'offline answer '+i)})
  try{
    const names=[0,1,2,3,4].map(i=>'h11-fill-'+i)
    for(const n of names)await env.host.create(n)
    const fills=names.map(n=>directCall(env.host,n))
    await waitIo(()=>env.host.requests.length,5)
    const id=await env.submit('queued')
    await vi.advanceTimersByTimeAsync(1500)
    await ioYield(5)
    const queued=await env.status(id)
    const events=await env.client.handle({kind:'events',id}) as unknown
    const flashWhileQueued=env.flash()
    const t0=Date.now()
    const cancel=await env.client.handle({kind:'cancel',id}) as Record<string,unknown>
    const t3=await driveFake(env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:8000}) as Promise<{job:Record<string,unknown>}>)
    const cancelMs=Date.now()-t0
    g.all();await Promise.all(fills)
    await vi.advanceTimersByTimeAsync(500)
    await env.agent.whenIdle()
    const row={queued:{state:queued.state,trace:queued.trace,phase:(queued as {phase?:unknown}).phase,
      wait:(queued as {wait?:unknown}).wait},events,flashWhileQueued,cancel,cancelMs,
      t3:{state:t3.job.state,error:t3.job.error},wire:env.host.requests.map(endpointOf),
      bridge:{markers:env.markers(id),timeline:env.db.timeline(env.scope,id)},flash:env.flash()}
    record('B',row)
    // Nothing was sent: the cancel is definite and nothing reaches the wire later.
    expect(env.host.requests).toHaveLength(5)
    expect(t3.job.state).toBe('cancelled')
  }finally{vi.useRealTimers();g.all();await env.close()}
},40_000)

it('C: T3 pins a route while the user changes it in the Flash panel',async()=>{
  const sid='h11-c'
  const env=await boot(sid,async({body})=>textReply(body.model,'offline answer'))
  try{
    const t3Pick=await env.client.handle({kind:'route',pick:'ollama'}) as Record<string,unknown>
    // The Flash panel writes through its own remote command.
    const panel=await env.host.ctx.typertGateway.invoke({peer:env.host.ctx.connection.browserPeer,
      namespace:'smartFlashSimulation',method:'request',args:{sessionId:sid,command:{kind:'pick',value:'go'}}}).catch((e:Error)=>({error:e.message}))
    const panelSvc=panel&&typeof panel==='object'&&'error' in panel?(subscriptionsOf(env.host.ctx)!.pick(sid,'go'),'service'):'remote'
    const t3Read=await env.client.handle({kind:'route'}) as Record<string,unknown>
    const id=await env.submit('after-conflict')
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    const events=env.db.events(env.scope,id).map(e=>e.type)
    const row={t3Pick,panel,panelVia:panelSvc,t3Read,t3:{state:t3.job.state},wire:env.host.requests.map(endpointOf),
      bridge:{markers:env.markers(id),events},flash:env.flash()}
    record('C',row)
    expect(t3.job.state).toBe('completed')
  }finally{await env.close()}
},30_000)

it('D: both subscriptions used up; nothing paid is sent and T3 is told why',async()=>{
  const sid='h11-d'
  const resetMs=Date.now()+3_600_000,reset=new Date(resetMs).toISOString()
  // This is about a task T3 got accepted. A Go reading that lands before the submit refuses it
  // instead (SUBSCRIPTION_EXHAUSTED), which happens on a busy machine: hold the reading until then.
  const accepted=Promise.withResolvers<void>()
  // 0.3.0 (lite/a DESIGN「额度检查不再是发送前的闸」): with the reading not in yet the step goes out once; a used-up
  // line answers as it really does (429, limit reached), is read, and rests until its reset. T3's work then waits for
  // the reset (unattended, rule 3) and is told so; nothing is ever sent to a paid line.
  const env=await boot(sid,async({body})=>Response.json({error:{message:body.model===GO_MODEL?'Weekly limit reached':'usage limit reached',
    type:'quota_exceeded',code:'quota_exceeded'}},{status:429}),{
    goUsage:async()=>{await accepted.promise;return Response.json({usage:Object.fromEntries(['rolling','weekly','monthly'].map(k=>[k,{percent:100,status:'rate-limited',resetsAt:reset}]))})},
    balanceUsd:0,
  })
  try{
    const id=await env.submit('both-empty')
    accepted.resolve()
    let waiting:{reason?:string;until?:number}|undefined
    await expect.poll(async()=>(waiting=(await env.status(id) as {waiting?:{reason?:string;until?:number}}).waiting)?.reason,{timeout:9000}).toBe('quota_reset')
    const mid=await env.status(id)
    const route=await env.client.handle({kind:'route'}) as Record<string,unknown>
    const wireWhileWaiting=env.host.requests.map(endpointOf)
    const row={t3:{state:mid.state,waiting,activity:(mid as {activity?:unknown}).activity},route,
      fetched:env.host.fetched,wire:wireWhileWaiting,events:env.db.events(env.scope,id),
      bridge:{markers:env.markers(id),timeline:env.db.timeline(env.scope,id)},flash:env.flash()}
    record('D',row)
    expect(['running','queued']).toContain(mid.state)
    expect(Math.abs((waiting?.until??0)-resetMs),'T3 is told when the quota comes back').toBeLessThan(120_000)
    // Each used-up line was asked at most once, and only subscription lines were ever asked.
    expect(wireWhileWaiting.filter(e=>e==='go-1').length).toBeLessThanOrEqual(1)
    expect(wireWhileWaiting.filter(e=>e==='ollama-1').length).toBeLessThanOrEqual(1)
    expect(wireWhileWaiting.every(e=>e==='go-1'||e==='ollama-1')).toBe(true)
    expect(env.host.fetched.filter(f=>f.startsWith('POST')).every(f=>/^POST https:\/\/(opencode\.ai|ollama\.com)\//.test(f))).toBe(true)
    // Stop works while it waits: cancelled at once, nothing more is sent.
    await env.client.handle({kind:'cancel',id})
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    expect(t3.job.state).toBe('cancelled')
    await new Promise(r=>setTimeout(r,300))
    expect(env.host.requests.map(endpointOf)).toEqual(wireWhileWaiting)
  }finally{accepted.resolve();await env.close()}
},30_000)

it('E: Go answers 429 mid-task, Ollama takes over; one T3 task, consistent receipts',async()=>{
  const sid='h11-e'
  const env=await boot(sid,async({body},i)=>i===0
    ?Response.json({error:{message:'capacity',type:'rate_limit_error'}},{status:429})
    :textReply(body.model,'offline answer'))
  try{
    const id=await env.submit('handover')
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    const list=await env.client.handle({kind:'list'}) as unknown[]
    const st=await env.status(id)
    const row={t3:{state:t3.job.state,result:t3.job.result,jobs:list.length,trace:st.trace},
      wire:env.host.requests.map(endpointOf),bridge:{markers:env.markers(id),timeline:env.db.timeline(env.scope,id)},
      flash:env.flash()}
    record('E',row)
    expect(list).toHaveLength(1)
    expect(st.trace?.endpoint).toBe(endpointOf(env.host.requests.at(-1)))
  }finally{await env.close()}
},30_000)

const sessionOfWire=(c:WireCall)=>{
  const text=JSON.stringify(c.body.messages)
  return /T3:[\w-]+/.exec(text)?.[0]??/S:[\w-]+/.exec(text)?.[0]
}

it('H: one T3 task beside three other sessions on two subscription accounts; no crossed endpoints or receipts',async()=>{
  const sid='h11-h',g=gates()
  const env=await boot(sid,async({body},i)=>{await g.wait(i);return textReply(body.model,'answer '+i)})
  try{
    const others=['h11-h1','h11-h2','h11-h3']
    for(const n of others)await env.host.create(n)
    const calls=[directCall(env.host,others[0]!)]
    const id=await env.submit('h-main')
    calls.push(directCall(env.host,others[1]!),directCall(env.host,others[2]!))
    await expect.poll(()=>env.host.requests.length,{timeout:4000}).toBe(4)
    const wire=env.host.requests.map(c=>({who:sessionOfWire(c),endpoint:endpointOf(c)}))
    const t3Mid=await env.status(id)
    const raw=(env.host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    const midProjection=Object.fromEntries([sid,...others].map(s=>[s,raw.project(s).active?.endpointId]))
    for(let i=0;i<4;i++)g.open(i)
    const t3=await env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
    await Promise.all(calls)
    const after=Object.fromEntries([sid,...others].map(s=>[s,raw.project(s).lastReceipt?.endpointId]))
    const t3Wire=wire.find(w=>w.who==='T3:h-main')
    const row={wire,t3:{state:t3.job.state,result:t3.job.result,mid:t3Mid.trace?.endpoint},
      bridge:{markers:env.markers(id),endpoint:env.db.timeline(env.scope,id)?.endpoint},midProjection,after}
    record('H',row)
    expect(t3Mid.trace?.endpoint).toBe(t3Wire?.endpoint)
    expect(env.markers(id)).toEqual([t3Wire?.endpoint])
    expect(t3.job.result).toBe('answer '+env.host.requests.findIndex(c=>sessionOfWire(c)==='T3:h-main'))
    for(const w of wire){
      const s=w.who!.startsWith('T3:')?sid:w.who!.slice(2)
      expect(midProjection[s]).toBe(w.endpoint)
      expect(after[s]).toBe(w.endpoint)
    }
  }finally{g.all();await env.close()}
},30_000)

it('G: usage reads fail or are still running when T3 submits',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-g'
  const slow=Promise.withResolvers<void>()
  let goReads=0
  const env=await boot(sid,async({body})=>textReply(body.model,'offline answer'),{
    goUsage:async()=>{goReads++;await slow.promise;return new Response('nope',{status:500})},
    balanceUsd:0,
  })
  try{
    const t0=Date.now()
    const id=await env.submit('usage-pending')
    await vi.advanceTimersByTimeAsync(1500)
    await ioYield(5)
    const mid=await env.status(id)
    const route=await env.client.handle({kind:'route'}) as Record<string,unknown>
    slow.resolve()
    const t3=await driveFake(env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:15000}) as Promise<{job:Record<string,unknown>}>,20_000)
    const row={ms:Date.now()-t0,goReads,mid:{state:mid.state,trace:mid.trace},routeWhileChecking:route,
      t3:{state:t3.job.state,error:t3.job.error},wire:env.host.requests.map(endpointOf),fetched:env.host.fetched,
      bridge:{markers:env.markers(id),events:env.db.events(env.scope,id).map(e=>e.type+':'+JSON.stringify(e.data).slice(0,120))},flash:env.flash()}
    record('G',row)
    // 0.3.0 (lite/a DESIGN「额度检查不再是发送前的闸」): a reading that fails or is still running does not hold T3's task;
    // it goes out once on the subscription line (Ollama, read empty, is not used), never on a paid one.
    expect(env.host.requests.map(endpointOf)).toEqual(['go-1'])
    expect(env.host.fetched.filter(f=>f.startsWith('POST')).every(f=>/^POST https:\/\/opencode\.ai\//.test(f))).toBe(true)
    expect(t3.job.state).toBe('completed')
    expect(goReads).toBeGreaterThanOrEqual(1)
  }finally{vi.useRealTimers();slow.resolve();await env.close()}
},40_000)

it('F: Bridge loads before Flash, then Flash is stopped and restarted between tasks',async()=>{
  const sid='h11-f'
  const host=await hostFixture(async({body})=>textReply(body.model,'offline answer'))
  vi.stubEnv('HOME',host.home);vi.stubEnv('USERPROFILE',host.home)
  const dir=join(host.home,'state','harness-bridge')
  enrollDevice(dir,sid,true)
  const db=new JobStore(join(dir,Bridge.LIVE_JOBS_FILE),{maxEventsPerJob:50}),client=new RememberedClient(dir)
  try{
    const sandbox=new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js',import.meta.url).href
    const {SandboxPolicyService}=await import(/* @vite-ignore */ sandbox)
    await host.ctx.plugin(SandboxPolicyService,{mode:'read-only',workspaceRoot:host.home})
    const bridgeFiber=await host.ctx.plugin(Bridge)
    const flashModule=await import('../../../../subscription/index.ts')
    let flash=await host.ctx.plugin(flashModule)
    const agent=await host.create(sid)
    const scope='live:'+sid
    const run=async(requestId:string)=>{
      try{
        const id=(await client.handle({kind:'submit',requestId,text:'T3:'+requestId}) as {id:string}).id
        const r=await client.handle({kind:'wait',id,until:'terminal',timeoutMs:6000}) as {job:Record<string,unknown>}
        return {state:r.job.state,error:r.job.error,markers:db.events(scope,id).filter(e=>e.type==='status.route').map(e=>(e.data as {endpoint:string}).endpoint)}
      }catch(e){return {thrown:(e as Error).message}}
    }
    const health=async()=>client.handle({kind:'health'}).catch((e:Error)=>({thrown:e.message}))
    const first=await run('bridge-first')
    await flash.dispose()
    const whileStopped=await run('flash-stopped')
    const healthStopped=await health()
    flash=await host.ctx.plugin(flashModule)
    const afterRestart=await run('flash-restarted')
    await agent.whenIdle()
    const row={bridgeState:bridgeFiber.state,first,whileStopped,healthStopped,afterRestart,wire:host.requests.map(endpointOf)}
    record('F',row)
    expect(first).toMatchObject({state:'completed'})
    expect(whileStopped).not.toMatchObject({state:'completed'})
    expect(host.requests).toHaveLength(2)
    expect(afterRestart).toMatchObject({state:'completed'})
  }finally{client.close();db.close();await host.close()}
},40_000)

it('F2: Flash is stopped while a T3 task is on the wire, then restarted; nothing is sent twice',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-f2',g=gates()
  const host=await hostFixture(async({body},i)=>{await g.wait(i);return textReply(body.model,'answer '+i)})
  vi.stubEnv('HOME',host.home);vi.stubEnv('USERPROFILE',host.home)
  const dir=join(host.home,'state','harness-bridge')
  enrollDevice(dir,sid,true)
  const db=new JobStore(join(dir,Bridge.LIVE_JOBS_FILE),{maxEventsPerJob:50}),client=new RememberedClient(dir)
  try{
    const sandbox=new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js',import.meta.url).href
    const {SandboxPolicyService}=await import(/* @vite-ignore */ sandbox)
    await host.ctx.plugin(SandboxPolicyService,{mode:'read-only',workspaceRoot:host.home})
    const flashModule=await import('../../../../subscription/index.ts')
    let flash=await host.ctx.plugin(flashModule)
    await host.ctx.plugin(Bridge)
    const agent=await host.create(sid)
    const scope='live:'+sid
    const id=(await client.handle({kind:'submit',requestId:'in-flight',text:'T3:in-flight'}) as {id:string}).id
    await waitIo(()=>host.requests.length,1)
    await flash.dispose()
    const afterStop=await client.handle({kind:'status',id,trace:true}).catch((e:Error)=>({thrown:e.message})) as Record<string,unknown>
    flash=await host.ctx.plugin(flashModule)
    g.open(0)
    const t3=await driveFake(client.handle({kind:'wait',id,until:'terminal',timeoutMs:7000}) as Promise<{job:Record<string,unknown>}>)
    await agent.whenIdle().catch(()=>{})
    await vi.advanceTimersByTimeAsync(800)
    const raw=(host.ctx as unknown as {get(n:string):any}).get('smartFlashSubscriptions')
    const row={afterStop:{state:afterStop.state,thrown:afterStop.thrown},t3:{state:t3.job.state,error:t3.job.error,result:t3.job.result},
      wire:host.requests.map(endpointOf),bridge:{markers:db.events(scope,id).filter(e=>e.type==='status.route').map(e=>(e.data as {endpoint:string}).endpoint),
      timeline:db.timeline(scope,id)},flashNew:raw?.view(sid)?.receipts?.map((r:{endpointId:string;state:string})=>r.endpointId+':'+r.state)}
    record('F2',row)
    expect(host.requests).toHaveLength(1)
    expect(t3.job.state).not.toBe('completed')
  }finally{vi.useRealTimers();g.all();client.close();db.close();await host.close()}
},40_000)

it('E2: T3 pins Go and Go answers 429',async()=>{
  vi.useFakeTimers(FAKE_CLOCK)
  const sid='h11-e2'
  const env=await boot(sid,async({body})=>body.model===GO_MODEL
    ?Response.json({error:{message:'capacity',type:'rate_limit_error'}},{status:429})
    :textReply(body.model,'offline answer'))
  try{
    const pinned=await env.client.handle({kind:'route',pick:'go'}) as Record<string,unknown>
    const id=await env.submit('pinned-go')
    const t3=await driveFake(env.client.handle({kind:'wait',id,until:'terminal',timeoutMs:8000}) as Promise<{job:Record<string,unknown>}>,12_000)
    const after=await env.client.handle({kind:'route'}) as Record<string,unknown>
    const row={pinned:pinned.mode,t3:{state:t3.job.state,error:t3.job.error,result:t3.job.result},routeAfter:after.mode,
      wire:env.host.requests.map(endpointOf),bridge:{markers:env.markers(id),events:env.db.events(env.scope,id).map(e=>e.type+':'+JSON.stringify(e.data).slice(0,100))},flash:env.flash()}
    record('E2',row)
  }finally{vi.useRealTimers();await env.close()}
},30_000)

// 0.2.19, found in the real window on 2026-12-16: the Bridge asked for `channels` and `capacity`, which the stable
// projection never carried, read "unknown" and ran one task at a time. Both real plugins together, no injected number.
it('H: the Bridge learns from Smart Flash how many subscription requests fit at once, and keeps one line for the owner',async()=>{
  const sid='h11-lines'
  const env=await boot(sid,async({body})=>textReply(body.model,'offline'))
  try{
    const flash=(env.host.ctx as unknown as {get(n:string):{project(id:string):{lines?:number}}}).get('smartFlashSubscriptions')
    expect(flash.project(sid).lines).toBe(5) // Go 2 + Ollama 3; the paid route in the default plan never counts
    const health=await env.client.handle({kind:'health'}) as {parallel?:{enabled:boolean;max:number}}
    expect(health.parallel).toMatchObject({enabled:true,max:4})
  }finally{await env.close()}
},30_000)
