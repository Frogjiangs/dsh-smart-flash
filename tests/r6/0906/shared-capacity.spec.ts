import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {plan,rig,signal,useClock,warm,type Rig} from '../routing/harness.ts'
import {capacityOf,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {quotaLines} from '../../../subscription/client-quota.ts'
import type {Seat} from '../../../subscription/lines.ts'

const fixtures:Rig[]=[]
beforeEach(()=>useClock())
afterEach(()=>{for(const f of fixtures.splice(0))f.router.dispose();vi.useRealTimers()})
const common='COMMON_FIXTURE',other='OTHER_FIXTURE'
async function shared(key=common,bLimit=2){
  const ids=['a','b']
  const f=rig(plan(
    ids.map(id=>({id:'group-'+id,route:'go',limit:id==='a'?2:bLimit})),
    ids.map(id=>({id,group:'group-'+id,route:'go',limit:id==='a'?2:bLimit,providerRef:'provider-'+id})),
  ))
  fixtures.push(f)
  const {router,store}=f
  let next=0
  router.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({
    id:e.id,provider:e.providerRef!,route:e.route,ref:e.id==='a'?common:key,
  })))
  await warm(f)
  return {router,store,view:()=>router.view('show'),
    setRef:(ref:string)=>{key=ref;router.accountsChanged()},
    tool:(id:string,model?:string)=>router.tryGatewaySeat({ids:new Set([id]),model,
      sessionId:'ephemeral-aux:gateway:'+ ++next,deadline:Date.now()+60_000}),
    order:(id:string)=>router.acquire('owner-'+ ++next,signal(),undefined,undefined,
      {primary:true,subscriptionOnly:true,excludeEndpoints:ids.filter(x=>x!==id),until:Date.now()+20_000}),
  }
}
function take(seat:Seat|undefined){
  expect(seat?.admit()).toBe(true)
  return seat!
}
function release(...seats:Seat[]){for(const seat of seats)seat.finish({state:'cancelled'})}

it('counts two aliases once in the route, total and allowance while retaining both endpoint settings',async()=>{
  const f=await shared(),before=f.store.read(),v=f.view()
  expect(v.channels.find(c=>c.id==='go')).toMatchObject({limit:2,usable:2})
  expect(v.capacity.totalLimit).toBe(2)
  const home=quotaLines(v as LiveViewExt,Date.now()).find(l=>l.route==='go')!
  expect(home.accounts).toHaveLength(1)
  expect(v.accounts.filter(c=>c.route==='go').flatMap(a=>a.endpointIds??[]).sort()).toEqual(['a','b'])
  expect(v.endpointPlan.endpoints.filter(e=>e.route==='go'&&e.enabled)).toHaveLength(2)
  expect(JSON.stringify(v)).not.toContain(common)
  expect(f.store.read()).toEqual(before)
})
it.each(['a','b'] as const)('shows every alias as full when %s holds both seats, without copying its usage',async id=>{
  const f=await shared()
  const a=take(await f.order(id)),b=take(await f.order(id))
  const v=f.view()
  const ends=v.endpoints.filter(e=>e.route==='go'), accounts=v.accounts.filter(e=>e.route==='go')
  expect(ends.map(e=>e.status?.kind)).toEqual(['full','full'])
  expect(ends.map(e=>e.state)).toEqual(['full','full'])
  expect(accounts.map(e=>e.status?.kind)).toEqual(['full','full'])
  expect(ends.find(e=>e.id!==id)).toMatchObject({inFlight:0,groupInFlight:2})
  expect(accounts.reduce((n,a)=>n+a.inFlight,0)).toBe(2)
  release(a)
  expect(f.view().endpoints.filter(e=>e.route==='go').every(e=>e.state==='ready'&&e.status?.kind!=='full')).toBe(true)
  release(b)
})
it('distinguishes an independent key from a full key and keeps a disabled alias off',async()=>{
  const f=await shared(other)
  const a=take(await f.order('b')),b=take(await f.order('b'))
  expect(f.view().endpoints.find(e=>e.id==='a')).toMatchObject({state:'ready',status:{kind:'ok'}})
  const p=f.router.endpointPlan()
  f.router.save({...p,endpoints:p.endpoints.map(e=>e.id==='b'?{...e,enabled:false}:e)})
  expect(f.view().endpoints.find(e=>e.id==='b')?.status?.kind).toBe('off')
  // These two active requests still belong to the original, independent key.
  expect(f.view().endpoints.find(e=>e.id==='a')).toMatchObject({state:'ready',status:{kind:'ok'}})
  release(a,b)
})
it('shares the cap across DSH and gateway seats, then gives it back',async()=>{
  const f=await shared()
  const a=take(await f.order('a')),b=take(f.tool('b'))
  expect(f.tool('a')).toBeUndefined()
  expect(f.tool('b')).toBeUndefined()
  release(b)
  const fresh=take(await f.order('b'))
  expect(f.view().capacity.totalInFlight).toBe(2)
  release(a,fresh)
})
it('keeps two independent accounts usable again when the duplicate reference is corrected',async()=>{
  const f=await shared(other)
  const controls=f.store.read()
  expect(f.view().capacity.totalLimit).toBe(4)
  f.setRef(common)
  expect(f.view().capacity.totalLimit).toBe(2)
  f.setRef(other)
  expect(f.view().capacity.totalLimit).toBe(4)
  expect(f.store.read()).toEqual(controls)
})
it('rechecks a previously reserved seat when a settings edit merges the references',async()=>{
  const f=await shared(other)
  const a=take(await f.order('a')),b=take(await f.order('a')),pending=await f.order('b')
  f.setRef(common)
  expect(pending.admit()).toBe(false)
  pending.finish({state:'unsent'})
  release(a,b)
})
it('observes the lower account limit without overwriting the higher one',async()=>{
  const f=await shared(common,1)
  expect(f.view().capacity.totalLimit).toBe(1)
  const a=take(await f.order('a'))
  expect(f.tool('b')).toBeUndefined()
  release(a)
  f.setRef(other)
  expect(f.view().capacity.totalLimit).toBe(3)
})
it('does not add the same DSH slots twice in the client or lose work on a secondary alias',async()=>{
  const f=await shared()
  const busy=take(await f.order('b'))
  const view=f.view() as LiveViewExt,cap=capacityOf(view)
  expect(cap.routes.go).toMatchObject({inFlight:1,configuredLimit:2,effectiveLimit:2})
  const line=quotaLines(view,Date.now(),cap).find(l=>l.route==='go')!
  expect(line.accounts).toHaveLength(1)
  expect(line.accounts[0]).toMatchObject({inFlight:1,limit:2,busy:true})
  expect(view.groups.filter(g=>g.route==='go')).toHaveLength(2)
  release(busy)
  const both=f.view() as LiveViewExt
  expect(capacityOf(both).routes.go?.inFlight).toBe(0)
  f.setRef(other)
  expect(capacityOf(f.view() as LiveViewExt).routes.go?.effectiveLimit).toBe(4)
})
it('does not let a queued title take the reserved last slot through an alias',async()=>{
  const f=await shared()
  const a=take(await f.order('a'))
  await expect(f.router.acquire('title',signal(),undefined,'session-title',{subscriptionOnly:true})).rejects.toThrow()
  expect(f.view().capacity.totalInFlight).toBe(1)
  release(a)
})
it('allows a second conversation to follow its own alias without doubling the number of admissions',async()=>{
  const f=await shared()
  const a=take(await f.order('a')),b=take(await f.order('b'))
  let claimed=false
  const waiting=f.order('a').then(seat=>{claimed=true;return seat})
  await vi.advanceTimersByTimeAsync(80)
  expect(claimed).toBe(false)
  release(b)
  const c=take(await waiting)
  expect(f.view().capacity.totalInFlight).toBe(2)
  release(c,a)
})
it('ignores a disabled alias once it has no outstanding requests',async()=>{
  const f=await shared(common,1)
  const before=f.router.endpointPlan()
  f.router.save({...before,endpoints:before.endpoints.map(e=>e.id==='b'?{...e,enabled:false}:e)})
  expect(f.view().capacity.totalLimit).toBe(2)
  expect(f.view().accounts.filter(x=>x.route==='go')).toHaveLength(1)
})

it.each(['remove','change','disable'] as const)('counts old requests through %s until they actually finish',async change=>{
  const f=await shared()
  const a=take(f.tool('b')),b=take(f.tool('b'))
  if(change==='change')f.setRef(other)
  else{
    const p=f.router.endpointPlan()
    if(change==='remove'){
      p.endpoints=p.endpoints.filter(e=>e.id!=='b')
      p.groups=p.groups.filter(g=>g.id!=='group-b')
    }else p.endpoints.find(e=>e.id==='b')!.enabled=false
    f.router.save(p)
  }
  expect(f.view().capacity.totalInFlight).toBe(2)
  expect(f.tool('a')).toBeUndefined()
  expect(f.view().endpoints.find(e=>e.id==='a')?.status?.kind).toBe('full')
  release(a)
  const c=take(f.tool('a'))
  expect(f.tool('a')).toBeUndefined()
  release(b,c)
  expect(f.view().capacity.totalInFlight).toBe(0)
  const d=take(f.tool('a')),e=take(f.tool('a'))
  release(d,e)
})

it('does not move unfinished requests to a different credential after switching and removing the row',async()=>{
  const f=await shared(other)
  const a=take(f.tool('b')),b=take(f.tool('b'))
  f.setRef(common)
  const p=f.router.endpointPlan()
  f.router.save({...p,endpoints:p.endpoints.filter(e=>e.id!=='b'),groups:p.groups.filter(g=>g.id!=='group-b')})
  // Both original calls went to the separate reference, so they do not consume the first reference.
  const c=take(f.tool('a')),d=take(f.tool('a'))
  expect(f.view().capacity.totalInFlight).toBe(4)
  release(a,b,c,d)
})

it('does not free a global seat when the unfinished request was removed from the plan',async()=>{
  const f=await shared(other)
  f.router.setTotalLimit(2)
  const a=take(f.tool('b')),b=take(f.tool('b'))
  const p=f.router.endpointPlan()
  f.router.save({...p,endpoints:p.endpoints.filter(e=>e.id!=='b'),groups:p.groups.filter(g=>g.id!=='group-b')})
  expect(f.view().capacity.atTotalCap).toBe(true)
  expect(f.tool('a')).toBeUndefined()
  release(a)
  const c=take(f.tool('a'))
  expect(f.tool('a')).toBeUndefined()
  release(b,c)
})
it('keeps the original occupancy if an endpoint with the same id is removed and added again',async()=>{
  const f=await shared()
  const a=take(f.tool('b')),b=take(f.tool('b'))
  const before=f.router.endpointPlan()
  f.router.save({...before,endpoints:before.endpoints.filter(e=>e.id!=='b'),groups:before.groups.filter(g=>g.id!=='group-b')})
  f.router.save({...before,revision:f.router.endpointPlan().revision})
  expect(f.view().capacity.totalInFlight).toBe(2)
  expect(f.tool('a')).toBeUndefined()
  expect(f.tool('b')).toBeUndefined()
  release(a,b)
  const c=take(f.tool('b'))
  release(c)
})

it('keeps both account identities for consumers but counts shared quota once on the home page',async()=>{
  const f=await shared(),v=f.view()
  expect(v.accounts.filter(a=>a.route==='go').map(a=>a.group).sort()).toEqual(['group-a','group-b'])
  for(const id of ['a','b'])expect(v.accounts.find(a=>a.group==='group-'+id)?.meter).toBeTruthy()
  const home=quotaLines(v as LiveViewExt,Date.now()).find(l=>l.route==='go')!
  expect(home.accounts).toHaveLength(1)
})

it('shares one turn between two aliases when balancing against another account',async()=>{
  const names=['a','b','c']
  const f=rig(plan(names.map(id=>({id,route:'go',limit:2})),
    names.map(id=>({id,group:id,route:'go',providerRef:'p-'+id,limit:2}))))
  fixtures.push(f)
  const {router}=f
  router.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({
    id:e.id,provider:e.providerRef!,route:e.route,ref:e.id==='c'?other:common,
  })))
  await warm(f)
  const hits={shared:0,other:0}
  for(let n=0;n<12;n++){
    const a=take(await router.acquire('chat-'+n,signal(),undefined,undefined,{primary:true,subscriptionOnly:true}))
    hits[a.endpointId==='c'?'other':'shared']++
    a.finish({state:'ok'})
  }
  expect(hits).toEqual({shared:6,other:6})
})
it('retains independent references whose names differ only in case',async()=>{
  const f=await shared(common.toLowerCase())
  expect(f.view().capacity.totalLimit).toBe(4)
})

it('honors a user-fixed account limit and frees a disabled sibling after its last request',async()=>{
  const f=await shared(common,1)
  f.router.setLimitMode('group-a','fixed',3)
  expect(f.view().capacity.totalLimit).toBe(3)
  expect(capacityOf(f.view() as LiveViewExt).routes.go?.effectiveLimit).toBe(3)
  const a=take(f.tool('b'))
  expect(f.tool('b')).toBeUndefined()
  const p=f.router.endpointPlan()
  f.router.save({...p,endpoints:p.endpoints.map(e=>e.id==='b'?{...e,enabled:false}:e)})
  const b=take(f.tool('a')),c=take(f.tool('a'))
  expect(f.tool('a')).toBeUndefined()
  release(a,b,c)
})
it('can use a second key in a group of four without counting a repeated key twice',async()=>{
  const rows=[['a','main',common],['b','main',other],['c','twin',common]] as const
  const f=rig(plan([{route:'go',id:'main',limit:4},{route:'go',id:'twin',limit:2}],
    rows.map(([id,group])=>({id,group,route:'go',providerRef:'p-'+id,limit:2}))))
  fixtures.push(f)
  const {router}=f
  router.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({
    id:e.id,provider:e.providerRef!,route:e.route,ref:rows.find(([id])=>id===e.id)![2],
  })))
  await warm(f)
  const view=router.view('desk') as LiveViewExt
  expect(view.capacity.totalLimit).toBe(4)
  expect(capacityOf(view).routes.go?.effectiveLimit).toBe(4)
  let i=0
  const slot=(id:string)=>router.tryGatewaySeat({ids:new Set([id]),sessionId:'ephemeral-aux:gateway:'+ ++i,deadline:Date.now()+30_000})
  const a=take(slot('a')),c=take(slot('c'))
  expect(slot('a')).toBeUndefined()
  expect(slot('c')).toBeUndefined()
  const held=router.view('desk').endpoints.filter(e=>e.route==='go')
  expect(held.find(e=>e.id==='b')).toMatchObject({state:'ready',status:{kind:'ok'}})
  for(const id of ['a','c'])expect(held.find(e=>e.id===id)).toMatchObject({state:'full',status:{kind:'full'}})
  const b=take(slot('b')),d=take(slot('b'))
  expect(slot('b')).toBeUndefined()
  expect(router.view('desk').capacity.totalInFlight).toBe(4)
  release(a,b,c,d)
  const x=take(slot('b')),y=take(slot('b'))
  // The two seats on the other key do not use either of the seats on this one.
  expect(router.view('desk').endpoints.find(e=>e.id==='c')).toMatchObject({state:'ready',status:{kind:'ok'}})
  const z=take(slot('c'))
  release(x,y,z)
})
it('learns a rate limit from overlap across aliases without changing either one when they separate',async()=>{
  const f=await shared()
  const a=take(await f.order('a')),b=take(await f.order('b'))
  a.finish({state:'refused',reason:'rate',retryMs:1})
  b.finish({state:'ok'})
  await vi.advanceTimersByTimeAsync(5)
  expect(f.view().capacity.totalLimit).toBe(1)
  const pending=take(f.tool('b'))
  expect(f.tool('a')).toBeUndefined()
  release(pending)
  f.setRef(other)
  expect(f.view().capacity.totalLimit).toBe(4)
})
it('retains two independent fixed limits if the aliases separate',async()=>{
  const f=await shared()
  f.router.setLimitMode('group-b','fixed',3)
  const a=take(f.tool('a')),b=take(f.tool('a'))
  expect(f.tool('a')).toBeUndefined()
  const c=take(f.tool('b'))
  expect(f.tool('b')).toBeUndefined()
  release(a,b,c)
  f.setRef(other)
  expect(f.view().capacity.totalLimit).toBe(5)
})

it('a second alias must wait for the same five-minute recovery window after a 429',async()=>{
  const f=await shared()
  const a=take(await f.order('a')),b=take(await f.order('b'))
  a.finish({state:'refused',reason:'rate',retryMs:1})
  b.finish({state:'ok'})
  const run=async()=>{
    for(let n=0;n<8;n++)take(await f.order('b')).finish({state:'ok'})
  }
  await vi.advanceTimersByTimeAsync(121_000)
  await run()
  expect(f.view().capacity.totalLimit).toBe(1)
  await vi.advanceTimersByTimeAsync(179_001)
  await run()
  expect(f.view().capacity.totalLimit).toBe(2)
})
it('does not apply an old refusal to a new reference on the same two rows',async()=>{
  const f=await shared()
  const a=take(await f.order('a')),b=take(await f.order('b'))
  a.finish({state:'refused',reason:'rate',retryMs:1})
  b.finish({state:'ok'})
  await vi.advanceTimersByTimeAsync(5)
  expect(f.view().capacity.totalLimit).toBe(1)
  f.router.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({
    id:e.id,provider:e.providerRef!,route:e.route,ref:other,
  })))
  f.router.accountsChanged()
  expect(f.view().capacity.totalLimit).toBe(2)
})
it('keeps the tighter value when both owners explicitly fixed the same key',async()=>{
  const f=await shared()
  f.router.setLimitMode('group-a','fixed',3)
  f.router.setLimitMode('group-b','fixed',1)
  expect(f.view().capacity.totalLimit).toBe(1)
  const a=take(f.tool('a'))
  expect(f.tool('b')).toBeUndefined()
  expect(f.tool('a')).toBeUndefined()
  expect(f.view().accounts.filter(e=>e.route==='go').map(e=>e.status?.kind)).toEqual(['full','full'])
  release(a)
  f.setRef(other)
  expect(f.view().capacity.totalLimit).toBe(4)
})
