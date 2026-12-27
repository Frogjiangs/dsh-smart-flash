import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {plan,rig,signal,useClock,warm,type Rig} from '../routing/harness.ts'

describe('最近请求跟随这次会话',()=>{
  let env:Rig
  beforeEach(async()=>{
    useClock()
    env=rig(plan(
      [{id:'go-main',route:'go',limit:2}],
      [{id:'go-1',route:'go',group:'go-main',limit:2,providerRef:'opencode-go'}]))
    await warm(env)
  })
  afterEach(()=>{env.router.dispose();vi.useRealTimers()})
  const send=async (id:string,n:number)=>{
    const seat=await env.router.acquire(id,signal())
    expect(seat.admit()).toBe(true)
    seat.finish({state:'ok',usage:{inputTokens:n,outputTokens:1}})
  }
  it.each([true,false])('两笔同号并行各记自己的上游等待，先收到时间为 %s',async before=>{
    const a=await env.router.acquire('owner',signal()),b=await env.router.acquire('other',signal())
    expect([a.admit(),b.admit()]).toEqual([true,true])
    const told=()=>a.finish({state:'refused',reason:'rate',retryMs:60_000})
    const unknown=()=>b.finish({state:'refused',reason:'rate'})
    if(before){told();unknown()}else{unknown();told()}
    const read=()=>env.router.view('owner').receipts[0]
    expect(read()).toMatchObject({state:'refused',refusal:'rate',retryAfterMs:60_000})
    expect(env.router.view('other').receipts[0]).not.toHaveProperty('retryAfterMs')
    await vi.advanceTimersByTimeAsync(65_000)
    await env.router.refresh(signal())
    await send('owner',1024)
    expect(read()).toHaveProperty('retryAfterMs',60_000)
    expect(env.router.view('owner').receipts.at(-1)).not.toHaveProperty('retryAfterMs')
  })
  it('保留上游对长周期的原值，不能被本地冷却上限截短',async()=>{
    const seat=await env.router.acquire('owner',signal())
    expect(seat.admit()).toBe(true)
    seat.finish({state:'refused',reason:'quota',retryMs:20*86_400_000})
    expect(env.router.view('owner').receipts[0]).toHaveProperty('retryAfterMs',20*86_400_000)
  })
  it('同一条线收到不同的等待时长时，按请求归属，不复制较大的那个',async()=>{
    const a=await env.router.acquire('owner',signal()),b=await env.router.acquire('owner',signal())
    expect([a.admit(),b.admit()]).toEqual([true,true])
    b.finish({state:'refused',reason:'upstream',retryMs:60_000})
    a.finish({state:'refused',reason:'rate',retryMs:1500})
    expect(env.router.view('owner').receipts.map(r=>[r.refusal,r.retryAfterMs])).toEqual([['rate',1500],['upstream',60_000]])
  })
  it('4 个子会话继续跑 36 次，不挤掉主会话的上一次记录',async()=>{
    await send('owner',411)
    for(let n=0;n<36;n++)await send('child-'+n%4,n)
    expect(env.router.view('owner').receipts.map(x=>x.input)).toEqual([411])
    expect(env.router.view('child-2').receipts.map(x=>x.input)).toEqual([2,6,10,14,18,22,26,30,34])
  })
  it('保温在途和未发送都不占回执，普通辅助请求照常入列',async()=>{
    const title=await env.router.acquire('owner',signal(),undefined,'session-title')
    expect(title.admit()).toBe(true)
    title.finish({state:'ok',usage:{inputTokens:80,outputTokens:3}})
    const seat=await env.router.acquire('owner',signal(),undefined,'cache-warm',{background:true})
    const during=env.router.view('owner')
    expect(seat.receipt()).toMatchObject({auxiliary:true,state:'pending'})
    expect(during.capacity.totalInFlight).toBe(1)
    seat.finish({state:'unsent'})
    expect(seat.receipt().state).toBe('unsent')
    expect(env.router.seatsOut()).toBe(0)
    expect(during.receipts).toMatchObject([{auxiliary:true,state:'ok',input:80,output:3}])
    expect(env.router.view('owner').receipts).toEqual(during.receipts)
  })
  it('同池另一条线保温不改后台请求的归属、速度和缓存样本，租约仍能结算用量',async()=>{
    const router=env.router
    router.save(plan(
      [{id:'go-main',route:'go',limit:2},{id:'go-other',route:'go',limit:2}],
      [{id:'go-1',route:'go',group:'go-main',limit:2,providerRef:'opencode-go'},
       {id:'go-2',route:'go',group:'go-other',limit:2,providerRef:'opencode-go-2'}]))
    await warm(env)
    const main=await router.acquire('worker',signal(),undefined,undefined,{background:true})
    expect(main.admit()).toBe(true)
    main.finish({state:'ok',usage:{inputTokens:500,cacheReadTokens:1500,outputTokens:40},
      metrics:{ttftMs:800,genMs:1000,outputTokens:40}})
    const before=router.view('worker')
    expect(before.receipts).toMatchObject([{endpointId:main.endpointId,state:'ok',input:2000}])
    expect(before.groups.find(g=>g.speed)).toMatchObject({speed:{samples:1},cache:{samples:1,hitPct:75}})
    const seat=await router.acquire('worker',signal(),undefined,'cache-warm',{
      background:true,subscriptionOnly:true,answered:main,excludeEndpoints:[main.endpointId]})
    expect(seat.endpointId).not.toBe(main.endpointId)
    expect(seat.admit()).toBe(true)
    seat.finish({state:'ok',usage:{inputTokens:100,cacheReadTokens:4900,outputTokens:1},
      metrics:{ttftMs:10,genMs:200,outputTokens:1}})
    expect(seat.receipt()).toMatchObject({auxiliary:true,state:'ok',input:5000,cacheRead:4900,output:1})
    expect(router.seatsOut()).toBe(0)
    const after=router.view('worker')
    expect(after).toMatchObject({active:main.endpointId,preferredEndpoint:main.endpointId,sharePolicy:before.sharePolicy})
    expect(after.groups.map(g=>[g.speed,g.cache])).toEqual(before.groups.map(g=>[g.speed,g.cache]))
    expect(after.receipts).toEqual(before.receipts)
  })
  it('保留最近 30 笔，不在公开回执里传 sessionId，拿到的副本不能改写下一次看到的状态',async()=>{
    for(let i=1;i<=32;i++)await send('owner',i)
    const rows=env.router.view('owner').receipts
    expect(rows).toHaveLength(30)
    expect(rows[0]?.input).toBe(3)
    expect(rows[29]?.input).toBe(32)
    expect(rows.every(r=>!Object.hasOwn(r,'sessionId'))).toBe(true)
    rows[0]!.state='mutated'
    rows.pop()
    expect(env.router.view('owner').receipts[0]?.state).toBe('ok')
    expect(env.router.view('owner').receipts).toHaveLength(30)
  })
  it('关闭后再次打开同名会话，不把上个实例的回执带回来',async()=>{
    await send('owner',428)
    await send('another',429)
    expect(env.router.forgetSession('owner')).toBe(true)
    expect(env.router.view('owner').receipts).toEqual([])
    expect(env.router.view('another').receipts.map(x=>x.input)).toEqual([429])
  })
  it('在途记录能正常完成；要求结束后清除，不能留下旧状态或占用',async()=>{
    const current=await env.router.acquire('owner',signal())
    expect(current.admit()).toBe(true)
    const initial=env.router.view('owner').receipts
    expect(initial[0]?.state).toBe('pending')
    expect(env.router.forgetSession('owner',true)).toBe(false)
    current.finish({state:'cancelled'})
    expect(current.receipt().state).toBe('cancelled')
    expect(initial[0]?.state).toBe('pending')
    expect(env.router.seatsOut()).toBe(0)
    expect(env.router.view('owner').receipts).toEqual([])
  })
})
