/** 0.4.26 起，0.4.36 改成从对话记录里认 · 关掉又打开（重启、升级、子任务做完再派话）的对话回到上次成功的订阅账号。
 * 真实 Lines 和真实的历史读取，内存方案、假额度、模拟时钟；不碰宿主、网络、凭据。
 * 和 DSH 一样，每个对话的记录由这边留着：答成功才写进回执，关掉对话不丢，发送时整份带上。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointConfig,EndpointPlan,EndpointStore} from '../../../src/endpoints.ts'
import {DEFAULT_REGISTRY,OFFICIAL_BALANCE_ROUTE as OFF} from '../../../subscription/channels.ts'
import type {LiveBinding} from '../../../subscription/contracts.ts'
import {lastSubscription,wrapLiveReplay} from '../../../subscription/history.ts'
import {Lines,type AcquireOptions,type Seat,type Target} from '../../../subscription/lines.ts'

type Row={id:string;route?:string;limit?:number}
const open:Lines[]=[]
beforeEach(()=>{vi.useFakeTimers({now:Date.UTC(2026,11,21,22),toFake:['setTimeout','clearTimeout','Date','performance']})})
afterEach(()=>{for(const l of open.splice(0))l.dispose();vi.useRealTimers()})
const signal=()=>new AbortController().signal
const flush=async(ms=0)=>{await vi.advanceTimersByTimeAsync(ms);for(let i=0;i<10;i++)await Promise.resolve()}
const CHILD:AcquireOptions={background:true}
type Log=Map<string,unknown[]>

async function setup(rows:Row[]=[{id:'a',limit:3},{id:'b',limit:3}],log:Log=new Map(),model='fake'){
  const all=rows.map(r=>({route:'ollama',limit:1,...r}))
  let plan:EndpointPlan={revision:1,
    groups:all.map(r=>({id:'g-'+r.id,route:r.route,label:r.id,limit:r.limit})),
    endpoints:all.map(r=>({id:r.id,label:r.id,route:r.route,group:'g-'+r.id,limit:r.limit,enabled:true,providerRef:'p-'+r.id,
      ...r.route===OFF?{paidApproved:true}:{}}))}
  const store:EndpointStore={read:()=>structuredClone(plan),save:p=>{plan=structuredClone(p);return structuredClone(p)}}
  const target=(ep:EndpointConfig):Target=>({route:ep.route,provider:ep.providerRef!,model,baseURL:'https://fake.invalid/v1'})
  const check=async(ep:EndpointConfig):Promise<LiveBinding>=>({...target(ep),account:'x-'+ep.id,eligible:true,checkedAt:Date.now(),
    windows:[{key:'month',percent:50,status:'ok',resetsAt:new Date(Date.now()+10*86_400_000).toISOString()}]})
  const lines=new Lines({store,registry:DEFAULT_REGISTRY,target,check})
  open.push(lines)
  await lines.refresh(signal())
  const ask=(id:string,o:AcquireOptions={},purpose?:string,at=signal())=>
    lines.acquire(id,at,undefined,purpose,{answered:lastSubscription((log.get(id)??[]) as never),...o})
  const wrote=(id:string,s:Seat)=>{log.set(id,[...log.get(id)??[],{role:'assistant',id:'m',content:[],source:{replayState:wrapLiveReplay(s,undefined)}}])}
  const take=async(id:string,o:AcquireOptions={},purpose?:string):Promise<Seat>=>{const s=await ask(id,o,purpose);expect(s.admit()).toBe(true);return s}
  const say=async(id:string,o:AcquireOptions=CHILD,purpose?:string)=>{const s=await take(id,o,purpose);s.finish({state:'ok'});if(!purpose)wrote(id,s);return s.endpointId}
  const why=(id:string)=>lines.view(id).receipts.map(r=>r.routeReason)
  const edit=(change:(p:EndpointPlan)=>void)=>{const p=lines.endpointPlan();change(p);lines.save(p)}
  const row=(p:EndpointPlan,id:string)=>p.endpoints.find(e=>e.id===id)!
  /** 父在 a、子在 b，子做完一轮后被释放。此时重新选号会选 a（次数相同，排在前）。 */
  const finished=async(id='C')=>{
    expect([await say('P',{}),await say(id)]).toEqual(['a','b'])
    lines.forgetSession(id,true)
  }
  /** 占满一条线。 */
  const fill=async(id:string,n:number)=>{
    const route=row(lines.endpointPlan(),id).route
    const held:Seat[]=[]
    for(let i=0;i<n;i++){const s=await take(`h-${id}-${i}`,{avoidEndpoints:lines.endpointPlan().endpoints.map(e=>e.id).filter(x=>x!==id)});expect([s.endpointId,s.route]).toEqual([id,route]);held.push(s)}
    return held
  }
  return {lines,log,ask,take,wrote,say,why,edit,row,finished,fill}
}

describe('关掉又打开的对话',()=>{
  it('回到原账号，如实写“沿用原账号”；关掉时不留占用、回执、选择',async()=>{
    const t=await setup();await t.finished()
    expect(t.lines.seatsOut()).toBe(0)
    expect(t.lines.view('C')).toMatchObject({receipts:[],pick:'auto'})
    expect([await t.say('C'),await t.say('C'),await t.say('C')]).toEqual(['b','b','b'])
    expect(t.why('C')).toEqual(['retained','retained','retained'])
    t.lines.forgetSession('C',true)
    expect(await t.say('C')).toBe('b')
    expect(t.why('C')).toEqual(['retained'])
  })
  it('插件重新加载（重启、升级）后一样：你的对话、子任务各回各的',async()=>{
    const t=await setup();await t.finished()
    t.lines.dispose()
    const again=await setup(undefined,t.log)
    expect([await again.say('C'),await again.say('P',{primary:true})]).toEqual(['b','a'])
    expect([again.why('C'),again.why('P')]).toEqual([['retained'],['retained']])
  })
  it('没有记录的对话照新对话选；另一个对话的账号不会借过来',async()=>{
    const t=await setup();await t.finished()
    expect(await t.say('D')).toBe('a')
    expect(t.why('D')).toEqual(['first'])
  })
  it('只改模型、只有辅助请求、只看面板后又释放，都不丢记录',async()=>{
    const t=await setup();await t.finished()
    t.lines.forgetSession('C',true)
    t.lines.view('C');t.lines.forgetSession('C',true)
    await t.say('C',CHILD,'session-title');await t.say('C',CHILD,'compaction')
    expect(t.why('C')).toEqual([undefined,undefined])
    t.lines.forgetSession('C',true)
    await t.say('C',CHILD,'session-title')
    expect(await t.say('C')).toBe('b')
    expect(t.why('C')).toEqual([undefined,'retained'])
  })
  it('没发出的不写；下一笔真发出的才写',async()=>{
    const t=await setup();await t.finished()
    const gone=await t.ask('C',CHILD)
    t.edit(p=>{t.row(p,'b').enabled=false})
    expect(gone.admit()).toBe(false);gone.finish({state:'unsent'})
    t.edit(p=>{t.row(p,'b').enabled=true})
    ;(await t.take('C',CHILD)).finish({state:'unsent'})
    expect(await t.say('C')).toBe('b')
    expect(t.why('C')).toEqual([undefined,undefined,'retained'])
  })
  it('回去的第一笔被停止或出错，记录仍是上次成功的',async()=>{
    const t=await setup();await t.finished()
    ;(await t.take('C',CHILD)).finish({state:'cancelled'})
    ;(await t.take('C',CHILD)).finish({state:'cancelled'})
    expect(t.why('C')).toEqual(['retained','retained'])
    t.lines.forgetSession('C',true)
    expect(await t.say('C')).toBe('b')
  })
  it('失败的不算；换号成功后记新账号',async()=>{
    const t=await setup()
    await t.say('P',{})
    const bad=await t.take('C',CHILD);expect(bad.endpointId).toBe('b')
    bad.finish({state:'refused',reason:'upstream',retryMs:1_000})
    t.lines.forgetSession('C',true);await flush(2_000)
    await t.say('C');expect(t.why('C')).toEqual(['first'])
    const at=t.lines.view('C').active!
    const hit=await t.take('C',CHILD);hit.finish({state:'refused',reason:'rate',retryMs:60_000})
    const moved=await t.take('C',{...CHILD,avoidEndpoints:[at]});moved.finish({state:'ok'});t.wrote('C',moved)
    expect(moved.endpointId).not.toBe(at)
    t.lines.forgetSession('C',true);await flush(61_000)
    expect(await t.say('C')).toBe(moved.endpointId)
    expect(t.why('C')).toEqual(['retained'])
  })
})

describe('原账号满、不能用、改了绑定、有手选',()=>{
  it('满了先短等（<=15s），不改道、不走官方；空出就回去，超过 15s 才溢同路由兄弟且不付费（INV-02d/e）',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:2},{id:'pay',route:OFF,limit:3}]);await t.finished()
    const held=await t.fill('b',2)
    let seat:Seat|undefined
    const waiting=t.ask('C',CHILD).then(s=>{seat=s})
    await flush(14_000)
    expect(seat).toBeUndefined()
    expect(t.lines.waiting('C')).toMatchObject({reason:'capacity',accountWait:true})
    held[0]!.finish({state:'ok'});await flush();await waiting
    expect([seat!.endpointId,seat!.admit()]).toEqual(['b',true]);seat!.finish({state:'ok'})
    expect(t.why('C')).toEqual(['retained'])
    held[1]!.finish({state:'ok'})

    // 同路由隔离商持续满载超过 15s 后溢出至兄弟号 a，绝不走官方 pay
    const held2=await t.fill('b',2)
    let spilled:Seat|undefined
    const waiting2=t.ask('C',CHILD).then(s=>{spilled=s})
    await flush(15_100);await waiting2
    expect([spilled!.endpointId,spilled!.billing,spilled!.admit()]).toEqual(['a','subscription',true])
    spilled!.finish({state:'ok'})
    for(const s of held2)s.finish({state:'ok'})
  })
  it('等满两分钟，订阅全满、官方开着：走官方',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:2},{id:'pay',route:OFF,limit:3}]);await t.finished()
    await t.fill('b',2);await t.fill('a',3)
    let seat:Seat|undefined
    void t.ask('C',{...CHILD,unattended:true}).then(s=>{seat=s})
    await flush(119_900);expect(seat).toBeUndefined()
    await flush(200);expect(seat).toMatchObject({endpointId:'pay',billing:'payg'})
  })
  it('等满两分钟：只换空闲订阅，写等位到期',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:2}]);await t.finished()
    const b=await t.fill('b',2),a=await t.fill('a',3)
    let seat:Seat|undefined
    const waiting=t.ask('C',CHILD).then(s=>{seat=s})
    await flush(200_000)
    expect(seat).toBeUndefined()
    for(const s of a)s.finish({state:'ok'});await flush();await waiting
    expect([seat!.endpointId,seat!.admit()]).toEqual(['a',true]);seat!.finish({state:'ok'});t.wrote('C',seat!)
    expect(t.why('C')).toEqual(['wait-expired'])
    for(const s of b)s.finish({state:'ok'})
    t.lines.forgetSession('C',true)
    expect(await t.say('C')).toBe('a')
  })
  it('等位时停止：立刻离开，不留占用，记录还在',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:2}]);await t.finished()
    const held=await t.fill('b',2),stop=new AbortController()
    const waiting=t.ask('C',CHILD,undefined,stop.signal)
    await flush(1_000);expect(t.lines.queued()).toBe(1)
    stop.abort(Error('停止'));await expect(waiting).rejects.toThrow('停止')
    for(const s of held)s.finish({state:'ok'})
    expect([t.lines.queued(),t.lines.seatsOut()]).toEqual([0,0])
    t.lines.forgetSession('C',true)
    expect(await t.say('C')).toBe('b')
  })
  it('停用、删掉、换了型号、在歇：照常换号，写“原账号不适用”',async()=>{
    const off=await setup();await off.finished()
    off.edit(p=>{off.row(p,'b').enabled=false})
    expect(await off.say('C')).toBe('a');expect(off.why('C')).toEqual(['unavailable'])
    const gone=await setup();await gone.finished()
    gone.edit(p=>{p.endpoints=p.endpoints.filter(e=>e.id!=='b');p.groups=p.groups.filter(g=>g.id!=='g-b')})
    expect(await gone.say('C')).toBe('a');expect(gone.why('C')).toEqual(['unavailable'])
    const old=await setup();await old.finished()
    const model=await setup(undefined,old.log,'newer')
    expect(await model.say('C')).toBe('a');expect(model.why('C')).toEqual(['unavailable'])
    const rest=await setup();await rest.finished()
    const s=(await rest.fill('b',1))[0]!;s.finish({state:'refused',reason:'rate',retryMs:60_000})
    expect(await rest.say('C')).toBe('a');expect(rest.why('C')).toEqual(['unavailable'])
  })
  it('这次运行里同一行换绑（换走再换回也一样）：以前的回答不能把它带回去；换绑以后答的照样认',async()=>{
    for(const back of [false,true]){
      const t=await setup();await t.finished()
      t.edit(p=>{t.row(p,'b').providerRef='p-other'})
      if(back)t.edit(p=>{t.row(p,'b').providerRef='p-b'})
      expect(await t.say('C')).toBe('a');expect(t.why('C')).toEqual(['first'])
      if(back)continue
      const s=await t.take('D',{...CHILD,avoidEndpoints:['a']});s.finish({state:'ok'});t.wrote('D',s)
      t.lines.forgetSession('D',true);await t.say('E');await t.say('F')
      expect([s.endpointId,await t.say('D')]).toEqual(['b','b'])
    }
  })
  it('父会话手选优先：手选别的线走手选；手选官方走官方；改回自动才回原账号',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:3},{id:'go',route:'go',limit:3},{id:'pay',route:OFF,limit:3}])
    t.lines.pick('P','ollama','user');await t.finished()
    const child=(pick:string)=>{t.lines.pick('P',pick,'user');t.lines.followPick('C','P')}
    child(OFF);expect(await t.say('C')).toBe('pay')
    child('auto');expect(await t.say('C')).toBe('b')
    expect(t.why('C')).toEqual([undefined,'retained'])
    t.lines.forgetSession('C',true)
    child('ollama');expect(await t.say('C')).toBe('b');expect(t.why('C')).toEqual(['manual'])
    t.lines.forgetSession('C',true)
    child('go');expect(await t.say('C')).toBe('go');expect(t.why('C')).toEqual(['manual'])
  })
  it('只由官方答过的当没有；官方答过之后，回到更早那条订阅',async()=>{
    const t=await setup([{id:'a',limit:3},{id:'b',limit:3},{id:'pay',route:OFF,limit:3}])
    t.lines.pick('N',OFF,'user');expect(await t.say('N')).toBe('pay')
    await t.finished()
    t.lines.pick('C',OFF,'user');expect(await t.say('C')).toBe('pay')
    t.lines.dispose()
    const again=await setup([{id:'a',limit:3},{id:'b',limit:3},{id:'pay',route:OFF,limit:3}],t.log)
    expect([await again.say('N'),again.why('N')]).toEqual(['a',['first']])
    expect([await again.say('C'),again.why('C')]).toEqual(['b',['retained']])
  })
})
