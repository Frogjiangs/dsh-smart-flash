/** 0.4.25 · 主订阅请求为什么走这条线（LiveView.receipts[].routeReason）。
 * 真实 Lines，内存方案、假额度、模拟时钟；不碰宿主、网络、凭据。
 * 每条都先证明确实走了那条线，再看写下的原因；没有证据的写 undefined。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointConfig,EndpointPlan,EndpointStore} from '../../../src/endpoints.ts'
import {DEFAULT_REGISTRY,OFFICIAL_BALANCE_ROUTE as OFF} from '../../../subscription/channels.ts'
import type {LiveBinding} from '../../../subscription/contracts.ts'
import {Lines,type AcquireOptions,type LinesDeps,type Seat,type Target} from '../../../subscription/lines.ts'

type Row={id:string;route?:string;limit?:number;enabled?:boolean}
const open:Lines[]=[]
beforeEach(()=>{vi.useFakeTimers({now:Date.UTC(2026,11,21,22),toFake:['setTimeout','clearTimeout','Date','performance']})})
afterEach(()=>{for(const l of open.splice(0))l.dispose();vi.useRealTimers()})
const signal=()=>new AbortController().signal
const flush=async(ms=0)=>{await vi.advanceTimersByTimeAsync(ms);for(let i=0;i<10;i++)await Promise.resolve()}

function setup(rows:Row[],extra:Partial<LinesDeps>={}){
  const left:Record<string,number>={}
  const all=rows.map(r=>({route:'ollama',limit:1,enabled:true,...r}))
  let plan:EndpointPlan={revision:1,
    groups:all.map(r=>({id:'g-'+r.id,route:r.route,label:r.id,limit:r.limit})),
    endpoints:all.map(r=>({id:r.id,label:r.id,route:r.route,group:'g-'+r.id,limit:r.limit,enabled:r.enabled,providerRef:'p-'+r.id,
      ...r.route===OFF?{paidApproved:r.enabled}:{}}))}
  const store:EndpointStore={read:()=>structuredClone(plan),save:p=>{plan=structuredClone(p);return structuredClone(p)}}
  const target=(ep:EndpointConfig):Target=>({route:ep.route,provider:ep.providerRef!,model:'fake',baseURL:'https://fake.invalid/v1'})
  const check=async(ep:EndpointConfig):Promise<LiveBinding>=>({...target(ep),account:'a-'+ep.id,eligible:true,checkedAt:Date.now(),
    windows:[{key:'month',percent:100-(left[ep.id]??50),status:'ok',resetsAt:new Date(Date.now()+10*86_400_000).toISOString()}]})
  const lines=new Lines({store,registry:DEFAULT_REGISTRY,target,check,...extra})
  open.push(lines)
  const ask=(id:string,o:AcquireOptions={},purpose?:string,prefer?:string)=>lines.acquire(id,signal(),prefer,purpose,{primary:true,...o})
  const take=async(id:string,o:AcquireOptions={},purpose?:string,prefer?:string):Promise<Seat>=>{
    const seat=await ask(id,o,purpose,prefer)
    expect(seat.admit()).toBe(true)
    return seat
  }
  const sent=async(id:string,o:AcquireOptions={})=>{const s=await take(id,o);s.finish({state:'ok'});return s.endpointId}
  const rowsOf=(id:string)=>lines.view(id).receipts
  const why=(id:string)=>rowsOf(id).map(r=>r.routeReason)
  const set=async(next:Record<string,number>)=>{Object.assign(left,next);await lines.refresh(signal())}
  const toggle=(id:string,enabled:boolean)=>{
    const p=lines.endpointPlan();p.endpoints.find(e=>e.id===id)!.enabled=enabled;lines.save(p)
  }
  /** Fill one line from another session, by picking its provider. */
  const hold=async(route:string,id:string)=>{lines.pick('holder-'+id,route,'user');const s=await take('holder-'+id);expect(s.endpointId).toBe(id);return s}
  return {lines,ask,take,sent,rowsOf,why,set,toggle,hold}
}
const two=()=>setup([{id:'a'},{id:'b'}])
/** What step.ts passes for the next try of the same step. */
const next=(s:Seat):AcquireOptions=>({avoidEndpoints:[s.endpointId],avoidRoutes:[s.route]})

describe('选路原因：只写证实过的',()=>{
  it('首次与沿用；准入前没有，准入时才写',async()=>{
    const t=two();await t.set({a:80,b:40})
    const seat=await t.ask('s')
    expect(Object.hasOwn(t.rowsOf('s')[0]!,'routeReason')).toBe(false)
    expect(seat.admit()).toBe(true)
    expect(t.why('s')).toEqual(['first'])
    seat.finish({state:'ok'})
    expect(await t.sent('s')).toBe(seat.endpointId)
    expect(t.why('s')).toEqual(['first','retained'])
  })

  it('辅助、官方按量不写，也不影响主请求后面的原因',async()=>{
    const t=setup([{id:'a'},{id:'pay',route:OFF}]);await t.set({})
    ;(await t.take('s',{},'session-title')).finish({state:'ok'})
    expect(await t.sent('s')).toBe('a')
    const busy=await t.hold('ollama','a')
    t.lines.pick('s',OFF,'user')
    const paid=await t.take('s')
    expect(paid.billing).toBe('payg')
    paid.finish({state:'ok'})
    busy.finish({state:'ok'})
    t.lines.pick('s','auto','user')
    expect(await t.sent('s')).toBe('a')
    expect(t.why('s')).toEqual([undefined,'first',undefined,'retained'])
    expect(t.rowsOf('s').filter(r=>r.auxiliary||r.route===OFF).some(r=>Object.hasOwn(r,'routeReason'))).toBe(false)
  })

  it('没准入、或准入后其实没发出的都不写，下一笔仍是首次',async()=>{
    const t=two();await t.set({a:80,b:40})
    const withdrawn=await t.ask('s')
    t.toggle(withdrawn.endpointId,false)
    expect(withdrawn.admit()).toBe(false)
    withdrawn.finish({state:'unsent'})
    t.toggle(withdrawn.endpointId,true)
    const headers=await t.take('s')
    headers.finish({state:'unsent'})
    expect(t.rowsOf('s').some(r=>Object.hasOwn(r,'routeReason'))).toBe(false)
    await t.sent('s')
    expect(t.why('s')).toEqual([undefined,undefined,'first'])
  })

  it('第一笔被停止后没有成功账号：再发不冒充首次，也不冒充沿用',async()=>{
    const t=two();await t.set({a:80,b:40})
    ;(await t.take('s')).finish({state:'cancelled'})
    await t.sent('s')
    await t.sent('s')
    expect(t.why('s')).toEqual(['first',undefined,'retained'])
  })

  it('接着未完成的一轮（DSH 重启过）不说首次',async()=>{
    const t=two();await t.set({})
    ;(await t.take('s',{},undefined,'p-b')).finish({state:'ok'})
    expect(t.why('s')).toEqual([undefined])
  })

  it('手选生效；子会话跟随父会话的手选；选的线用不了而走别的不说手选',async()=>{
    const t=setup([{id:'go',route:'go',limit:2},{id:'a',limit:2}]);await t.set({})
    t.lines.pick('s','ollama','user')
    expect([await t.sent('s'),await t.sent('s')]).toEqual(['a','a'])
    t.lines.pick('s','go','user')
    expect(await t.sent('s')).toBe('go')
    t.lines.followPick('child','s')
    expect(await t.sent('child',{primary:false,background:true})).toBe('go')
    t.lines.pick('s','auto','user')
    expect(await t.sent('s')).toBe('go')
    expect(t.why('s')).toEqual(['manual','manual','manual','retained'])
    expect(t.why('child')).toEqual(['manual'])
    t.lines.pick('new','go','user')
    t.toggle('go',false)
    expect(await t.sent('new')).toBe('a')
    expect(t.why('new')).toEqual([undefined])
  })

  it('0.5.0 移除 checkpoint-choice 后，压缩后原号健康则一律沿用，不产生 checkpoint 换号原因（INV-12C）',async()=>{
    const t=two();await t.set({a:80,b:78})
    expect(await t.sent('s')).toBe('a')
    expect(await t.sent('s',{afterCheckpoint:true})).toBe('a')
    await t.set({a:20})
    expect(await t.sent('s')).toBe('a')
    expect(await t.sent('s',{afterCheckpoint:true})).toBe('a')
    await t.set({a:90})
    expect(await t.sent('s')).toBe('a')
    expect(t.why('s')).toEqual(['first','retained','retained','retained','retained'])
  })

  it('压缩后原号已停用而换号，是原号不可用，不是重选',async()=>{
    const t=two();await t.set({a:80,b:40})
    expect(await t.sent('s')).toBe('a')
    t.toggle('a',false)
    expect(await t.sent('s',{afterCheckpoint:true})).toBe('b')
    expect(t.why('s')).toEqual(['first','unavailable'])
  })

  it('等满两分钟才换号写等位到期；没等满就轮到原号仍是沿用',async()=>{
    const t=setup([{id:'go',route:'go'},{id:'a'}]);await t.set({})
    t.lines.pick('s','go','user');await t.sent('s');t.lines.pick('s','auto','user')
    const early=await t.hold('go','go')
    const first=t.ask('s')
    await flush(119_000)
    early.finish({state:'ok'})
    const kept=await first
    expect([kept.endpointId,kept.admit()]).toEqual(['go',true])
    kept.finish({state:'ok'})
    const late=await t.hold('go','go')
    // Foreground input can take the last free subscription seat at the normal deadline.
    const second=t.ask('s')
    await flush(119_999)
    expect(t.rowsOf('s')).toHaveLength(2)
    await flush(20)
    const moved=await second
    expect([moved.endpointId,moved.admit()]).toEqual(['a',true])
    moved.finish({state:'ok'});late.finish({state:'ok'})
    expect(t.why('s')).toEqual(['manual','retained','wait-expired'])
  })

  it.each([['余额差距大，仍按到期走',10,'wait-expired'],['余额相近，按到期走',50,'wait-expired']] as const)(
    '移除 checkpoint-choice 后等位到期撞上压缩标记：%s',async(_,left,reason)=>{
      const t=setup([{id:'a'},{id:'b'}]);await t.set({a:80,b:50})
      expect(await t.sent('s')).toBe('a')
      t.toggle('b',false);const a=await t.take('x');t.toggle('b',true)
      const b=await t.take('y')
      expect([a.endpointId,b.endpointId]).toEqual(['a','b'])
      await t.set({a:left})
      const wait=t.ask('s',{afterCheckpoint:true,unattended:true})
      await flush(120_020)
      expect(t.rowsOf('s')).toHaveLength(1)
      b.finish({state:'ok'})
      await flush()
      const moved=await wait
      expect([moved.endpointId,moved.admit()]).toEqual(['b',true])
      expect(t.why('s')).toEqual(['first',reason])
      moved.finish({state:'ok'});a.finish({state:'ok'})
    })

  it('同一步失败改道写重试，首笔和官方失败也算；退回同一条线不算改道',async()=>{
    const t=two();await t.set({a:80,b:40})
    const bad=await t.take('s')
    bad.finish({state:'refused',reason:'upstream',retryMs:1_000})
    const other=await t.take('s',next(bad))
    expect(other.endpointId).not.toBe(bad.endpointId)
    other.finish({state:'ok'})
    expect(t.why('s')).toEqual(['first','retry'])

    const one=setup([{id:'a'},{id:'pay',route:OFF}]);await one.set({})
    await one.sent('s')
    const again=await one.take('s')
    again.finish({state:'refused',reason:'upstream',retryMs:500})
    const same=one.ask('s',{...next(again),subscriptionOnly:true})
    await flush(600)
    expect((await same).admit()).toBe(true)
    ;(await same).finish({state:'ok'})
    one.lines.pick('s',OFF,'user')
    const paid=await one.take('s')
    expect(paid.billing).toBe('payg')
    paid.finish({state:'unknown'})
    one.lines.pick('s','auto','user')
    ;(await one.take('s',{...next(paid),subscriptionOnly:true})).finish({state:'ok'})
    expect(one.why('s')).toEqual(['first','retained','retained',undefined,'retry'])
  })

  it('手选线路里换账号：失败写重试；失败后用户改选别的线写手选',async()=>{
    const t=setup([{id:'a'},{id:'b'},{id:'go',route:'go'}]);await t.set({a:80,b:40})
    t.lines.pick('s','ollama','user')
    const bad=await t.take('s')
    bad.finish({state:'refused',reason:'rate',retryMs:60_000})
    const other=await t.take('s',next(bad))
    expect(other.route).toBe('ollama')
    other.finish({state:'refused',reason:'rate',retryMs:60_000})
    t.lines.pick('s','go','user')
    const go=await t.take('s',{avoidEndpoints:[bad.endpointId,other.endpointId],avoidRoutes:['ollama']})
    expect(go.endpointId).toBe('go')
    go.finish({state:'ok'})
    expect(t.why('s')).toEqual(['manual','retry','manual'])
  })

  it('座位撤回没发出，不算本步失败',async()=>{
    const t=two();await t.set({a:80,b:40})
    await t.sent('s')
    const seat=await t.ask('s')
    t.toggle(seat.endpointId,false)
    expect(seat.admit()).toBe(false)
    seat.finish({state:'unsent'})
    ;(await t.take('s',next(seat))).finish({state:'ok'})
    expect(t.why('s')).toEqual(['first',undefined,'unavailable'])
  })

  it('原号在歇、装不下、看不了图：新的一步写不可用',async()=>{
    const rest=two();await rest.set({a:80,b:40})
    await rest.sent('s')
    ;(await rest.take('x')).finish({state:'ok'})
    const bad=await rest.take('s')
    bad.finish({state:'refused',reason:'rate',retryMs:60_000})
    expect(await rest.sent('s')).toBe('b')
    expect(rest.why('s')).toEqual(['first','retained','unavailable'])

    const size=setup([{id:'a'},{id:'b'}],{contextWindow:ep=>ep.id==='a'?200_000:1_000_000});await size.set({a:80,b:40})
    await size.sent('s')
    expect(await size.sent('s',{minContextTokens:300_000})).toBe('b')
    expect(size.why('s')).toEqual(['first','unavailable'])

    const image=setup([{id:'a'},{id:'b'}],{supportsImage:ep=>ep.id==='b'});await image.set({a:80,b:40})
    await image.sent('s')
    expect(await image.sent('s',{requireImage:true})).toBe('b')
    expect(image.why('s')).toEqual(['first','unavailable'])
  })

  it('都看不了图时，原号只是满员就不说它不可用',async()=>{
    const t=setup([{id:'a'},{id:'b'}],{supportsImage:()=>false});await t.set({a:80,b:40})
    expect(await t.sent('s')).toBe('a')
    t.toggle('b',false);const busy=await t.take('x');t.toggle('b',true)
    expect(await t.sent('s',{requireImage:true})).toBe('b')
    busy.finish({state:'ok'})
    expect(t.why('s')).toEqual(['first',undefined])
  })

  it('写下后不随改选、停用、失败改变；看面板和预览不影响下一笔',async()=>{
    const t=two();await t.set({a:80,b:40})
    await t.sent('s')
    const seat=await t.take('s')
    const seen=t.rowsOf('s')
    t.lines.pick('s','ollama','user')
    t.toggle('b',false)
    seat.finish({state:'refused',reason:'auth'})
    expect(t.why('s')).toEqual(['first','retained'])
    seen[0]!.routeReason='retry'
    for(let i=0;i<20;i++)t.lines.view('fresh')
    expect(t.why('s')).toEqual(['first','retained'])
    t.toggle('b',true)
    expect(await t.sent('fresh')).toBe('b')
    expect(t.why('fresh')).toEqual(['first'])
  })
})
