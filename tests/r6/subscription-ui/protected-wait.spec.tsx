// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,formatWaitingText} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,setViewport,statusesOf} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let host:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  host=document.createElement('div')
  document.body.append(host)
  setViewport(360,780)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
const quota={reason:'quota_reset',since:T0-15_000,until:T0+3*3_600_000}
const busy={reason:'capacity',route:'go',since:T0-15_000,until:T0+3*3_600_000}
/** 官方开着。`spent`：订阅全用完；不然是好着、只是满着。 */
const view=(spent:boolean,waiting:object,waitDetail:object,over:object={})=>{
  const plan=planWithOfficial(true)
  return asLiveView(served(makeView({endpointPlan:plan,endpoints:statusesOf(plan,spent?{}:{'go-1':{state:'full',inFlight:9},'ollama-1':{state:'full',inFlight:9}}),
    meters:{go:goUsed(spent?100:10,30,30),ollama:ollamaLeft(spent?0:40),'deepseek-api':{eligible:true,quotaUnknown:true,balanceCny:8,checkedAt:T0-5_000}},
    projection:{waiting,waitDetail,...over} as never})))
}

describe('官方开着时，等待中的费用提示',()=>{
  it('在等原账号：还没花钱，不亮官方标志，也不说下一句会扣费；几点起可能扣费只写在等待那一句里',async()=>{
    const v=view(false,busy,{position:1,ahead:0,waitsFor:{endpointId:'go-1',until:T0+100_000},paysFrom:T0+100_000})
    const d=await mountDock(host,v)
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')).toBeNull()
    await click(d.trigger())
    const box=d.panel()!,line=box.querySelector('[data-sfl="waiting"]')!.textContent!
    expect(line).toBe(formatWaitingText(v.projection!.waiting!,v.projection!.waitDetail,v,T0))
    expect(line).toMatch(/。可能扣费：到 \d\d:\d\d:\d\d 还没空位，就换有空位的订阅，都没有就用官方余额$/)
    expect(box.textContent).not.toContain('下一条会用')
    // 线路说明里一次“会扣费”，等待那一句里一次“可能扣费”。
    for(const cost of ['会扣费','可能扣费'])expect(box.querySelector('[data-sfl="pick-section"]')!.textContent!.split(cost)).toHaveLength(2)
    expect(d.trigger().getAttribute('aria-label')).toContain(line)
    expect(d.trigger().getAttribute('aria-label')).not.toMatch(/下次用 自动（/)
    // 面板里「自动」那格和下面那句说的是同一回事：可能扣费，不是一定。
    expect(box.querySelector('[data-sfl-route="auto"]')!.getAttribute('aria-label')).toBe('自动：可能用官方余额扣费')
  })
  it('订阅都用完了：下一句会扣费，标志和提示都在',async()=>{
    const d=await mountDock(host,view(true,quota,{}))
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')).toBeTruthy()
    expect(d.trigger().getAttribute('aria-label')).toContain('下次用 自动（可能用官方余额扣费）')
    await click(d.trigger())
    expect(d.panel()!.textContent).toContain('下一条会用官方余额，会扣费')
  })
  it('真正在用官方：标志在，残留的等待说明不显示',async()=>{
    const d=await mountDock(host,view(true,quota,{paysFrom:T0+100_000},
      {active:{route:'deepseek-api',endpointId:'deepseek-api-1',model:'flash',provider:'deepseek',admittedAt:T0-1_000}}))
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')).toBeTruthy()
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="waiting"]')).toBeNull()
  })
})
