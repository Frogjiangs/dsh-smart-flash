// @vitest-environment jsdom
/** 0.3.10 · 面板状态和实际记录/冷却原因一致：空会话只做中性说明；线路详情不把用完和限流都算成限流。
 * 只用内存 LiveView 和现有假宿主，不启动产品、不联网。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {recoverTime} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,defaultPlan,iso,makeView,mountDock,setViewport,statusesOf,visibleText} from './fixture.tsx'

const HOUR=3_600_000
let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('0.3.10 · 面板与实际状态一致',()=>{
  it('no visible records: no claim that the session never sent, still a neutral record hint',async()=>{
    const d=await mountDock(container,makeView({receipts:[]}))
    await click(d.trigger())
    const facts=d.panel()!.querySelector('[data-sfl="session-facts"]')!
    const text=visibleText(facts)
    // 不再断言用户没发过消息（允许中性地说当前没有可显示的记录）。
    expect(text).not.toMatch(/(?:还没有?|没|未)发过?消息/)
    // 仍有关于请求记录的中性提示，不是直接删空。
    expect(text).toMatch(/可显示|可展示|暂无|没有.*(?:记录|请求)/)
  })

  it('two real cooldowns (exhausted + rate-limited) are not summarized as 2 rate-limited; recovery and in-flight/max stay',async()=>{
    const plan=defaultPlan()
    const view=makeView({
      endpointPlan:plan,
      endpoints:statusesOf(plan,{
        'go-1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+30*60_000,reason:'额度用完'},
        'ollama-1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+5*60_000,reason:'被限流'},
      }),
      meters:{
        go:{
          eligible:false,checkedAt:T0-5_000,reason:'套餐额度已用完',
          windows:[
            {key:'rolling',percent:100,resetsAt:iso(T0+30*60_000),status:'ok'},
            {key:'weekly',percent:45,resetsAt:iso(T0+48*HOUR),status:'ok'},
            {key:'monthly',percent:20,resetsAt:iso(T0+240*HOUR),status:'ok'},
          ],
        },
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:18.5,allowanceUsd:20},
      },
    })
    const d=await mountDock(container,view)
    await click(d.trigger())
    const p=d.panel()!
    const summary=p.querySelector('[data-sfl="topology-details"] > summary')!.textContent??''
    // 0.5.0 INV-11.3：1 个用完 + 1 个限流时，真实可用分母剔除死账号，诚实显示「在跑 0 / 最多 0」。
    expect(summary).toMatch(/在跑\s*0\s*[/／]\s*最多\s*0\b/)
    // 不能把 2 个实际冷却一概写成 2 个限流中；用完与限流/中性待恢复要分开。
    expect(summary).not.toMatch(/2\s*个\s*限流中/)
    expect(summary).toMatch(/用完/)
    expect(summary).toMatch(/限流|待恢复/)

    // 详情行按已有确证区分，并保留各自的真实恢复时间。
    const exhausted=p.querySelector('[data-sfl-endpoint="go-1"]')!.textContent??''
    const limited=p.querySelector('[data-sfl-endpoint="ollama-1"]')!.textContent??''
    expect(exhausted).toContain(recoverTime(T0+30*60_000,T0)!)
    expect(exhausted).toMatch(/用完/)
    expect(exhausted).not.toContain('限流中')
    expect(limited).toContain(recoverTime(T0+5*60_000,T0)!)
    expect(limited).toMatch(/限流/)
  })
})
