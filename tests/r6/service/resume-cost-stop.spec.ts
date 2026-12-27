/** 0.4.26 · 关掉的子任务再派话、沿用原账号时的费用与停止：官方余额开着、订阅紧张，真正发出了什么。原账号由它自己的记录带来。
 * 真实 Lines，内存方案、假官方、模拟时钟。send() 和真实调用方一样：拿到位子、admit() 通过才算发出。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointConfig,EndpointPlan,EndpointStore} from '../../../src/endpoints.ts'
import {DEFAULT_REGISTRY,OFFICIAL_BALANCE_ROUTE as OFFICIAL} from '../../../subscription/channels.ts'
import type {LiveBinding} from '../../../subscription/contracts.ts'
import {Lines,offIn,type AcquireOptions,type Seat,type Target} from '../../../subscription/lines.ts'

const open:Lines[]=[]
const T0=Date.UTC(2026,11,21,22),HOUR=3_600_000
beforeEach(()=>{vi.useFakeTimers({now:T0,toFake:['setTimeout','clearTimeout','Date','performance']})})
afterEach(()=>{for(const l of open.splice(0))l.dispose();vi.useRealTimers()})
const pass=async(ms=0)=>{await vi.advanceTimersByTimeAsync(ms);for(let i=0;i<10;i++)await Promise.resolve()}

/** 带速度：没回过话的线算弱线，会改变「留给用户的最后一席」落在哪条线。 */
const OK={state:'ok',metrics:{ttftMs:100}} as const
type Job={who:string;stop:AbortController;seat?:Seat;end?:string}
/** 甲 a 两席、乙 b 一席，都是订阅；官方 pay 两席，默认开着。 */
async function rig(official=true){
  const row=(id:string,route:string,limit:number)=>({id,route,limit})
  const rows=[row('a','ollama',2),row('b','ollama',1),row('pay',OFFICIAL,2)]
  let plan:EndpointPlan={revision:1,
    groups:rows.map(r=>({id:'g-'+r.id,route:r.route,label:r.id,limit:r.limit})),
    endpoints:rows.map(r=>({id:r.id,label:r.id,route:r.route,group:'g-'+r.id,limit:r.limit,enabled:true,providerRef:'p-'+r.id,
      ...r.route===OFFICIAL?{paidApproved:true}:{}}))}
  const store:EndpointStore={read:()=>structuredClone(plan),save:p=>{plan=structuredClone(p);return structuredClone(p)}}
  const target=(ep:EndpointConfig):Target=>({route:ep.route,provider:ep.providerRef!,model:'fake',baseURL:'https://fake.invalid/v1'})
  const check=async(ep:EndpointConfig):Promise<LiveBinding>=>({...target(ep),account:'x-'+ep.id,eligible:true,checkedAt:Date.now(),
    windows:[{key:'month',percent:50,status:'ok',resetsAt:new Date(Date.now()+10*86_400_000).toISOString()}]})
  const lines=new Lines({store,registry:DEFAULT_REGISTRY,target,check})
  open.push(lines)
  if(!official)lines.save(offIn(lines.endpointPlan()),true)
  await lines.refresh(new AbortController().signal)
  /** 每一笔真正发出的请求：谁、走哪条线。 */
  const sent:string[]=[]
  /** 各会话记录里最近一条订阅回答：DSH 关掉会话也留着，发送时带上。 */
  const wrote=new Map<string,NonNullable<AcquireOptions['answered']>>()
  const send=(who:string,o:AcquireOptions={}):Job=>{
    const job:Job={who,stop:new AbortController()}
    lines.acquire(who,job.stop.signal,undefined,undefined,{answered:wrote.get(who),...o}).then(seat=>{
      if(job.stop.signal.aborted||!seat.admit()){seat.finish({state:'unsent'});job.end='unsent';return}
      job.seat=seat;sent.push(`${who}→${seat.endpointId}${seat.billing==='payg'?' 付费':''}`)
    },(e:Error)=>{job.end=e.message})
    return job
  }
  /** 续派消息来自 agent-message：后台、无人值守，最多等 6 小时（step.ts、index.ts）。 */
  const only=(line?:string)=>line?{excludeEndpoints:rows.map(r=>r.id).filter(id=>id!==line)}:{}
  const child=(who:string,line?:string)=>
    send(who,{background:true,unattended:true,until:Date.now()+6*3_600_000,...only(line)})
  const user=(who:string,line?:string)=>send(who,only(line))
  const done=async(job:Job)=>{expect(job.seat,`${job.who} 已发出`).toBeDefined();job.seat!.finish(OK);if(job.seat!.billing!=='payg')wrote.set(job.who,job.seat!);await pass()}
  const of=(who:string)=>sent.filter(s=>s.startsWith(who+'→'))
  const inFlight=()=>lines.view('panel').capacity!.totalInFlight
  /** 子任务在乙成功一次，做完自然释放。 */
  const finished=async(who='C')=>{
    const c=child(who,'b');await pass();await done(c)
    expect(sent.splice(0)).toEqual([`${who}→b`])
    lines.forgetSession(who,true)
    expect([lines.seatsOut(),lines.view(who).receipts]).toEqual([0,[]])
  }
  /** 用户自己的对话占住：乙满，甲只剩 `left` 席。 */
  const busy=async(left:1|2)=>{
    const b=user('U-b','b'),a=left===1?user('U-a','a'):undefined
    await pass();expect(sent.splice(0)).toEqual(['U-b→b',...a?['U-a→a']:[]])
    return {b,a:a!}
  }
  for(const id of ['a','b']){const s=user('seed-'+id,id);await pass();await done(s)}
  sent.length=0
  return {lines,sent,send,child,user,done,of,inFlight,finished,busy}
}

describe('原号暂满：先等，两分钟里不付费',()=>{
  it('甲只剩留给用户的一席，乙先空：回乙；有健康订阅留位时不提前付费，全满才走官方（对照）',async()=>{
    const t=await rig();await t.finished()
    const held=await t.busy(1)
    const blocked=t.child('new-kept');await pass()
    expect(t.of('new-kept'),'INV-04.2a：有健康订阅留位时后台不挤入官方付费').toEqual([])
    blocked.stop.abort(Error('done'));await pass()
    const a2=t.user('U-a2','a');await pass();t.sent.length=0
    const fresh=t.child('new');await pass()
    expect(t.sent,'对照：订阅全满时官方确实可用、付费确实看得见').toEqual(['new→pay 付费'])
    await t.done(fresh);await t.done(a2);t.sent.length=0
    const c=t.child('C');await pass(119_000)
    expect(t.of('C')).toEqual([])
    expect(t.lines.waiting('C')).toMatchObject({reason:'capacity',accountWait:true})
    await t.done(held.b)
    expect(t.of('C')).toEqual(['C→b'])
    await t.done(c)
    expect(t.lines.view('C').receipts).toMatchObject([{endpointId:'b',state:'ok',routeReason:'retained'}])
  })
  it('等满 15 秒，同路由兄弟甲有两席：换到甲（INV-02d/e 隔离商有界短等）',async()=>{
    const t=await rig();await t.finished();await t.busy(2)
    const c=t.child('C');await pass(14_990)
    expect(t.sent).toEqual([])
    await pass(20)
    expect(t.sent).toEqual(['C→a']);await t.done(c)
    expect(t.lines.view('C').receipts).toMatchObject([{endpointId:'a',state:'ok',routeReason:'wait-expired'}])
  })
  it('官方开着，等满 120 秒，甲只剩用户那席：不占它也不绕过订阅留位付费；用户占满后再走官方 1 笔',async()=>{
    const t=await rig();await t.finished();await t.busy(1)
    const c=t.child('C');await pass(120_010)
    expect(t.sent,'INV-04.2a：甲仍留有健康订阅席位，不占也不提前付费').toEqual([])
    const fresh=t.user('U-new');await pass()
    expect(t.of('U-new')).toEqual(['U-new→a'])
    expect(t.of('C'),'订阅全部占满且已等满 120 秒，走官方 1 笔').toEqual(['C→pay 付费'])
    await t.done(fresh);await t.done(c)
    expect(t.of('C')).toHaveLength(1)
  })
  it('官方关着，等满 120 秒，甲只剩用户那席：不占；用户新消息立刻拿到；空出两席才接手',async()=>{
    const t=await rig(false);await t.finished()
    const held=await t.busy(1)
    const c=t.child('C');await pass(600_000)
    expect(t.sent).toEqual([])
    const fresh=t.user('U-new');await pass()
    expect(t.sent).toEqual(['U-new→a'])
    await t.done(fresh);await pass(60_000)
    expect(t.of('C'),'又回到只剩一席').toEqual([])
    await t.done(held.a)
    expect(t.of('C')).toEqual(['C→a']);await t.done(c)
  })
})

describe('停止和关闭真的有效',()=>{
  it('上一轮合法付过费的子任务，等位中取消：旧位空出不补发，也不再付费',async()=>{
    const t=await rig();await t.finished('C');await t.finished('other')
    // 父会话手选官方时，子任务跟着付过一笔；之后改回自动，子任务释放。
    t.lines.pick('P',OFFICIAL,'user');t.lines.followPick('C','P')
    const paid=t.child('C');await pass();await t.done(paid)
    expect(t.sent.splice(0)).toEqual(['C→pay 付费'])
    t.lines.pick('P','auto','user');t.lines.forgetSession('C',true);t.lines.followPick('C','P')

    const held=await t.busy(1)
    const c=t.child('C');await pass(30_000)
    expect([t.sent,t.lines.queued()]).toEqual([[],1])
    c.stop.abort(Error('用户停止'));await pass()
    expect([c.end,t.lines.queued(),t.lines.waiting('C')]).toEqual(['用户停止',0,undefined])
    const other=t.child('other');await pass()
    await t.done(held.b)
    expect(t.sent,'对照：旧位确实空出并派给了没取消的那个').toEqual(['other→b'])
    await t.done(other);await t.done(held.a);await pass(600_000)
    expect(t.sent).toEqual(['other→b'])
    expect([t.lines.seatsOut(),t.inFlight(),t.lines.view('C').receipts]).toEqual([0,0,[]])
    // 取消不丢线索：再派话仍回乙。
    const again=t.child('C');await pass()
    expect(t.of('C')).toEqual(['C→b']);await t.done(again)
  })
  it('关掉官方：手里没发出的付费位子发不出去，等位的不改付费；插件关闭后全部结束',async()=>{
    const t=await rig();await t.finished()
    const held=await t.busy(1)
    const a2=t.user('U-a2','a');await pass();t.sent.length=0
    const c=t.child('C');await pass()
    const seat=await t.lines.acquire('new',new AbortController().signal,undefined,undefined,{background:true})
    expect([seat.endpointId,seat.billing],'对照：订阅全满且官方开着时拿得到付费位子').toEqual(['pay','payg'])
    t.lines.save(offIn(t.lines.endpointPlan()),true)
    expect(seat.admit()).toBe(false);seat.finish({state:'unsent'})
    expect(seat.receipt()).toMatchObject({state:'unsent'})
    const late=t.child('late!');await pass(600_000)
    expect([t.sent,t.lines.queued()]).toEqual([[],2])
    t.lines.dispose();await pass()
    expect([c.end,late.end]).toEqual(['智能订阅已停用','智能订阅已停用'])
    held.b.seat!.finish({state:'ok'});held.a.seat!.finish({state:'ok'});a2.seat!.finish({state:'ok'});await pass(600_000)
    expect([t.sent,t.lines.queued(),t.lines.seatsOut()]).toEqual([[],0,0])
  })
})

describe('续派在等原订阅账号时，另一笔让它歇了',()=>{
  it.each([
    ['短暂上游故障恢复后回原号','upstream',undefined,'b'],
    ['限流满一分钟，原号复查额度时由同路由甲接手','rate',60_000,'a'],
  ] as const)('官方关着，%s',async(_,reason,retryMs,expected)=>{
    const t=await rig(false);await t.finished()
    const {b}=await t.busy(2)
    const c=t.child('C');await pass(10_000)
    const a=t.user('U-a','a');await pass(10_000)
    expect(t.of('C')).toEqual([])
    b.seat!.finish({state:'refused',reason,...retryMs===undefined?{}:{retryMs}})
    // 冷却时甲仅剩用户的最后一席。到期后乙计入容量但正在复查，已等过 15 秒，甲才可接手。
    await pass(retryMs===undefined?300:retryMs-1)
    expect(t.of('C')).toEqual([])
    await pass(retryMs===undefined?5_000:1)
    expect(t.of('C')).toEqual(['C→'+expected])
    expect(c.seat!.receipt().routeReason).toBe(reason==='rate'?'wait-expired':'retained')
    await t.done(c);await t.done(a)
    expect(t.lines.seatsOut()).toBe(0)
  })
  it('用户主动改选可用的官方线路时，已开启的设置照常生效',async()=>{
    const t=await rig();await t.finished()
    const {b}=await t.busy(2)
    const c=t.child('C');await pass(10)
    expect(t.of('C')).toEqual([])
    t.lines.pick('C',OFFICIAL,'user');await pass()
    expect(t.of('C')).toEqual(['C→pay 付费'])
    await t.done(c);await t.done(b)
  })
})

describe('连续任务等原号时，它被限流',()=>{
  it.each((['正在工作的子任务','续派成功后的下一次','主会话'] as const).flatMap(k=>[[k,true],[k,false]] as const))('%s（官方开着 %s）：开着当场走官方 1 笔，关着等满冷却期只用订阅',async(kind,on)=>{
    const t=await rig(on)
    if(kind==='续派成功后的下一次')await t.finished()
    const ask=(id:string,line?:string)=>kind==='主会话'?t.user(id,line):t.child(id,line)
    const seed=ask('C','b')
    await pass();await t.done(seed)
    expect(t.sent.splice(0)).toEqual(['C→b'])
    const {b}=await t.busy(2)
    const c=ask('C')
    await pass(10_000)
    const active=[t.user('U-a','a')]
    if(kind==='主会话'||on)active.push(t.user('U-a-2','a'))
    await pass(10_000)
    expect(t.of('C')).toEqual([])
    b.seat!.finish({state:'refused',reason:'rate',retryMs:60_000})
    await pass(59_999)
    expect(t.of('C')).toEqual(on?['C→pay 付费']:[])
    await pass(1)
    // 主会话占满了甲，只能等乙复查完成；后台两例在乙复查时仍有甲可用。
    const full=kind==='主会话'
    expect(t.of('C')).toEqual([on?'C→pay 付费':full?'C→b':'C→a'])
    if(!on)expect(c.seat!.receipt().routeReason).toBe(full?'retained':'wait-expired')
    expect(t.lines.waitDetail('C')).toBeUndefined()
    await t.done(c)
    for(const u of active)await t.done(u)
    expect(t.lines.seatsOut()).toBe(0)
  })
})

describe('上游等待时间仅限这笔已送出的订阅主请求',()=>{
  it('官方被拒或尚未获准发出的订阅，不写时长',async()=>{
    const t=await rig()
    const pending=await t.lines.acquire('never',new AbortController().signal)
    pending.finish({state:'refused',reason:'rate',retryMs:60_000})
    expect(t.lines.view('never').receipts[0]).not.toHaveProperty('retryAfterMs')
    const paid=t.user('paid','pay')
    await pass()
    expect(t.of('paid')).toEqual(['paid→pay 付费'])
    paid.seat!.finish({state:'refused',reason:'rate',retryMs:60_000})
    expect(t.lines.view('paid').receipts[0]).not.toHaveProperty('retryAfterMs')
  })
  it.each([0,-10,NaN,Infinity])('非法等待时间 %s 不能进入回执',async delay=>{
    const t=await rig()
    const s=t.user('A','a')
    await pass()
    expect(t.of('A')).toEqual(['A→a'])
    s.seat!.finish({state:'refused',reason:'rate',retryMs:delay})
    expect(t.lines.view('A').receipts[0]).toMatchObject({refusal:'rate'})
    expect(t.lines.view('A').receipts[0]).not.toHaveProperty('retryAfterMs')
  })
})

describe('官方关着，首笔等位期间原订阅收到短冷却',()=>{
  async function waiting(extra:AcquireOptions={},other=true,official=false){
    const t=await rig(official)
    const seed=t.user('P','b')
    await pass();await t.done(seed);t.sent.length=0
    const {a,b}=await t.busy(1)
    const a2=t.user('U-a2','a');await pass()
    expect(Date.now()).toBe(T0)
    const p=t.send('P',{primary:true,until:T0+6*HOUR,...other?{}:{excludeEndpoints:['a']},...extra})
    await pass(70_000)
    expect(t.lines.waiting('P')).toMatchObject({accountWait:true})
    return {t,a,a2,b,p}
  }

  it.each([['rate',60_000],['quota',3*HOUR],['quota',7*HOUR]] as const)('对照，官方开着：%s 歇 %i 毫秒，当场走官方 1 笔',async(reason,retryMs)=>{
    const {t,b,p}=await waiting({},true,true)
    b.seat!.finish({state:'refused',reason,retryMs})
    await pass()
    expect(t.of('P')).toEqual(['P→pay 付费'])
    await t.done(p)
  })

  it.each([['rate',false],['upstream',true]] as const)('%s，在第 70 秒再等 60 秒，同一笔自动恢复',async(reason,other)=>{
    const {t,a,a2,b,p}=await waiting({},other)
    b.seat!.finish({state:'refused',reason,retryMs:60_000})
    await pass(50_100)
    expect(p.end).toBeUndefined()
    expect(t.of('P')).toEqual([])
    expect(t.lines.waiting('P')?.until).toBe(T0+6*HOUR)
    await pass(10_000)
    expect(t.of('P')).toEqual(['P→b'])
    await t.done(p);await t.done(a);await t.done(a2)
    expect(t.lines.seatsOut()).toBe(0)
  })

  it('过了两分钟再停止，原账号恢复后仍未发出',async()=>{
    const {t,b,p}=await waiting()
    b.seat!.finish({state:'refused',reason:'rate',retryMs:60_000})
    await pass(51_000)
    expect(t.lines.waiting('P')).toBeDefined()
    p.stop.abort(Error('用户停止'));await pass(200_000)
    expect(p.end).toBe('用户停止')
    expect([t.of('P'),t.lines.waiting('P')]).toEqual([[],undefined])
  })

  it.each([
    ['主会话',{}],
    ['已付款的重做',{subscriptionOnly:true,noQuotaWait:true}],
    ['不是主会话',{primary:false}],
    ['截止晚几秒，仍在恢复之前',{until:T0+125_000}],
    ['重试中已有线路被排除',{avoidEndpoints:['a']}],
  ] as const)('只给两分钟的请求：%s，尊重原定截止',async(_,extra)=>{
    const {t,b,p}=await waiting({until:T0+120_000,...extra})
    b.seat!.finish({state:'refused',reason:'rate',retryMs:60_000})
    await pass(61_000)
    expect(p.end).toBeDefined()
    expect(t.of('P')).toEqual([])
  })

  it('原账号要等三小时：排队等到恢复，仍发原账号',async()=>{
    const {t,b,p}=await waiting({},false)
    b.seat!.finish({state:'refused',reason:'quota',retryMs:3*3_600_000})
    await pass(3*3_600_000-1_000)
    expect([p.end,t.of('P')]).toEqual([undefined,[]])
    await pass(1_100)
    expect(t.of('P')).toEqual(['P→b'])
  })

  it('原账号要等七小时，不延长到重置；结束时不提官方',async()=>{
    const {t,b,p}=await waiting({},false)
    b.seat!.finish({state:'refused',reason:'quota',retryMs:7*3_600_000})
    await pass()
    expect(p.end).toMatch(/额度.*恢复。请到时再发。$/)
    expect(t.of('P')).toEqual([])
  })

  it('冷却期间另一个订阅空出，立即接手，不多等',async()=>{
    const {t,a,b,p}=await waiting()
    b.seat!.finish({state:'refused',reason:'rate',retryMs:60_000})
    await pass(5000)
    await t.done(a)
    expect(t.of('P')).toEqual(['P→a'])
    await t.done(p);await pass(240_000)
    expect(t.of('P')).toEqual(['P→a'])
  })
})

/** 等原账号时它出事：官方开着当场接手，关着就接着等；说明里几点起会付费，和真做的一致。 */
describe('等原账号时它出事', () => {
  const waiting = async (official: boolean) => {
    const t = await rig(official); await t.finished()
    const held = await t.busy(1)
    const a2 = t.user('U-a2', 'a'); await pass()
    const from = Date.now(), c = t.child('C'); await pass(10_000)
    expect(t.of('C')).toEqual([])
    expect(t.lines.waitDetail('C')?.paysFrom).toBe(official ? from + 120_000 : undefined)
    return { t, held, a2, c }
  }
  it.each([['quota', 3 * HOUR], ['auth', undefined], ['rate', 60_000], ['upstream', undefined]] as const)('官方开着，%s：当场走官方，只付一笔', async (reason, retryMs) => {
    const { t, held, a2, c } = await waiting(true)
    held.b.seat!.finish({state: 'refused', reason, ...retryMs === undefined ? {} : {retryMs}}); await pass()
    expect(t.of('C')).toEqual(['C→pay 付费'])
    expect(t.lines.waitDetail('C')).toBeUndefined()
    await t.done(c); await t.done(a2); await t.done(held.a)
    expect([t.of('C').length, t.lines.seatsOut()]).toEqual([1, 0])
  })
  it('官方关着，401：仍等；取消后不重发', async () => {
    const { t, held, a2, c } = await waiting(false)
    held.b.seat!.finish({state: 'refused', reason: 'auth'}); await pass(30_000)
    expect(t.of('C')).toEqual([])
    c.stop.abort(Error('用户停止')); await pass()
    expect([c.end, t.lines.waitDetail('C'), t.lines.queued()]).toEqual(['用户停止', undefined, 0])
    await pass(600_000)
    expect(t.of('C'), '取消后不重发').toEqual([])
    await t.done(a2); await t.done(held.a)
  })
  it.each([['rate', 60_000, 59_000], ['upstream', undefined, 0]] as const)('官方关着，%s：恢复后仍回原号；最后一席先留给用户的对话', async (reason, retryMs, still) => {
    const { t, held, a2, c } = await waiting(false)
    held.b.seat!.finish({state: 'refused', reason, ...retryMs === undefined ? {} : {retryMs}}); await pass(300)
    expect(t.of('C')).toEqual([])
    expect(t.lines.waitDetail('C')).toEqual({position: 1, ahead: 0})
    await pass(still)
    expect(t.of('C'), '仍在等原号').toEqual([])
    await pass(5_000)
    // 主人消息预留最后一席。另一个订阅也空出后，子任务才可以领取原号。
    expect(t.lines.waitDetail('C')).toMatchObject({reserved: true})
    expect(t.of('C')).toEqual([])
    await t.done(a2)
    expect(t.of('C')).toEqual(['C→b'])
    await t.done(c); await t.done(held.a)
    expect(t.lines.seatsOut()).toBe(0)
  })
  it('只许用订阅的一笔：官方开着也不写几点起付费，两分钟后真的不付', async () => {
    const t = await rig(); await t.finished()
    const held = await t.busy(1)
    const a2 = t.user('U-a2', 'a'); await pass()
    const c = t.send('C', {background: true, unattended: true, until: Date.now() + 6 * HOUR, subscriptionOnly: true}); await pass(10_000)
    expect(t.lines.waitDetail('C')).not.toHaveProperty('paysFrom')
    await pass(600_000)
    expect([t.of('C'), c.end]).toEqual([[], undefined])
    c.stop.abort(Error('用户停止')); await t.done(a2); await t.done(held.a); await t.done(held.b)
  })
})
