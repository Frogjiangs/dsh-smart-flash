import type {StreamChunk} from '@deepseek-ai/dsh-llm'
import {afterEach,expect,it} from 'vitest'
import {world,type World} from '../service/seat-decision-rig.ts'

let w:World
afterEach(async()=>{await w?.close()})

it.each(['session-title','title-gen'])('yields an optional %s before an Auto chat has to pay',async purpose=>{
  w=await world({lines:{go:2,pay:2}})
  const job=await w.aux('name',purpose),title=w.last('name')
  expect(title).toMatchObject({line:'go',open:true})
  await w.say('first')
  expect(title.open).toBe(true)
  await w.say('second')
  expect(w.paid()).toBe(0)
  expect(title).toMatchObject({open:false,dropped:true})
  expect(job.running).toBe(false)
  expect(w.last('second')).toMatchObject({line:'go',open:true})
  expect(w.last('first')).toMatchObject({line:'go',open:true})
  await w.say('third')
  expect(w.last('third')).toMatchObject({line:'pay',open:true})
  expect(w.paid()).toBe(1)
  expect(w.posts.filter(p=>p.who==='name')).toHaveLength(1)
})

it('yields only as many title requests as necessary and leaves all four chat seats usable',async()=>{
  w=await world({lines:{go:2,go2:2,pay:2}})
  await w.aux('one')
  await w.aux('two')
  const titles=[w.last('one'),w.last('two')]
  await w.say('first')
  await w.say('second')
  expect(titles.every(p=>p.open)).toBe(true)
  await w.say('third')
  expect(titles.filter(p=>p.dropped)).toHaveLength(1)
  await w.say('fourth')
  expect(titles.filter(p=>p.dropped)).toHaveLength(2)
  expect(w.paid()).toBe(0)
  expect(w.posts.filter(p=>p.open&&!p.purpose)).toHaveLength(4)
})

it.each([
  {change:'keep Official',at300:[['older','go',300],['newer','pay',300]],later:[],paid:1},
  {change:'cancel older',at300:[['newer','go',300]],later:[],paid:0},
  {change:'turn off Official',at300:[['older','go',300]],later:[['newer','go',350]],paid:0},
])('keeps a title seat until the adapter acknowledges cancellation ($change)',async({change,at300,later,paid})=>{
  const desk=w=await world({lines:{go:2,pay:1}})
  let abortAt:number|undefined,ackAt:number|undefined
  desk.wire.serve=(post,request)=>post.purpose==='session-title'
    ? (async function* ():AsyncGenerator<StreamChunk>{
        await new Promise<void>(resolve=>request.signal!.addEventListener('abort',()=>{
          abortAt=desk.now()
          setTimeout(resolve,300)
        },{once:true}))
        ackAt=desk.now()
        yield {type:'finish',reason:{kind:'aborted',failure:{code:'ABORTED',message:'fixture abort'}}}
      })()
    : undefined
  const queued=(who:string)=>who==='older'||who==='newer'
  const beforeAck:string[]=[]
  desk.wire.beforeGate=who=>{if(queued(who)&&ackAt===undefined)beforeAck.push(who)}
  const requests=(rows:World['admitted'])=>rows.filter(p=>queued(p.who)).map(p=>[p.who,p.line,p.ms])
  const checkRequests=(expected:(string|number)[][])=>{
    expect(requests(desk.admitted)).toEqual(expected)
    expect(requests(desk.posts)).toEqual(expected)
  }

  const title=await desk.aux('title')
  await desk.say('held')
  const older=await desk.say('older')
  expect(abortAt).toBe(0)
  await desk.pass(50)
  const newer=await desk.say('newer')
  await desk.pass(100)
  if(change==='cancel older')await older.stop()
  if(change==='turn off Official')await desk.switchOfficial(false)

  await desk.pass(149)
  expect(ackAt).toBeUndefined()
  expect(title.running).toBe(true)
  expect(desk.inFlight()).toBe(2)
  checkRequests([])
  await desk.pass(1)
  expect(ackAt).toBe(300)
  expect(beforeAck).toEqual([])
  checkRequests(at300)
  expect(desk.last('held').open).toBe(true)

  if(change==='turn off Official')await desk.pass(50)
  await desk.last('held').ok()
  if(change!=='cancel older')await desk.last('older').ok()
  await desk.last('newer').ok()
  expect([title.end,older.end,newer.end]).toEqual(['aborted',change==='cancel older'?'aborted':'stop','stop'])
  expect(await desk.afterStop()).toEqual([])
  checkRequests([...at300,...later])
  expect(desk.paid()).toBe(paid)
})

it('does not cancel a title to override explicit Official',async()=>{
  w=await world({lines:{go:2,pay:2}})
  await w.aux('name')
  await w.say('first')
  await w.pick('second','official')
  await w.say('second')
  expect(w.last('name').open).toBe(true)
  expect(w.last('second').line).toBe('pay')
})

it.each(['compaction','auto-review','translation'])('never preempts %s as a title',async purpose=>{
  w=await world({lines:{go:2,pay:2}})
  await w.aux('other',purpose)
  await w.say('first')
  await w.say('second')
  expect(w.last('other')).toMatchObject({open:true,line:'go'})
  expect(w.last('second').line).toBe('pay')
})

it('does not cancel a title when a subscription is still available elsewhere',async()=>{
  w=await world({lines:{go:2,ol:2,pay:2}})
  await w.aux('name')
  await w.say('first')
  await w.say('second')
  expect(w.last('name').open).toBe(true)
  expect(w.paid()).toBe(0)
})

it('preserves ordinary queueing for a user who has turned off Official',async()=>{
  w=await world({lines:{go:2}})
  await w.aux('name')
  await w.say('first')
  await w.say('second')
  expect(w.last('name').open).toBe(true)
  expect(w.posts.some(p=>p.who==='second')).toBe(false)
  await w.last('name').ok()
  expect(w.last('second').line).toBe('go')
  expect(w.paid()).toBe(0)
})

// A tool result is a continuation of the main chat. It does not represent a second person at the keyboard.
it.each(['tool', 'resume', 'goal'])('keeps an active title during an automatic %s step',async kind=>{
  w=await world({lines:{go:2,pay:1,...kind==='tool'?{ol:1}:{}}})
  await w.pick('name','go')
  const name=await w.aux('name'),title=w.last('name')
  expect(title).toMatchObject({line:'go',open:true})
  if(kind==='tool'){
    await (await w.hold('chat','ol')).tool()
    await w.failAndLeave(await w.hold('offline','ol'),503)
  }
  const held=await w.hold('other','go')
  const step=await (kind==='tool'?w.next('chat'):kind==='resume'?w.resume('chat'):w.auto('chat'))
  expect(title.open).toBe(true)
  expect(held.open).toBe(true)
  expect(w.last('chat')).toMatchObject({line:'pay',open:true})
  await title.ok()
  await w.last('chat').ok()
  expect([name.end,step.end]).toEqual(['stop','stop'])
  expect(w.paid()).toBe(1)
})

it('keeps a title when a different subscription has already refused the same step',async()=>{
  w=await world({lines:{go:2,ol:1,pay:1}})
  await w.pick('name','go')
  const name=await w.aux('name'),title=w.last('name')
  const held=await w.hold('other','go')
  const chat=await w.say('chat')
  expect(w.last('chat')).toMatchObject({line:'ol',open:true})
  await w.last('chat').refuse(503)
  expect(title.open).toBe(true)
  expect(held.open).toBe(true)
  expect(w.posts.filter(p=>p.who==='chat').map(p=>p.line)).toEqual(['ol','pay'])
  await title.ok()
  await w.last('chat').ok()
  expect([name.end,chat.end]).toEqual(['stop','stop'])
  expect(w.paid()).toBe(1)
})
