// @vitest-environment jsdom
/** 0.6.13 界面审查的九处修复（A、B、H、D、C、E、F、I、J）。
 * 真实 Dock、面板、设置卡和模型菜单，视图都在内存里，不触网、不碰真实会话。每一处都连着写了不能改坏的那一半。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock,MenuEntry,SettingsInfo,type SettingsHub} from '../../../subscription/client.tsx'
import {
  T0,cleanups,click,defaultPlan,deferred,describedText,fakeDirectory,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,poll,
  setViewport,statusesOf,tick,visibleText,
} from './fixture.tsx'
import {receiptHint,served} from './served.ts'

type View=ReturnType<typeof makeView>
type Over=Parameters<typeof makeView>[0]
type Rows=Parameters<typeof statusesOf>[1]

let host:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,800)
  host=document.createElement('div')
  document.body.append(host)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const squash=(s:string|null|undefined)=>(s??'').replace(/\s+/g,' ').trim()
const part=(box:ParentNode,name:string)=>box.querySelector<HTMLElement>(`[data-sfl="${name}"]`)
async function open(view:View,opts:Parameters<typeof mountDock>[2]={}){
  const d=await mountDock(host,view,opts)
  await click(d.trigger())
  return {d,p:d.panel()!}
}

// ── A · 已经在排队或在答，就不叫人重发 ─────────────────────────────────────────────────────────

type Sent={route:string;endpointId:string;label:string;provider:string;state:string;at:number;refusal?:string;routeReason?:string}
const go=(over:Partial<Sent>={}):Sent=>({route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'refused',at:T0-6_000,...over})
const pays=(over:Partial<Sent>={}):Sent=>({route:'deepseek-api',endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'pending',at:T0-1_000,...over})
const WAITING={reason:'capacity',since:T0-5_000}
const fact=(r:Sent)=>({route:r.route,endpointId:r.endpointId,provider:r.provider,model:'flash',admittedAt:r.at})
function step(last:Sent,{run,waiting}:{run?:Sent;waiting?:object}={}):View {
  const plan=planWithOfficial(true)
  return makeView({endpointPlan:plan,endpoints:statusesOf(plan),receipts:[...run?[run]:[],last] as never,
    projection:{lastReceipt:{...fact(last),state:last.state},...run?{active:fact(run)}:{},...waiting?{waiting}:{}} as never})
}
async function lastSaid(view:View){
  const {d,p}=await open(view),hint=part(p,'last-used')!.querySelector<HTMLElement>('.sfl-fact-hint')
  const out={text:squash(hint?.textContent),tone:hint?.dataset.tone,line:squash(visibleText(part(p,'last-used')!))}
  d.unmount()
  return out
}

describe('A · 上次没成、这一步还在走：说不用重发',()=>{
  it.each([['rate','限流中'],['quota','额度用完'],['upstream','线路故障'],['connect','连不上服务商'],['request','请求有误']])(
    '上次 %s，正在排队',async(refusal,word)=>{
      expect(await lastSaid(step(go({refusal}),{waiting:WAITING}))).toMatchObject({text:`上次被拒绝（${word}）。正在排队，不用重发。`,tone:'busy'})
    })
  it('改走官方余额，宿主没给原因：正在答，不用重发',async()=>{
    expect(await lastSaid(step(go({refusal:'upstream'}),{run:pays()}))).toMatchObject({text:'上次被拒绝（线路故障）。正在答，不用重发。',tone:'busy'})
  })
  it('回到同一个账号，上次结果未知：正在答，不用重发；排队时也一样',async()=>{
    const run=go({state:'pending',at:T0-1_000,routeReason:'retained'})
    const answering=await lastSaid(step(go({state:'unknown'}),{run}))
    expect(answering).toMatchObject({text:'正在答，不用重发。',tone:'busy'})
    expect(answering.line).toContain('结果未知')
    expect(await lastSaid(step(go({state:'unknown'}),{waiting:WAITING}))).toMatchObject({text:'正在排队，不用重发。',tone:'busy'})
  })
  it('宿主说了是换线重试的，照旧说正在换线',async()=>{
    expect((await lastSaid(step(go({refusal:'rate'}),{run:pays({route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',label:'Ollama 主接入',routeReason:'retry'})}))).text)
      .toBe('上次被拒绝（限流中）。正在换一条线路重试，不用重发。')
  })
  it.each([
    ['auth','密钥无效：请到 DSH「设置 → 模型」核对密钥。'],
    ['permission','没权限：请确认这个账号能用这个模型，或换一条线路。'],
    ['region','没权限：请到 OpenCode 控制台放行 Global，或换一条线路。'],
    ['model','找不到模型：请到 DSH「设置 → 模型」核对模型名，或换一条线路。'],
    ['billing','余额不足：请到服务商那里充值或付款，或换一条线路。'],
  ])('要人动手的（%s）：在排队、在答，都还写着去哪儿处理',async(refusal,text)=>{
    for(const now of [{waiting:WAITING},{run:pays()}])expect(await lastSaid(step(go({refusal}),now))).toMatchObject({text,tone:'bad'})
  })
  it('没在排队也没在答：照旧说稍后再发；receiptHint 本身没变',async()=>{
    expect(await lastSaid(step(go({refusal:'rate'})))).toMatchObject({text:'限流中：请稍后再发，或换一条线路。',tone:'warn'})
    expect(await lastSaid(step(go({state:'unknown'})))).toMatchObject({text:'请先看对话里有没有回答，没有再重发。',tone:'warn'})
    expect(receiptHint({...fact(go()),at:T0,state:'refused',refusal:'upstream'} as never)).toBe('线路故障：请稍后再发，或换一条线路。')
  })
})

it('B · 请求有误：没问过别家就不说「别家也不收」，叫人稍后再发或改内容',()=>{
  const said=receiptHint({...fact(go()),at:T0,state:'refused',refusal:'request'} as never)!
  expect(said).not.toContain('别家')
  expect(said).toBe('请求有误：这家没接受，请稍后再发，或改一改内容，太长就缩短。')
})

// ── H、D · 要扣官方余额，发送前就看得到 ─────────────────────────────────────────────────────────

const PAYS={route:'deepseek-api',group:'deepseek-api-main',label:'默认账号',reason:'订阅账号都在忙或不可用，临时走官方余额'}
const FULL:Rows={'go-1':{state:'full',inFlight:2},'ollama-1':{state:'full',inFlight:3}}
const NOT_IN={state:'cooldown',checkState:'fail',reason:'DSH 中没有这个供应商'} as never
const paying=(rows:Rows,over:Over={}):View=>{
  const plan=planWithOfficial(true)
  return makeView({endpointPlan:plan,endpoints:statusesOf(plan,rows),nextAuto:PAYS as never,...over,
    meters:{go:goUsed(20,30,30),ollama:ollamaLeft(12),'deepseek-api':{eligible:true,quotaUnknown:true,balanceCny:8,checkedAt:T0-5_000},...over.meters}})
}
async function badge(view:View){
  const d=await mountDock(host,view),out=[part(d.trigger(),'entry-payg')?.textContent,d.trigger().dataset.sflPayg]
  d.unmount()
  return out
}

describe('H · 新对话马上要扣官方余额：输入栏写「官方」',()=>{
  it('两家订阅只是满了，还没有自己的账号：标志在，和面板那句话对得上',async()=>{
    expect(await badge(paying(FULL))).toEqual(['官方','true'])
    const {p}=await open(paying(FULL))
    expect(part(p,'auto-next')!.textContent).toContain('新对话会用官方余额，会扣费')
  })
  it('只开了官方余额、没加过订阅账号：标志在',async()=>{
    expect(await badge(paying({'go-1':NOT_IN,'ollama-1':NOT_IN},{meters:{go:undefined,ollama:undefined} as never}))).toEqual(['官方','true'])
  })
  it('有自己的账号、在排队、正在用订阅、手选了订阅、下一条是订阅：都不亮',async()=>{
    const none=[undefined,undefined]
    expect(await badge(paying(FULL,{preferredEndpoint:'go-1'})),'有自己的账号，先等它').toEqual(none)
    expect(await badge(paying(FULL,{projection:{waiting:{...WAITING,route:'go'},waitDetail:{position:1,ahead:0,waitsFor:{endpointId:'go-1',until:T0+100_000},paysFrom:T0+100_000}} as never})),'在排队').toEqual(none)
    expect(await badge(paying(FULL,{projection:{active:fact(go())} as never})),'正在用订阅').toEqual(none)
    expect(await badge(paying(FULL,{pick:'go'})),'手选了 Go').toEqual(none)
    expect(await badge(paying({},{nextAuto:{route:'go',group:'go-main',label:'Go 主组',reason:'最多'} as never})),'下一条是订阅').toEqual(none)
  })
})

describe('D · 输入栏一挤，要扣费的标志不藏',()=>{
  /** 宽窗下会把这个元素藏起来的样式规则（样式表里 640px 那一段之前的）。 */
  const wide=readFileSync(resolve(__dirname,'../../../subscription/client.css'),'utf8').split('@media (max-width:640px)')[0]!.replace(/\/\*[\s\S]*?\*\//g,'')
  const hidden=(el:Element)=>[...wide.matchAll(/([^{}]+)\{display:none\}/g)].some(m=>el.matches(m[1]!.trim()))
  it('折叠：线路名和文字收起，「官方」留着',async()=>{
    const d=await mountDock(host,paying({},{projection:{active:fact(pays())} as never})),t=d.trigger()
    const tag=part(t,'entry-payg')!,name=t.querySelector('.sfl-chip-line')!
    expect([hidden(tag),hidden(name)]).toEqual([false,false])
    t.dataset.sflFold='true'
    expect([hidden(tag),hidden(name)]).toEqual([false,true])
  })
  it('手选官方时写的余额，折叠时也留着',async()=>{
    const d=await mountDock(host,paying({},{pick:'deepseek-api'})),t=d.trigger()
    t.dataset.sflFold='true'
    expect(part(t,'entry-payg')!.textContent).toBe('¥8.00')
    expect(hidden(part(t,'entry-payg')!)).toBe(false)
    const text=t.querySelector('.sfl-trigger-text')
    if(text)expect(hidden(text)).toBe(true)
  })
  it('边等边挤：线路名收起，等到几点和「官方」都留着',async()=>{
    const d=await mountDock(host,paying({},{meters:{go:goUsed(100,30,30),ollama:ollamaLeft(0)},
      projection:{waiting:{reason:'quota_reset',since:T0-15_000,until:T0+3*3_600_000},waitDetail:{}} as never})),t=d.trigger()
    t.dataset.sflWaitCompact='true'
    expect(hidden(part(t,'entry-payg')!)).toBe(false)
    expect(hidden(part(t,'chip-word')!)).toBe(false)
    expect(hidden(t.querySelector('.sfl-chip-line')!)).toBe(true)
  })
})

// ── C · 设置页自己等到用量读完 ─────────────────────────────────────────────────────────────────

describe('C · 设置页停在「读取中」',()=>{
  const QUIET=1_500
  const reading=(over:Over={})=>{
    const plan=defaultPlan()
    return makeView({endpointPlan:plan,meters:{},endpoints:statusesOf(plan).map(e=>e.enabled?{...e,status:{kind:'stale',reading:true}}:e) as never,...over})
  }
  /** 只把等待换成假时钟；React 的更新都在 act 里走完。 */
  const wait=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
  const press=(el:HTMLElement)=>act(async()=>{el.click();await vi.advanceTimersByTimeAsync(0)})
  async function settings(answer:(cmd:LiveCommand,nth:number)=>View|Promise<View>){
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    const sent:LiveCommand[]=[],dock={sessionId:'sess-A',open:()=>{}}
    const hub:SettingsHub={currentDock:()=>dock,subscribe:()=>()=>{},registerDock:()=>()=>{},
      call:async(_id,cmd)=>{sent.push(cmd);return asLiveView(served(await answer(cmd,sent.filter(c=>c.kind===cmd.kind).length)))}}
    const box=document.createElement('div'),root=createRoot(box)
    host.append(box)
    let gone=false
    const leave=()=>{if(!gone){gone=true;act(()=>root.unmount())}}
    cleanups.push(leave)
    await act(async()=>{root.render(<SettingsInfo hub={hub}/>);await vi.advanceTimersByTimeAsync(0)})
    return {box,sent,leave,reads:()=>sent.filter(c=>c.kind==='read').length,
      routes:()=>squash(part(box,'settings-routes')?.textContent),refresh:()=>part(box,'settings-refresh') as HTMLButtonElement,
      pick:(id:string)=>box.querySelector<HTMLButtonElement>(`[data-sfl-pick="${id}"]`)!}
  }

  it('不点刷新，过一会儿自己换上读到的用量，读到就停；按钮一直能点',async()=>{
    const slow=deferred<View>()
    const s=await settings((_cmd,nth)=>nth===1?reading():nth===2?slow.promise:makeView())
    expect(s.routes()).toContain('读取中')
    await wait(QUIET-100)
    expect(s.reads()).toBe(1)
    await wait(100)
    expect(s.reads()).toBe(2)
    expect([s.refresh().disabled,s.refresh().textContent]).toEqual([false,'刷新用量'])
    await act(async()=>{slow.resolve(reading());await vi.advanceTimersByTimeAsync(0)})
    expect(s.routes(),'还在读：照旧显示，再等一次').toContain('读取中')
    await wait(QUIET)
    expect(s.reads()).toBe(3)
    expect(s.routes()).not.toContain('读取中')
    expect(s.routes()).toContain('剩')
    await wait(20*QUIET)
    expect(s.reads(),'读到了就不再读').toBe(3)
    expect(s.sent.every(c=>c.kind==='read')).toBe(true)
  })
  it('没有在读的：一次都不多读；离开页面后也不再读',async()=>{
    const calm=await settings(()=>makeView())
    await wait(20*QUIET)
    expect(calm.reads()).toBe(1)
    calm.leave()
    const s=await settings(()=>reading())
    await wait(QUIET)
    expect(s.reads()).toBe(2)
    s.leave()
    await wait(20*QUIET)
    expect(s.reads()).toBe(2)
  })
  it('正在保存就不读；保存前发出的那次读迟到了，盖不住保存的结果',async()=>{
    const late=deferred<View>(),saved=deferred<View>()
    const s=await settings((cmd,nth)=>cmd.kind==='pick'?saved.promise:nth===1?reading():nth===2?late.promise:reading({pick:'go'}))
    await wait(QUIET)
    expect(s.reads()).toBe(2)
    await press(s.pick('go'))
    await wait(20*QUIET)
    expect(s.reads(),'保存期间不读').toBe(2)
    await act(async()=>{saved.resolve(reading({pick:'go'}));await vi.advanceTimersByTimeAsync(0)})
    expect(s.pick('go').getAttribute('aria-pressed')).toBe('true')
    await act(async()=>{late.resolve(makeView({pick:'auto'}));await vi.advanceTimersByTimeAsync(0)})
    expect(s.pick('go').getAttribute('aria-pressed')).toBe('true')
    expect(s.routes()).toContain('读取中')
    await wait(QUIET)
    expect(s.reads(),'存完了，还没读到就接着读').toBe(3)
  })
  it('静静读不清掉报错；自己没读成也不报错，过一会儿再读',async()=>{
    const s=await settings((cmd,nth)=>{
      if(cmd.kind==='pick'||nth===2)throw Object.assign(new Error('x'),{code:'gateway/cancelled'})
      return nth===1?reading():makeView()
    })
    await press(s.pick('go'))
    const says=()=>part(s.box,'settings-feedback')?.textContent
    expect(says()).toBe('未能切换：操作已取消')
    await wait(QUIET)
    expect(s.reads()).toBe(2)
    expect(s.routes()).toContain('读取中')
    expect(part(s.box,'settings-host-error')).toBeNull()
    await wait(QUIET)
    expect(s.reads()).toBe(3)
    expect(s.routes()).not.toContain('读取中')
    expect(says()).toBe('未能切换：操作已取消')
  })
})

// ── E · 关掉官方开关的失败提示 ─────────────────────────────────────────────────────────────────

it('E · 管理页关掉官方开关的失败提示：状态行马上回来，主页也不再挂着；再失败照样说',async()=>{
  const plan=planWithOfficial(false)
  const {d,p}=await open(makeView({endpointPlan:plan,endpoints:statusesOf(plan)}),{handler:async(cmd,cur)=>{
    if(cmd.kind==='setOfficial')throw Object.assign(new Error('x'),{code:'gateway/cancelled'})
    return cur
  }})
  await click(part(p,'endpoints')!)
  const flip=()=>click(p.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"] button[role="switch"]')!)
  await flip()
  expect(part(p,'save-note')!.textContent).toBe('操作已取消')
  expect(part(p,'status')!.hidden).toBe(true)
  await click(p.querySelector<HTMLElement>('[aria-label="关闭提示"]')!)
  expect(part(p,'save-note')).toBeNull()
  expect(part(p,'status')!.hidden).toBe(false)
  await click(part(p,'back')!)
  expect(part(p,'official-error')).toBeNull()
  await click(part(p,'endpoints')!)
  await flip()
  expect(part(p,'save-note')!.textContent).toBe('操作已取消')
  expect(d.sent.filter(c=>c.kind==='setOfficial')).toHaveLength(2)
})

// ── F · 刷新失败，读到新用量就收起 ─────────────────────────────────────────────────────────────

describe('F · 「刷新失败」不一直挂着',()=>{
  const at=(checkedAt:number,over:object={})=>makeView({meters:{go:goUsed(15,30,20,{checkedAt,...over}),ollama:{...ollamaLeft(18.5),checkedAt:T0-5_000}}})
  const broken=(kind:LiveCommand['kind'])=>({handler:async(cmd:LiveCommand,cur:LiveViewExt)=>{
    if(cmd.kind===kind)throw Object.assign(new Error('x'),{code:'gateway/cancelled'})
    return cur
  }})
  it('旧读数、失败前的读数、又没读成的，都不收；失败以后读到的才收',async()=>{
    const {d,p}=await open(at(T0-5_000),broken('refresh')),status=()=>part(p,'status')!.textContent
    await click(part(p,'refresh')!)
    expect(d.sent.at(-1)).toEqual({kind:'read'})
    expect(status()).toBe('刷新失败：操作已取消')
    for(const [i,view] of [at(T0-5_000),at(T0-1_000),at(T0),at(T0+15_000,{readFailed:true})].entries()){
      d.setView(view)
      await poll(T0+(i+1)*6_000)
      expect(status()).toBe('刷新失败：操作已取消')
    }
    d.setView(at(T0+28_000))
    await poll(T0+30_000)
    expect(status()).not.toContain('刷新失败')
    expect(part(p,'refresh')!.getAttribute('aria-label')).toBe('刷新用量')
    expect(d.sent.filter(c=>c.kind==='refresh')).toHaveLength(1)
  })
  it('收起以后再点刷新又失败：照样说',async()=>{
    const {d,p}=await open(at(T0-5_000),broken('refresh'))
    await click(part(p,'refresh')!)
    d.setView(at(T0+5_000))
    await poll(T0+6_000)
    expect(part(p,'status')!.textContent).not.toContain('刷新失败')
    await click(part(p,'refresh')!)
    expect(part(p,'status')!.textContent).toBe('刷新失败：操作已取消')
  })
  it('换线没成的提示不受影响，留到再试',async()=>{
    const {d,p}=await open(at(T0-5_000),broken('pick'))
    await click(p.querySelector<HTMLElement>('[data-sfl-route="go"]')!)
    expect(part(p,'pick-error')!.textContent).toBe('操作已取消')
    d.setView(at(T0+5_000))
    await poll(T0+6_000)
    expect(part(p,'pick-error')!.textContent).toBe('操作已取消')
  })
})

// ── I · 读屏听到的费用 ─────────────────────────────────────────────────────────────────────────

describe('I · 「自动」的读屏说明只说真会用到的线',()=>{
  const heard=async(on:boolean,rows:Rows)=>{
    const plan=planWithOfficial(on),{d,p}=await open(makeView({endpointPlan:plan,endpoints:statusesOf(plan,rows)}))
    const auto=p.querySelector('[data-sfl-route="auto"]')!,listed=p.querySelector('[data-sfl-route="deepseek-api"]')!==null
    const out={text:describedText(auto),listed}
    d.unmount()
    return out
  }
  it('官方没钱、已自动关掉：不说会扣费，也不把官方算进订阅名单',async()=>{
    const {text,listed}=await heard(false,{'deepseek-api-1':{reason:'官方余额不足'}})
    expect(listed,'原因还看得到').toBe(true)
    expect(text).toContain('在 OpenCode Go、Ollama Cloud 里自动选')
    expect(text).not.toMatch(/扣费|官方/)
  })
  it('官方开着：照旧说订阅都不够用才用官方，会扣费',async()=>{
    expect((await heard(true,{})).text).toMatch(/先在 OpenCode Go、Ollama Cloud 里选，都不够用才用 .*官方.*，会扣费/)
  })
})

it('J · 模型菜单里的自定义订阅，名字和输入栏一样；改名跟着变，没读到不写编号',async()=>{
  const route='relay-hub-cn-01',plan=defaultPlan()
  plan.groups.push({id:'relay',route,label:'中转',limit:2})
  plan.endpoints.push({id:'relay-1',route,group:'relay',label:'中转',limit:2,enabled:true,providerRef:route})
  const named=(shortName:string)=>makeView({endpointPlan:plan,pick:route,meters:{[route]:{eligible:true,quotaUnknown:true,checkedAt:T0}},
    channels:[{id:route,name:shortName+'站',shortName,billing:'subscription',quota:'none',enabled:true,limit:2,limitSource:'default',defaultProvider:route}] as never})
  let view=named('某中转')
  const directory=fakeDirectory(true),root=createRoot(host)
  cleanups.push(()=>act(()=>root.unmount()))
  await act(async()=>{
    root.render(<>
      <Dock id="sess-menu" channel={async()=>asLiveView(served(view))} directory={directory} readOnly={false}/>
      <MenuEntry id="sess-menu" directory={directory} readOnly={false} dismiss={()=>{}}/>
    </>)
    await tick()
  })
  const value=()=>part(host,'menu-entry')!.querySelector('.sfl-menu-value')!.textContent
  expect(value()).toBe('某中转')
  expect(part(host,'trigger')!.textContent).toContain('某中转')
  view=named('新名字')
  await poll(T0+20_000)
  expect(value()).toBe('新名字')
  view={...makeView(),pick:'go'}
  await poll(T0+40_000)
  expect(value()).toBe('Go')
})
