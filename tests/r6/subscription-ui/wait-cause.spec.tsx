// @vitest-environment jsdom
/**
 * 0.4.27 · 排队时说对在等什么（真实 Dock/面板，纯内存视图，不触网）：
 * - 线路自己的原因是「刚出错」时写线路故障，「被限流」时写限流，几种原因混在一起就分别列出。
 * - 等原账号时一句话说清等到几点、之后会怎样，面板和小条的读屏句一样；没有这回事就不写。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,clock,recoverTime,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,goUsed,makeView,mountDock,plan3,setViewport,statusesOf} from './fixture.tsx'
import {formatWaitingText,isWaitingFault} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const KEY_BAD='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
/** waitView 里每条在歇的线都在 30 秒后恢复。 */
const BACK='（'+recoverTime(T0+30_000,T0)+'，已等 10 秒）'
const HEAD='正在排队，不用重发。',TODO='。不想等可点「停止生成」'
/** 3 个 Go 号、2 个 Ollama 号；写了原因的在歇，其余停用。 */
function waitView(reasons:Record<string,string>,route:string|undefined,over:Partial<LiveViewExt>={},detail?:unknown):LiveViewExt {
  const base=plan3()
  const plan={...base,endpoints:base.endpoints.map(e=>({...e,enabled:e.id in reasons}))}
  return asLiveView(makeView({
    endpointPlan:plan,
    endpoints:statusesOf(plan,Object.fromEntries(Object.entries(reasons).map(([id,reason])=>
      [id,{state:'cooldown',checkState:reason===KEY_BAD?'fail':'cooldown',reason,...reason===KEY_BAD?{}:{retryAtMs:T0+30_000}}]))),
    projection:{waiting:{reason:'rate_limited',...route?{route}:{},since:T0-10_000,until:T0+110_000},...detail===undefined?{}:{waitDetail:detail}} as never,
    ...over,
  }))
}
const say=(v:LiveViewExt)=>formatWaitingText(v.projection!.waiting!,v.projection!.waitDetail,v,T0)
const fault=(v:LiveViewExt)=>isWaitingFault(v.projection!.waiting!,v)

describe('排队时说对原因',()=>{
  it('503、连不上或断流后在歇，写线路故障，不写限流',async()=>{
    const v=waitView({'go-a1':'刚出错'},'go')
    expect(fault(v)).toBe(true)
    expect(say(v)).toBe(HEAD+'OpenCode Go 线路故障'+BACK+TODO)
    const d=await mountDock(container,v)
    expect(d.trigger().textContent).toContain('线路故障')
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="waiting"]')!.textContent).toBe(say(v))
  })

  it('真的被限流仍写限流，额度查询服务自己报 503 也不改成线路故障',()=>{
    const v=waitView({'go-a1':'被限流'},'go',{meters:{go:{...goUsed(1,2,3),eligible:false,reason:'SERVICE_HTTP_503'}}})
    expect(fault(v)).toBe(false)
    expect(say(v)).toBe(HEAD+'OpenCode Go 限流中'+BACK+TODO)
  })

  it.each<[string,Record<string,string>,string|undefined,string]>([
    ['同一条线两个账号',{'go-a1':'被限流','go-b1':'刚出错'},'go','OpenCode Go 暂时用不了：限流中、线路故障'],
    ['两条线各有原因',{'go-a1':'刚出错','ol-11':'被限流'},undefined,'订阅暂时用不了：限流中、线路故障'],
    ['故障加额度用完',{'go-a1':'刚出错','ol-11':'额度用完'},undefined,'订阅暂时用不了：线路故障、额度用完'],
  ])('%s：不归给其中一种',(_name,reasons,route,head)=>{
    const v=waitView(reasons,route)
    expect(fault(v)).toBe(false)
    expect(say(v)).toBe(HEAD+head+BACK+TODO)
  })

  it('只有余额不足：照实说，不许诺恢复时刻（要充值，不是等得来的）',()=>{
    const v=waitView({'go-a1':'余额不足'},'go')
    expect(fault(v)).toBe(false)
    expect(say(v)).toBe(HEAD+'OpenCode Go 余额不足（已等 10 秒）'+TODO)
  })

  it('密钥失效的账号要人处理，不是在等它，不影响原因',()=>{
    expect(say(waitView({'go-a1':KEY_BAD,'go-b1':'刚出错'},'go'))).toContain('OpenCode Go 线路故障')
    expect(say(waitView({'go-a1':KEY_BAD,'go-b1':'被限流'},'go'))).toContain('OpenCode Go 限流中')
  })

  it('两条线都出错仍是线路故障',()=>{
    expect(say(waitView({'go-a1':'刚出错','ol-11':'刚出错'},undefined))).toContain('。订阅线路故障')
  })
})

describe('等原账号：等到几点，之后会怎样',()=>{
  const at=(detail:object,now=T0)=>{
    const v=waitView({'go-a1':'被限流'},'go',{projection:{waiting:{reason:'capacity',route:'go',since:T0-15_000},waitDetail:{position:2,ahead:1,...detail}} as never})
    return {v,text:formatWaitingText(v.projection!.waiting!,v.projection!.waitDetail,v,now)}
  }
  const by=T0+100_000,home={waitsFor:{endpointId:'go-a1',until:by}}
  it.each([
    ['别的订阅能接手',home,`到 ${clock(by,true)} 还没空位，就换有空位的订阅`],
    ['官方也能接手',{...home,paysFrom:by},`可能扣费：到 ${clock(by,true)} 还没空位，就换有空位的订阅，都没有就用官方余额`],
    ['只有官方能接手',{paysFrom:by},`可能扣费：到 ${clock(by,true)} 还没空位，就用官方余额`],
  ])('%s：面板和小条读屏句一致',async(_name,detail,then)=>{
    const {v,text}=at(detail)
    expect(text).toMatch(new RegExp(`（排第 2 位，已等 15 秒）。${then}$`))
    const d=await mountDock(container,v)
    expect(d.trigger().getAttribute('aria-label')).toContain(text)
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="waiting"]')!.textContent).toBe(text)
  })
  it('过了那个时刻、没有这回事：都不写',()=>{
    for(const {text} of [at({...home,paysFrom:by},by),at({})])
      expect(text).not.toMatch(/还没空位|就换|就用|官方|留给你|扣费/)
  })
  it('已过两分钟或无原账号且官方也在等：面板、读屏和小条一致写明官方余额和会扣费',async()=>{
    const v=waitView({'go-a1':'被限流'},undefined,{projection:{waiting:{reason:'capacity',since:T0-125_000},waitDetail:{position:1,ahead:0,paysFrom:0}} as never})
    const text=formatWaitingText(v.projection!.waiting!,v.projection!.waitDetail,v,T0)
    expect(text).toBe(HEAD+'订阅都满了（排第 1 位，已等 2 分钟 5 秒）。可能扣费：官方余额先有空位就用它')
    const d=await mountDock(container,v)
    expect(d.trigger().getAttribute('aria-label')).toContain(text)
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="waiting"]')!.textContent).toBe(text)
    expect(d.panel()!.querySelector('[data-sfl="waiting-live"]')!.textContent).toBe(HEAD+'订阅都满了。可能扣费：官方余额先有空位就用它')
  })
  it('最后一个名额留给用户的对话：照实说，不说在等账号空出来',()=>{
    expect(at({reserved:true,paysFrom:by}).text).toBe(HEAD+`最后 1 个订阅名额留给你的对话（排第 2 位，已等 15 秒）。可能扣费：到 ${clock(by,true)} 还没空位，就用官方余额`)
  })

  it('只有手选了一条、另一条空着，才说可以换线路',()=>{
    const v=waitView({'go-a1':'刚出错'},'go')
    const free={...v,endpoints:v.endpoints.map(e=>e.route==='ollama'?{...e,state:'ready' as const}:e)}
    expect(say({...free,pick:'go'})).toMatch(/。不想等可换线路，或点「停止生成」$/)
    expect(say({...v,pick:'go'})).toMatch(/。不想等可点「停止生成」$/)
    expect(say(v)).toMatch(/。不想等可点「停止生成」$/)
  })
})
