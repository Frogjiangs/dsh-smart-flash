import { it, expect, afterEach, describe } from 'vitest'
import { world, type World, MIN, SEC } from './seat-decision-rig.ts'

let w: World
afterEach(async()=>{
  if (!w) return
  try { expect(await w.afterStop()).toEqual([]) } finally { await w.close() }
})

async function setup(login:boolean, who='P') {
  w=await world({lines:{go:1,ol:1,pay:1}, login})
  await w.settle(who,'go')
  const x=await w.hold('x','go'), y=await w.hold('y','ol')
  w.zero()
  return {x,y}
}

describe.each([false,true])('官方登录账号 %s',login=>{
  it.each(['不动','停止','关官方','选订阅','原订阅刚空','另一家刚空'])('等满两分钟，拿到官方位子还没发，%s',async act=>{
    const {x,y}=await setup(login)
    let release!: ()=>void
    const door=new Promise<void>(r=>{release=r})
    let lined=0
    w.wire.beforeGate=(who,l)=>{if(who==='P'&&l==='pay'){lined++;return door}}
    const j=await w.say('P')
    await w.pass(2*MIN-1)
    expect([w.waiting('P')?.accountWait,lined,w.log('P')]).toEqual([true,0,[]])
    await w.pass(1)
    expect([lined,w.inFlight(),w.log('P')]).toEqual([1,3,[]])
    if(act==='停止')await j.stop()
    if(act==='关官方')await w.switchOfficial(false)
    if(act==='选订阅')await w.pick('P','ollama')
    if(act==='原订阅刚空')await x.ok()
    if(act==='另一家刚空')await y.ok()
    await w.pass(5)
    release()
    await w.pass(50)
    if(act==='不动'){expect([w.paid('P'),w.last('P').line]).toEqual([1,'pay']);return}
    if(act==='原订阅刚空'||act==='另一家刚空'){
      expect([w.paid('P'),w.log('P')]).toEqual([0,[act==='原订阅刚空'?'P→go@120':'P→ol@120']])
      return
    }
    await y.ok();await x.ok();await w.pass(5*MIN)
    expect([w.paid('P'),w.log('P')]).toEqual([0,act==='停止'?[]:[act==='关官方'?'P→go@120':'P→ol@120']])
    if(act==='停止')expect([j.running,j.end,w.waiting('P')]).toEqual([false,'aborted',undefined])
  })
  it.each(['不动','停止','关官方','选订阅'])('官方已在答，%s，断流重做同一步',async act=>{
    const {x,y}=await setup(login)
    const j=await w.say('P')
    await w.pass(2*MIN)
    const p=w.last('P')
    await p.part()
    expect([p.line,j.said,w.paid('P')]).toEqual(['pay','half ',1])
    if(act==='停止') { await j.stop();expect([p.open,j.end]).toEqual([false,'aborted']) }
    else {
      if(act==='关官方')await w.switchOfficial(false)
      if(act==='选订阅')await w.pick('P','ollama')
      await p.cut();await w.pass(5*SEC);await w.redo('P')
    }
    await w.pass(20*SEC);await y.ok();await x.ok();await w.pass(3*MIN)
    expect(w.paid('P')).toBe(1)
    if(act==='停止')expect(w.log('P').length).toBe(1)
    else expect(w.last('P').line).toBe(act==='选订阅'?'ol':'go')
  })
  it.each(['不动','停止','关官方','选订阅'])('第119.999秒原账号刚要歇，%s',async act=>{
    const {x,y}=await setup(login)
    const j=await w.say('P')
    await w.pass(119999)
    expect(w.waiting('P')?.accountWait).toBe(true)
    if(act==='停止')await j.stop()
    if(act==='关官方')await w.switchOfficial(false)
    if(act==='选订阅')await w.pick('P','ollama')
    await w.failAndLeave(x,429,{after:15})
    await w.pass(1)
    expect(w.paid('P')).toBe(+(act==='不动'))
    await y.ok();await w.pass(16*SEC)
    expect(w.log('P')).toEqual(act==='不动'?['P→pay@120 付费']:act==='停止'?[]:['P→ol@120'])
  })
  it('官方只有一席，两条等满两分钟先后发，第三条关掉后不付',async()=>{
    w=await world({lines:{go:1,pay:1},login})
    for(const who of ['P','Q','R']) await w.settle(who,'go')
    const x=await w.hold('x','go');w.zero()
    for(const who of ['P','Q','R'])await w.say(who)
    await w.pass(2*MIN+1)
    expect([w.log(),w.inFlight()]).toEqual([['P→pay@120 付费'],2])
    await w.last('P').ok()
    expect(w.log()).toEqual(['P→pay@120 付费','Q→pay@120 付费'])
    await w.switchOfficial(false);await w.last('Q').ok();await x.ok()
    expect(w.log('R')).toEqual(['R→go@120'])
  })
  it.each(['派发中','只观察','子任务','丢了授权','会话标题','压缩','自动评审'])('T3 和辅助请求 %s（0.5.0 INV-04.3 全部零付费）',async act=>{
    const who=act==='子任务'?'K':'t3-P'
    const {x}=await setup(login,who)
    const mark=w.t3('t3-P')
    if(act==='只观察')mark.unwatch()
    if(act==='子任务')w.child(who,'t3-P')
    const purpose=act==='会话标题'?'session-title':act==='压缩'?'compaction':act==='自动评审'?'auto-review':undefined
    if(purpose)await w.aux(who,purpose);else await w.auto(who,'agent-message')
    await w.pass(119999)
    if(act==='丢了授权')mark.unmark()
    await w.pass(5000)
    expect(w.paid(who)).toBe(0)
    if(act==='派发中'){await w.say('U');expect(w.paid('U'),'正对照：普通前台会话同一刻走官方').toBe(1)}
    await x.ok();await w.pass(3*MIN)
    expect(w.paid(who)).toBe(0)
    mark.unwatch();mark.unmark()
  })
})

it.each(['官方','自动'])('已选官方且订阅有空位，发出前改回 %s',async pick=>{
  w=await world({lines:{go:1,pay:1}})
  let release!:()=>void
  const door=new Promise<void>(resolve=>{release=resolve})
  w.wire.beforeGate=(_,line)=>line==='pay'?door:undefined
  await w.pick('P','official');await w.say('P')
  expect([w.inFlight(),w.log()]).toEqual([1,[]])
  if(pick==='自动')await w.pick('P','auto')
  release();await w.pass(50)
  expect(w.log()).toEqual(pick==='自动'?['P→go@0']:['P→pay@0 付费'])
})

it.each([1,2])('子任务发出前订阅空了 %i 席，最后一个留给用户，合计上限也算在内',async n=>{
  const id='sub-seat'
  w=await world({lines:{go:1,ol:1,pay:1}})
  w.child(id,'M')
  await w.settle(id,'go')
  const x=await w.hold('x','go'), y=await w.hold('y','ol')
  await w.rpc({kind:'setTotalLimit',limit:4})
  w.zero()
  let release!:()=>void
  const door=new Promise<void>(resolve=>{release=resolve})
  w.wire.beforeGate=(_,line)=>line==='pay'?door:undefined
  await w.auto(id,'agent-message');await w.pass(2*MIN)
  expect([w.inFlight(),w.log()]).toEqual([3,[]])
  await x.ok()
  if(n===2){await y.ok();await w.rpc({kind:'setTotalLimit',limit:2})}
  release();await w.pass(50)
  expect(w.log()).toEqual(n===2?[id+'→go@120']:[id+'→pay@120 付费'])
})

it.each([1,2])('T3 即使挂着 observeWait 也绝不付费：订阅空 %i 席时末席留给用户，空 2 席才回订阅（INV-04.2a/04.3）',async n=>{
  const id='t3-seat'
  w=await world({lines:{go:1,ol:1,pay:1}})
  const mark=w.t3(id)
  await w.settle(id,'go')
  const x=await w.hold('x','go'), y=await w.hold('y','ol')
  await w.rpc({kind:'setTotalLimit',limit:4})
  w.zero()
  await w.auto(id,'agent-message');await w.pass(2*MIN)
  expect([w.inFlight(),w.log(),w.paid(id)]).toEqual([2,[],0])
  await x.ok()
  if(n===2){await w.rpc({kind:'setTotalLimit',limit:2});await y.ok()}
  await w.pass(50)
  expect(w.log()).toEqual(n===2?[id+'→go@120']:[])
  expect(w.paid(id)).toBe(0)
  mark.unmark();mark.unwatch()
})
