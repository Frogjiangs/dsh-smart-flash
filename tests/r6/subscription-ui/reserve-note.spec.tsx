// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {lastSeat} from '../../../subscription/choose.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {capacityOf} from './served.ts'
import {T0,cleanups,click,makeView,mountDock,planWithOfficial,setViewport,statusesOf} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function note(view:LiveViewExt) {
  const dock=await mountDock(container,view)
  await click(dock.trigger())
  const panel=dock.panel()!
  expect(panel).not.toBeNull()
  const el=panel.querySelector('[data-sfl="reserve-note"]')
  expect(dock.sent.every(c=>c.kind==='read'||c.kind==='refresh')).toBe(true)
  return el
}
const current=(on=true)=>makeView({endpointPlan:planWithOfficial(on)})
describe('最后 1 路订阅预留说明（0.5.0 INV-04.2a：末席留位闭合于订阅集内，不再把后台/T3 挤入官方）',()=>{
  it('健康订阅尚有余位时，不再误提示「剩最后 1 席就把后台/T3 推给官方扣费」',async()=>{
    expect(lastSeat(1,5,Infinity)).toBe('none')
    expect(lastSeat(0,5,2)).toBe('paid')
    expect(await note(current())).toBeNull()
  })
  it('两路已用一路时仍闭合于订阅内，不提示后台走官方',async()=>{
    const plan=planWithOfficial(true)
    const endpoints=statusesOf(plan,{'go-1':{inFlight:1,groupInFlight:1},'ollama-1':{state:'cooldown'}})
    const view=makeView({endpointPlan:plan,endpoints})
    expect(capacityOf(view).routes.go).toMatchObject({effectiveLimit:2,inFlight:1})
    expect(lastSeat(1,2,Infinity)).toBe('none')
    expect(await note(view)).toBeNull()
  })
  it('官方关时隐藏',async()=>expect(await note(current(false))).toBeNull())
  it.each([['官方',['deepseek-api-1']],['订阅',['go-1','ollama-1']]] as const)('%s 未接入时隐藏',async(_,ids)=>{
    const plan=planWithOfficial(true)
    const endpoints=statusesOf(plan,Object.fromEntries(ids.map(id=>[id,{state:'cooldown',checkState:'fail',reason:'PROVIDER_NOT_CONFIGURED'}])))
    expect(await note(makeView({endpointPlan:plan,endpoints}))).toBeNull()
  })
  it('只剩一路总订阅容量时不预留',async()=>{
    const plan=planWithOfficial(true)
    const endpoints=statusesOf(plan,{'go-1':{limit:1,groupLimit:1},'ollama-1':{state:'cooldown'}})
    expect(await note(makeView({endpointPlan:plan,endpoints}))).toBeNull()
  })
  // 四路已占，剩一路订阅：0.5.0 INV-04.2a 下无论总上限 5 还是 6，存在健康订阅空席时均闭合于订阅集内，绝不推后台去官方。
  it.each([5,6] as const)('五路订阅，总上限 %i 时剩 1 席订阅均不把后台推给官方',async userTotalLimit=>{
    const plan=planWithOfficial(true)
    const endpoints=statusesOf(plan,{'go-1':{state:'full',inFlight:2,groupInFlight:2},'ollama-1':{inFlight:2,groupInFlight:2}})
    const capacity={totalLimit:12,totalInFlight:4,totalEffectiveLimit:userTotalLimit,userTotalLimit}
    const view=makeView({endpointPlan:plan,endpoints,capacity})
    expect(capacityOf(view).userTotalLimit).toBe(userTotalLimit)
    expect(lastSeat(1,Math.min(userTotalLimit,5),userTotalLimit-5+1)).toBe('none')
    expect(await note(view)).toBeNull()
  })
})
