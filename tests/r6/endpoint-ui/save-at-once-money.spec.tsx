// @vitest-environment jsdom
/** 改完就存，官方余额的规矩一条不变：开着不能换提供商；关着换了还是关着；要用户自己点开；点开的一定是页面上看到的那一家；
 * 改别的格子不会开、也不会关它。真插件、真面板，扣没扣钱看假上游收到了谁的请求。
 * 下半：改一格和从前整张表一起存，存成的样子、正在跑的请求怎么办，都一样；运行记录不写改成了什么。 */
import {createUserMessage} from '@deepseek-ai/dsh-llm'
import {SessionId} from '@deepseek-ai/dsh-session'
import {act} from 'react'
import {afterEach,describe,expect,it} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand} from '../../../subscription/contracts.ts'
import {holdSse} from '../atk032/claude/harness.ts'
import {tick} from '../subscription-ui/fixture.tsx'
import {JIA,OFFICIAL,YI,closeAll,openWindow,quiet,readAgain,until,world,type Win,type World} from './save-at-once-rig.tsx'

afterEach(closeAll)

const REF=`e:${OFFICIAL}:ref`,GROUP='deepseek-api-main'
/** 订阅都关着：能不能扣到官方余额，发一条就知道。 */
const noSubscriptions=(p:EndpointPlan):EndpointPlan=>({...p,endpoints:p.endpoints.map(e=>e.route==='go'||e.route==='ollama'?{...e,enabled:false}:e)})
const isOn=(w:World)=>w.h.service().officialBalanceEnabled()
const sendOne=async(w:World)=>{
  if(isOn(w))await w.h.waitOfficialReady()
  await w.h.send()
  return w.charged.splice(0)
}
const onManage=async(w:World)=>{const a=await openWindow(w);await a.open(GROUP);return a}
const checked=(a:Win)=>a.officialSwitch().getAttribute('aria-checked')
const alerts=(a:Win)=>[...a.panel()!.querySelectorAll('[role="alert"]')].map(e=>e.textContent!.trim()).join(' ‖ ')

describe('官方余额：换提供商和点开关',()=>{
  it('关着时换提供商：换了就存，还是关着，发消息不扣钱；自己点开以后只扣新的那一家',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    await a.choose(REF,YI)
    await until(async()=>(await w.key(OFFICIAL))?.providerRef===YI,'提供商存住')
    expect(await w.key(OFFICIAL)).toMatchObject({enabled:false,paidApproved:false})
    expect(checked(a)).toBe('false')
    expect(await sendOne(w)).toEqual([])
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    expect(await w.key(OFFICIAL)).toMatchObject({providerRef:YI,enabled:true,paidApproved:true})
    expect(await sendOne(w)).toEqual([YI])
  })

  it('刚换完，回话还没到就点开：开的是新的那一家，旧的一次都不扣',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    let answer!:()=>void
    const late=new Promise<void>(r=>{answer=r})
    a.hold.pass=async(cmd,send)=>{const view=await send();if(cmd.kind==='changePlan')await late;return view}
    await a.choose(REF,YI)
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    answer()
    await quiet()
    expect(await w.key(OFFICIAL)).toMatchObject({providerRef:YI,enabled:true})
    expect(await sendOne(w)).toEqual([YI])
  })

  it('换的那一下服务还没收到，点开先到了：不开，说去看一眼；谁都不扣',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    let arrive!:()=>void
    const stuck=new Promise<void>(r=>{arrive=r})
    a.hold.pass=async(cmd,send)=>{if(cmd.kind==='changePlan')await stuck;return send()}
    await a.choose(REF,YI)
    expect(a.cell<HTMLSelectElement>(REF).value).toBe(YI)
    await a.click(a.officialSwitch())
    await until(()=>alerts(a).includes('没有打开'),'说没有打开')
    expect(alerts(a)).toContain('没有打开：官方余额现在用的提供商和你看到的不一样。请到「管理线路和账号」看一眼再点。')
    expect(isOn(w)).toBe(false)
    expect(checked(a)).toBe('false')
    arrive()
    await until(async()=>(await w.key(OFFICIAL))?.providerRef===YI,'换的那一下后来存住')
    expect(isOn(w)).toBe(false)
    expect(await sendOne(w)).toEqual([])
  })

  it('开着时换提供商：不让换，说先关掉；还是开着、还是原来那一家',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    await a.choose(REF,YI)
    await until(()=>a.field(REF).querySelector('[data-sfl="not-saved"]'),'「没存上」')
    expect(a.field(REF).querySelector('[data-sfl="not-saved"]')!.textContent).toBe('没存上，原来的没变。请先关掉官方余额，再换提供商。 再存一次「官方乙」')
    expect(a.cell<HTMLSelectElement>(REF).value||JIA).toBe(JIA)
    expect((await w.key(OFFICIAL))?.providerRef??JIA).toBe(JIA)
    expect(isOn(w)).toBe(true)
    expect(await sendOne(w)).toEqual([JIA])
    // 关掉以后再存一次就换成了，而且不会自己又开。
    await a.click(a.officialSwitch())
    await until(()=>!isOn(w),'关掉')
    await a.click(a.field(REF).querySelector<HTMLElement>('[data-sfl="save-again"]')!)
    await until(async()=>(await w.key(OFFICIAL))?.providerRef===YI,'换成了')
    expect(isOn(w)).toBe(false)
    expect(await sendOne(w)).toEqual([])
  })

  it('换提供商没存上：管理页上看到的是原来那一家，点开就是它；没看到结果就在主页上点开的，不开',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    a.hold.pass=(cmd,send)=>cmd.kind==='changePlan'?Promise.reject(Error('TEST_ONLY 断了')):send()
    await a.choose(REF,YI)
    await until(()=>a.field(REF).querySelector('[data-sfl="not-saved"]'),'「没存上」')
    expect(a.cell<HTMLSelectElement>(REF).value||JIA).toBe(JIA)
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    expect(await sendOne(w)).toEqual([JIA])
    await a.click(a.officialSwitch())
    await until(()=>!isOn(w),'关掉')

    // 再换一次，还没回话就回到主页；没存上，主页上点开。
    let fail!:()=>void
    const later=new Promise<never>((_,no)=>{fail=()=>no(Error('TEST_ONLY 断了'))})
    a.hold.pass=(cmd,send)=>cmd.kind==='changePlan'?later:send()
    await a.choose(REF,YI)
    await a.click('[data-sfl="back"]')
    await act(async()=>{fail();await tick()})
    await a.click('[data-sfl="official-row"] button[role="switch"]')
    await until(()=>alerts(a).includes('没有打开'),'说没有打开')
    expect(isOn(w)).toBe(false)
    expect(await sendOne(w)).toEqual([])
  })

  it('别的窗口刚换过、这边还没看到：这边点开不算数，刷新看到以后再点才开',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w),b=await openWindow(w,{sid:'second-window'})
    await b.open(GROUP)
    await b.choose(REF,YI)
    await until(async()=>(await w.key(OFFICIAL))?.providerRef===YI,'那边换了')
    expect(a.cell<HTMLSelectElement>(REF).value||JIA).toBe(JIA)
    await a.click(a.officialSwitch())
    await until(()=>alerts(a).includes('没有打开'),'说没有打开')
    expect(isOn(w)).toBe(false)
    expect(await sendOne(w)).toEqual([])
    await readAgain()
    await until(()=>a.cell<HTMLSelectElement>(REF).value===YI,'这边看到新的')
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    expect(await sendOne(w)).toEqual([YI])
  })

  it('改名字、改上限、加密钥、别处删号：关着的还关着，开着的还开着',async()=>{
    const w=await world(noSubscriptions),a=await onManage(w)
    const edits=async(n:number)=>{
      await a.put(`g:${GROUP}:label`,'官方'+n)
      await a.put(`g:${GROUP}:limit`,String(n))
      await until(async()=>{const g=await w.group(GROUP);return g?.label==='官方'+n&&g.limit===n},'官方这一行改了')
      await a.open('go-main')
      await a.put('g:go-main:label','主号'+n)
      await until(async()=>(await w.group('go-main'))?.label==='主号'+n,'Go 也改了')
    }
    await edits(3)
    expect(isOn(w)).toBe(false)
    expect(await sendOne(w)).toEqual([])
    await a.click(a.officialSwitch())
    await until(()=>isOn(w),'点开')
    await edits(5)
    await a.click('[data-sfl-group-edit="go-main"] [data-sfl="add-endpoint"]')
    await until(async()=>(await w.plan()).endpoints.some(e=>e.providerRef==='opencode-go-4'),'密钥加上')
    expect(isOn(w)).toBe(true)
    expect((await w.plan()).endpoints.filter(e=>e.enabled).map(e=>e.route).sort()).toEqual(['deepseek-api','go'])
    await a.click(a.officialSwitch())
    await until(()=>!isOn(w),'关掉')
    await edits(6)
    expect(isOn(w)).toBe(false)
  })

  it('改一格的命令打不开它，也关不掉它：只有那个开关能动',async()=>{
    const w=await world(noSubscriptions)
    const change=(c:object)=>w.h.invoke({kind:'changePlan',change:c} as LiveCommand)
    await change({key:OFFICIAL,set:{enabled:true}})
    await change({addKey:GROUP,providerRef:YI})
    expect(isOn(w)).toBe(false)
    const rows=(await w.plan()).endpoints.filter(e=>e.route==='deepseek-api')
    expect(rows.map(e=>[e.enabled,e.paidApproved===true])).toEqual([[false,false],[false,false]])
    expect(await sendOne(w)).toEqual([])
    await w.h.invoke({kind:'setOfficial',on:true,id:OFFICIAL,provider:JIA} as LiveCommand)
    await change({key:OFFICIAL,set:{enabled:false}})
    expect(isOn(w)).toBe(true)
    expect(await sendOne(w)).toEqual([JIA])
  })
})

it('点开时核对的是自己那一行：大小写不同也算不同，别的官方行怎么改都不挡；关掉从不核对',async()=>{
  const second:EndpointPlan['endpoints'][number]={id:'deepseek-api-2',label:'官方二',route:'deepseek-api',group:GROUP,limit:2,enabled:false,providerRef:YI}
  const w=await world(p=>{const q=noSubscriptions(p);return {...q,endpoints:[...q.endpoints,second]}})
  const set=(cmd:object)=>w.h.invoke({kind:'setOfficial',...cmd} as LiveCommand)
  for(const [id,seen] of [[OFFICIAL,YI],[OFFICIAL,'DeepSeek'],[OFFICIAL,''],['deepseek-api-2',JIA],['deepseek-api-2','DeepSeek-Official']] as const)
    await expect(set({on:true,id,provider:seen}),id+' 看到的是 '+seen).rejects.toThrow('没有打开：官方余额现在用的提供商和你看到的不一样')
  expect(isOn(w)).toBe(false)
  expect(await sendOne(w)).toEqual([])
  await set({on:true,id:'deepseek-api-2',provider:YI})
  expect(isOn(w)).toBe(true)
  await set({on:false,id:OFFICIAL,provider:'不认识的'})
  expect(isOn(w)).toBe(false)
  await w.h.invoke({kind:'changePlan',change:{remove:['deepseek-api-2']}} as LiveCommand)
  await set({on:true,id:OFFICIAL,provider:JIA})
  expect(await sendOne(w)).toEqual([JIA])
})

it('官方账号有两把密钥：各点各的开关，各带自己那一家',async()=>{
  const second:EndpointPlan['endpoints'][number]={id:'deepseek-api-2',label:'官方二',route:'deepseek-api',group:GROUP,limit:2,enabled:false,providerRef:YI}
  const w=await world(p=>{const q=noSubscriptions(p);return {...q,endpoints:[...q.endpoints,second]}}),a=await onManage(w)
  const sw=(id:string)=>a.$(`[data-sfl-endpoint="${id}"] button[role="switch"]`),asked=()=>a.sent.filter(c=>c.kind==='setOfficial')
  await a.click(sw('deepseek-api-2'))
  await until(()=>isOn(w),'点开第二把')
  expect(asked()).toEqual([{kind:'setOfficial',on:true,id:'deepseek-api-2',provider:YI}])
  expect((await w.plan()).endpoints.filter(e=>e.route==='deepseek-api').map(e=>[e.id,e.enabled,e.paidApproved===true]))
    .toEqual([[OFFICIAL,false,false],['deepseek-api-2',true,true]])
  await until(async()=>(await w.h.invoke()).endpoints.find(e=>e.id==='deepseek-api-2')?.checkState==='ok','第二把读到余额')
  await w.h.send()
  expect(w.charged).toEqual([YI])
  await a.click(sw(OFFICIAL))
  await until(async()=>(await w.key(OFFICIAL))?.enabled,'点开第一把')
  expect(asked().at(-1)).toEqual({kind:'setOfficial',on:true,id:OFFICIAL,provider:JIA})
})

// ── 和从前整张表一起存，一样 ─────────────────────────────────────────────────────────────────────

const mapKey=(p:EndpointPlan,id:string,to:object):EndpointPlan=>({...p,endpoints:p.endpoints.map(e=>e.id===id?{...e,...to}:e)})
/** 每一行的内容一样就行，写在里面的先后不算。 */
const sorted=(p:EndpointPlan)=>[p.revision,...[...p.groups,...p.endpoints].map(x=>Object.entries(x).sort(([a],[b])=>a<b?-1:1))]
const mapGroup=(p:EndpointPlan,id:string,to:object):EndpointPlan=>({...p,groups:p.groups.map(g=>g.id===id?{...g,...to}:g)})
const without=(p:EndpointPlan,id:string):EndpointPlan=>{
  const endpoints=p.endpoints.filter(e=>e.id!==id)
  return {...p,endpoints,groups:p.groups.filter(g=>endpoints.some(e=>e.group===g.id))}
}
/** 改哪一格；从前点「保存」时整张表会是什么样（逐条手写，不用产品的代码算）。 */
const SAME:readonly (readonly [string,object,(p:EndpointPlan)=>EndpointPlan])[]=[
  ['一把密钥的账号改名，密钥跟着叫这个名字',{group:'go-main',set:{label:'新名字'}},p=>mapKey(mapGroup(p,'go-main',{label:'新名字'}),'go-1',{label:'新名字'})],
  ['一把密钥的账号改上限',{group:'go-main',set:{limit:6}},p=>mapKey(mapGroup(p,'go-main',{limit:6}),'go-1',{limit:6})],
  ['两把密钥的账号改名，密钥的名字不动',{group:'go-two',set:{label:'两把的'}},p=>mapGroup(p,'go-two',{label:'两把的'})],
  ['密钥改名',{key:'go-2',set:{label:'甲改'}},p=>mapKey(p,'go-2',{label:'甲改'})],
  ['换提供商',{key:'go-2',set:{providerRef:'opencode-go-4'}},p=>mapKey(p,'go-2',{providerRef:'opencode-go-4'})],
  ['停用',{key:'go-3',set:{enabled:false}},p=>mapKey(p,'go-3',{enabled:false})],
  ['再打开',{key:'go-3',set:{enabled:true}},p=>mapKey(p,'go-3',{enabled:true})],
  ['删一把密钥',{remove:['go-2']},p=>without(p,'go-2')],
  ['删最后一把，账号跟着没有',{remove:['go-3']},p=>without(p,'go-3')],
  ['停用订阅线的最后一把',{key:'go-1',set:{enabled:false}},p=>mapKey(p,'go-1',{enabled:false})],
]
it('改一格和从前整张表一起存：存成的方案、每一行的状态都一样',async()=>{
  const run=async(how:'one'|'all')=>{
    const w=await world(),out:string[]=[]
    for(const [what,change,old] of SAME){
      const v=await w.h.invoke(how==='one'?{kind:'changePlan',change} as LiveCommand:{kind:'saveEndpoints',plan:old(await w.plan())})
      // 额度是另外去读的，读到没读到不算这里的事。
      out.push(what+'：'+JSON.stringify([sorted(v.endpointPlan),sorted(w.disk()),v.endpoints.map(e=>[e.id,e.enabled,e.limit,e.groupLimit,e.state==='disabled',e.providerRef])]))
    }
    await closeAll()
    return out
  }
  const one=await run('one'),all=await run('all')
  one.forEach((got,i)=>expect(got,got+'\n从前：'+all[i]).toBe(all[i]))
})

it('正在跑的请求：换提供商、停用、删掉这把密钥以后，和从前保存以后一样',async()=>{
  // 只开着「甲」一把，那条请求一定在它上面；回话一直不结束。
  const only=(p:EndpointPlan):EndpointPlan=>({...p,endpoints:p.endpoints.map(e=>({...e,enabled:e.id==='go-2'}))})
  const run=async(how:'one'|'all',change:object,old:(p:EndpointPlan)=>EndpointPlan)=>{
    const w=await world(only,{subReply:call=>holdSse(call.body.model)})
    const stop=new AbortController(),call=await w.h.host.ctx.llm.prepareCall({provider:LIVE_PROVIDER,model:LIVE_MODEL,maxTokens:64})
    const stream=call.stream({...call.config,sessionId:SessionId(w.h.sid),signal:stop.signal,
      messages:[createUserMessage({source:{kind:'user'},content:[{type:'text',text:'TEST_ONLY'}]})]})[Symbol.asyncIterator]()
    while(true){
      const step=await stream.next()
      if(step.done)throw new Error('还没开始就结束了')
      if(step.value.type==='text-delta')break
    }
    let end='还在跑'
    const rest=(async()=>{while(true){const s=await stream.next();if(s.done){end='结束';return}if(s.value.type==='finish')end='结束：'+JSON.stringify(s.value.reason)}})().catch(e=>{end='断开：'+String(e)})
    const view=await w.h.invoke(how==='one'?{kind:'changePlan',change} as LiveCommand:{kind:'saveEndpoints',plan:old(await w.plan())})
    await new Promise(r=>setTimeout(r,300))
    const now=await w.h.invoke()
    const seen={end,plan:view.endpointPlan,running:now.projection.active?.endpointId,busy:now.endpoints.map(e=>[e.id,e.inFlight,e.status?.kind])}
    stop.abort()
    await Promise.race([rest,new Promise(r=>setTimeout(r,500))])
    await closeAll()
    return seen
  }
  for(const [what,change,old] of [
    ['换提供商',{key:'go-2',set:{providerRef:'opencode-go-4'}},(p:EndpointPlan)=>mapKey(p,'go-2',{providerRef:'opencode-go-4'})],
    ['停用',{key:'go-2',set:{enabled:false}},(p:EndpointPlan)=>mapKey(p,'go-2',{enabled:false})],
    ['删掉',{remove:['go-2']},(p:EndpointPlan)=>without(p,'go-2')],
  ] as const)expect(await run('one',change,old),what).toEqual(await run('all',change,old))
})

it('运行记录只写改的是哪一格，不写改成了什么',async()=>{
  const w=await world(),a=await openWindow(w)
  await a.open('go-main')
  await a.put('g:go-main:label','不该出现的名字')
  await a.choose('e:go-1:ref','opencode-go-4')
  await until(async()=>(await w.key('go-1'))?.providerRef==='opencode-go-4','存住')
  // 记录攒着，一分钟才写一次盘；关掉插件时写完。
  await w.h.unloadFlash()
  const cells=w.log().split('\n').filter(Boolean).map(l=>JSON.parse(l) as {k?:string;name?:string;v?:unknown}).filter(r=>r.k==='cmd'&&r.name==='changePlan').map(r=>r.v)
  expect(cells).toEqual(['label','providerRef'])
  expect(w.log()).not.toContain('不该出现的名字')
  expect(w.log()).not.toContain('opencode-go-4')
})
