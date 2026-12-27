import { afterEach, expect, it } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { world, MIN, SEC, HOUR, type World } from './seat-decision-rig.ts'
let w: World
afterEach(async () => { await w?.close() })

it.each(['agent-message','subagent-settled','runtime-context'])('用户亲自开的主对话，跑完工具后夹着 %s，官方那笔可能扣了钱：等到订阅恢复就答完，不再付', async kind => {
  w = await world({ lines: {go:1, pay:1} })
  await w.say('P')
  await w.last('P').tool()
  w.readings.go.spent = {back:Date.now() + HOUR}
  await w.rpc({kind:'refresh'})
  w.zero()
  const notice = { ...w.message(kind), source:{kind, form:kind === 'agent-message'?'relay':'notice',senderSessionId:'C'} }
  const job = await w.ask('P',[...w.talk('P').history, notice])
  expect(w.paid()).toBe(1)
  await w.last('P').refuse(500)
  await w.pass(2*MIN + SEC)
  expect([job.running, w.paid()]).toEqual([true, 1])
  await w.pass(HOUR)
  expect(w.last('P').line).toBe('go')
  await w.last('P').ok()
  expect([job.end, w.paid()]).toEqual(['stop', 1])
})

it('等待充值时点停止，再刷新或换 Key，已停的消息不再发', async () => {
  w = await world({lines:{go:1,ol:1}})
  w.readings.go.spent = {back:Date.now()+HOUR}
  await w.rpc({kind:'refresh'})
  w.zero()
  const j=await w.say('P')
  w.readings.ol.spent={}
  await w.last('P').refuse(402)
  expect(w.waiting('P')).toBeTruthy()
  await j.stop()
  delete w.readings.ol.spent
  w.ctx.emit('credentials/reference-updated','KEY_ol')
  await w.rpc({kind:'refresh'})
  await w.pass(HOUR)
  expect([j.end, w.log()]).toEqual(['aborted',['P→ol@0']])
})

it('同一服务商两个账号，只有欠费的那个恢复，等着的这笔只回去一次', async () => {
  w = await world({lines:{ol:1,ol2:1}})
  const x=await w.hold('X','ol')
  w.zero()
  const j=await w.say('P')
  expect(w.last('P').line).toBe('ol2')
  w.readings.ol2.spent={}
  await w.last('P').refuse(402)
  await w.pass(2*MIN)
  expect(w.log()).toEqual(['P→ol2@0'])
  delete w.readings.ol2.spent
  await w.pass(MIN)
  expect(w.log()).toEqual(['P→ol2@0','P→ol2@180'])
  await w.last('P').ok()
  expect(j.end).toBe('stop')
  await x.ok()
})

it('读数一直是零，偶尔读失败，没人动不反复发；确认有钱才回去',async () => {
  w = await world({lines:{go:1,ol:1}})
  w.readings.go.spent = {back:Date.now()+HOUR}
  await w.rpc({kind:'refresh'})
  w.zero()
  await w.say('P')
  w.readings.ol.spent={}
  await w.last('P').refuse(402)
  for(let i=0;i<8;i++){ w.readings.ol.broken = i%2===0; await w.pass(MIN) }
  expect(w.log()).toEqual(['P→ol@0'])
  delete w.readings.ol.spent
  await w.pass(MIN)
  expect(w.posts).toHaveLength(2)
  expect(w.last('P').line).toBe('ol')
  await w.last('P').ok()
})

it('官方那笔可能扣了钱、订阅断网，过几分钟网络恢复，订阅又报错。再排多久、重载以后重做，都不能再走官方', async () => {
  w = await world({lines:{go:1,pay:1}})
  await w.say('P')
  await w.last('P').tool()
  await w.pass(SEC)
  w.zero()
  const j = await w.next('P')
  while (w.now() < 5*MIN && j.running) {
    if (w.last('P').open) await (w.last('P').paid ? w.last('P').refuse(500) : w.last('P').drop())
    await w.pass(SEC)
  }
  expect([j.running,w.paid()]).toEqual([true,1])
  while (!w.last('P').open && w.now()<7*MIN) await w.pass(SEC)
  const back=w.now()
  await w.last('P').refuse(503)
  while (j.running && w.now()<back+3*MIN) {
    if (w.last('P').open) await w.last('P').refuse(503)
    await w.pass(SEC)
  }
  expect([j.running,w.paid()]).toEqual([true,1])
  await w.unload()
  await w.enable()
  const same=await w.redo('P')
  expect(w.paid()).toBe(1)
  await same.stop()
  expect(await w.afterStop()).toEqual([])
})

it('没人看、没任务也没目标，不定时查额度', async () => {
  w = await world({lines:{go:1,pay:1}})
  w.zero()
  await w.pass(8*HOUR)
  expect([w.reads.length,w.posts.length]).toEqual([0,0])
})

it('只有官方，订阅全关、无人看面板、请求已经结束；等待目标自动继续时不应永久轮询官方余额', async () => {
  w = await world({ lines: { pay:1 } })
  w.talk('P')
  const goal={id:'g',revision:1,phase:'active',activation:'armed'}
  const agent={status:'running',model:{current:()=>({provider:LIVE_PROVIDER,model:LIVE_MODEL})}}
  let seq=1, resumed=0
  const evt=(type:string,data:object={})=>w.ctx.emit('session/event',w.ctx.sessions.get('P'),{seq:++seq,type,data})
  w.services.agents={get:()=>agent}
  w.services.goals={get:()=>goal,resume:()=>{resumed++}}
  evt('step/start')
  await w.say('P')
  await w.last('P').cut()
  const j = await w.redo('P')
  expect(j.end).toBe('error')
  agent.status='idle'; goal.activation='disarmed'
  evt('turn/end',{reason:{kind:'error'}})
  expect(w.waiting('P')).toBeUndefined()
  w.zero()
  await w.pass(HOUR)
  const reads = w.reads.filter(a => a.line==='pay').length
  console.log('only paid, 1h', {reads, resumed, sends:w.posts.length})
  expect([resumed, w.posts.length]).toEqual([0,0])
  expect(reads).toBe(0)
})

it('订阅一直能用，官方 Key 正在慢慢读，关掉官方不应让这条订阅消息继续等它', async () => {
  w = await world({ lines: {go:1,pay:1} })
  w.zero()
  const original = w.ctx.credentials.resolve
  let go!:()=>void
  const gate = new Promise<void>(resolve=>{go=resolve})
  w.ctx.credentials.resolve = async (r:string) => {
    if (r==='KEY_pay') await gate
    return original(r)
  }
  w.ctx.emit('credentials/reference-updated', 'KEY_pay')
  await w.say('P')
  await w.switchOfficial(false)
  await w.pass(30*SEC)
  const before = w.log()
  go()
  await w.pass()
  const after = w.log()
  expect(w.paid()).toBe(0)
  await w.last('P').ok()
  console.log('读完之前',before,'读完以后',after)
  expect(before).toHaveLength(1)
})

it('订阅一次欠费后反复显示从零到正数，单次从零到有钱只解一次',async()=>{
  w=await world({lines:{go:1,ol:1}})
  w.readings.go.spent={back:Date.now()+HOUR}
  await w.rpc({kind:'refresh'})
  w.zero()
  await w.say('P')
  for(let n=1;n<=3;n++){
    w.readings.ol.spent={}
    await w.last('P').refuse(402)
    await w.pass(MIN)
    expect(w.posts.length).toBe(n)
    delete w.readings.ol.spent
    await w.pass(MIN)
    expect(w.posts.length).toBe(n+1)
    expect(w.last('P').line).toBe('ol')
  }
  console.log('zero-positive oscillation', w.log())
  await w.last('P').ok()
  expect(await w.afterStop()).toEqual([])
})
