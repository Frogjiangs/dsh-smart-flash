/** What the panel says about a wait, against what the router (Lines) then does. Fake accounts, no network. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan,EndpointStore} from '../../../src/endpoints.ts'
import {asLiveView,clock,formatWaitingText,type LiveViewExt} from '../../../subscription/client-live.tsx'
import type {LiveBinding,LiveMeter} from '../../../subscription/contracts.ts'
import {liteRouter} from '../lite-router.ts'

const T0=Date.UTC(2026,11,16,8,30,0),H=3_600_000
beforeEach(()=>{vi.useFakeTimers({now:T0,toFake:['Date','setTimeout','clearTimeout']})})
const open:(()=>void)[]=[]
afterEach(()=>{for(const f of open.splice(0))f();vi.useRealTimers()})

type Row=[id:string,route:string,label:string,ref:string,limit?:number]
const A:Row=['go-1','go','主号','opencode-go'],B:Row=['go-2','go','备用','opencode-go-2'],OL1:Row=['ol-1','ollama','主号','ollama-cloud'],OL2:Row=['ol-2','ollama','备用','ollama-cloud-2'],PAID:Row=['ds','deepseek-api','DeepSeek 官方余额','deepseek',4]
const planOf=(...rows:Row[]):EndpointPlan=>({revision:1,
  groups:rows.map(([id,route,label,,limit=1])=>({id:id+'-g',route,label,limit})),
  endpoints:rows.map(([id,route,label,providerRef,limit=1])=>({id,route,group:id+'-g',label,limit,enabled:true,providerRef,
    ...route==='deepseek-api'?{paidApproved:true}:{}}))} as EndpointPlan)
/** spent[id]：这个账号的用量读数说用完，几点恢复。 */
function rig(rows:Row[],spent:Record<string,number|undefined>={}){
  const p=planOf(...rows)
  const check=async(ep:{id:string;route:string;providerRef?:string}):Promise<LiveBinding>=>{
    const out=ep.id in spent
    const meter:LiveMeter={eligible:!out,checkedAt:Date.now(),windows:[{key:'rolling',percent:out?100:10,status:out?'rate-limited':'ok',
      resetsAt:new Date(spent[ep.id]??Date.now()+H).toISOString()}]} as LiveMeter
    return {route:ep.route,provider:ep.providerRef!,model:'m',baseURL:'https://x.invalid',account:'a',...ep.route==='deepseek-api'
      ?{eligible:true,checkedAt:Date.now(),quotaUnknown:true,balanceCny:8}:meter} as never
  }
  const lines=liteRouter({read:()=>structuredClone(p),save:(n:EndpointPlan)=>n} as unknown as EndpointStore,check as never)
  open.push(()=>lines.dispose())
  const ask=(id='me',o:object={primary:true},prefer?:string)=>{
    const c=new AbortController(),r:{seat?:any;error?:string}={}
    void lines.acquire(id,c.signal,prefer,undefined,o).then(s=>{r.seat=s;s.admit!()},e=>{r.error=String(e.message)})
    return {...r,stop:()=>c.abort(),get got(){return r.seat?.endpointId as string|undefined},get error(){return r.error},seat:()=>r.seat}
  }
  const say=():string=>{
    const v=asLiveView(JSON.parse(JSON.stringify({...lines.view('me'),projection:{waiting:lines.waiting('me'),waitDetail:lines.waitDetail('me')}})))! as LiveViewExt
    return v.projection?.waiting?formatWaitingText(v.projection.waiting,v.projection.waitDetail,v,Date.now()):'（不在等）'
  }
  return {lines,ask,say,spent}
}
const flush=()=>vi.advanceTimersByTimeAsync(0)
/** 只许去 ref 这个账号。 */
const only=(r:ReturnType<typeof rig>,ref:string)=>({excludeEndpoints:r.lines.endpointPlan().endpoints.filter(e=>e.providerRef!==ref).map(e=>e.id)})
/** 本会话先在 home 上答过一次，成为原账号。 */
async function home(r:ReturnType<typeof rig>,ref:string){
  const s=await r.lines.acquire('me',new AbortController().signal,undefined,undefined,only(r,ref))
  s.admit!();s.finish({state:'ok'});await flush()
}
const hold=async(r:ReturnType<typeof rig>,ref:string)=>{const s=await r.lines.acquire('x-'+ref,new AbortController().signal,undefined,undefined,only(r,ref));s.admit!();return s}

describe('「最晚等到几点，之后可换空闲订阅」',()=>{
  it('Go 同路由自由池：原号满载时 0s 无损分流同路由兄弟号，不排队（INV-02c）',async()=>{
    const r=rig([A,B]);await home(r,'opencode-go');await hold(r,'opencode-go')
    const w=r.ask();await flush()
    expect(r.say()).toBe('（不在等）')
    expect(w.got).toBe('go-2')
  })
  it('隔离商（Ollama）同路由兄弟有空位：面板说 15 秒短等，到时真的换过去（INV-02d/e）',async()=>{
    const r=rig([OL1,OL2]);await home(r,'ollama-cloud');await hold(r,'ollama-cloud')
    const w=r.ask();await vi.advanceTimersByTimeAsync(1_000)
    const said=r.say()
    await vi.advanceTimersByTimeAsync(14_500)
    expect(said).toContain(`。到 ${clock(T0+15_000,true)} 还没空位，就换有空位的订阅`);expect(w.got).toBe('ol-2')
  })
  it('跨渠道订阅有空位：面板说 120 秒，到时真的换过去',async()=>{
    const r=rig([OL1,A]);await home(r,'ollama-cloud');await hold(r,'ollama-cloud')
    const w=r.ask();await vi.advanceTimersByTimeAsync(1_000)
    const said=r.say()
    await vi.advanceTimersByTimeAsync(119_500)
    expect(said).toContain(`。到 ${clock(T0+120_000,true)} 还没空位，就换有空位的订阅`);expect(w.got).toBe('go-1')
  })
  it('别的订阅额度用完、几天后才恢复：不该说到点可换',async()=>{
    const r=rig([A,B],{'go-2':T0+72*H});await r.lines.refresh();await home(r,'opencode-go');await hold(r,'opencode-go')
    const w=r.ask();await vi.advanceTimersByTimeAsync(1_000)
    const said=r.say()
    await vi.advanceTimersByTimeAsync(119_500)
    expect(w.got).toBeUndefined()
    expect(said).not.toContain('换有空位的订阅')
  })
  it('别的订阅密钥失效：不说到点可换',async()=>{
    const r=rig([A,B]);await home(r,'opencode-go')
    ;(await hold(r,'opencode-go-2')).finish({state:'refused',reason:'auth'})
    await hold(r,'opencode-go')
    const w=r.ask();await vi.advanceTimersByTimeAsync(1_000)
    expect(r.say()).not.toContain('换有空位的订阅')
  })
})

describe('官方开着，等原账号',()=>{
  /** 等待途中原账号变成 state：只是满着就照说的时刻走官方，坏了就当场走。 */
  const cases:[string,(s:any,r:ReturnType<typeof rig>)=>void][]=[
    ['原账号被限流',s=>s.finish({state:'refused',reason:'rate',retryMs:60_000})],
    ['原账号线路故障',s=>s.finish({state:'refused',reason:'upstream',retryMs:60_000})],
    ['原账号额度用完',(s,r)=>{r.spent['go-1']=T0+3*H;s.finish({state:'refused',reason:'quota'})}],
    ['原账号密钥失效',s=>s.finish({state:'refused',reason:'auth'})],
  ]
  it.each(cases)('%s：当场走官方',async(_name,turn)=>{
    const r=rig([A,B,PAID]);await home(r,'opencode-go')
    const mine=await hold(r,'opencode-go');await hold(r,'opencode-go-2')
    const w=r.ask();await vi.advanceTimersByTimeAsync(1_000)
    expect(w.got).toBeUndefined()
    turn(mine,r);await vi.advanceTimersByTimeAsync(1_000)
    expect(w.got).toBe('ds')
  })
  it('一直满着：说的那一刻之前不花钱，到点真的走官方；停止后再发，重新等两分钟',async()=>{
    const r=rig([A,B,PAID]);await home(r,'opencode-go');await hold(r,'opencode-go');await hold(r,'opencode-go-2')
    const w=r.ask('me',{primary:true,unattended:true});await vi.advanceTimersByTimeAsync(1_000)
    expect(r.say()).toMatch(new RegExp(`。可能扣费：到 ${clock(T0+120_000,true)} 还没空位，就换有空位的订阅，都没有就用官方余额$`))
    await vi.advanceTimersByTimeAsync(118_900);expect(w.got).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200);expect(w.got).toBe('ds')
    w.seat().finish({state:'ok'})
    const one=r.ask();await vi.advanceTimersByTimeAsync(60_000);one.stop();await flush()
    const again=r.ask();await vi.advanceTimersByTimeAsync(119_000)
    expect([one.got,again.got]).toEqual([undefined,undefined])
    await vi.advanceTimersByTimeAsync(1_100);expect(again.got).toBe('ds')
  })
})

describe('任务「在哪个账号」是不是下一次真会用的',()=>{
  const child=async(r:ReturnType<typeof rig>,ref='opencode-go')=>{
    r.lines.followPick('kid','me')
    const s=await r.lines.acquire('kid',new AbortController().signal,undefined,undefined,{...only(r,ref),background:true})
    s.admit!();s.finish({state:'ok'});await flush()
  }
  it.each([['额度用完','quota'],['被限流','rate'],['密钥无效','auth']] as const)('跑工具期间原账号%s：面板写的和下一笔真去的',async(name,reason)=>{
    const r=rig([['go-1','go','主号','opencode-go',3],['go-2','go','备用','opencode-go-2',3]]);await child(r)
    const other=await hold(r,'opencode-go')
    if(reason==='quota')r.spent['go-1']=T0+3*H
    other.finish({state:'refused',reason,retryMs:60_000});await vi.advanceTimersByTimeAsync(500)
    const f=r.lines.view('me').followers
    const next=r.ask('kid',{background:true});await flush()
    expect(f).toMatchObject({total:1})
    expect(next.got).toBe('go-2')
    expect(f!.accounts,'写着在主号，下一笔却去了备用').not.toContainEqual({group:'go-1-g',count:1})
  })
})
