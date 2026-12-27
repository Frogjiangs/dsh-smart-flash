// @vitest-environment jsdom
/** C08 × N13 · a line with no quota says so from its first frame; a connected-but-off candidate is not counted
 * as 默认未启用. The caption and the candidate's second line are P02's wording pass. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {statusOf} from '../../../subscription/lines.ts'
import {diagnoseRouteMeter} from '../subscription-ui/served.ts'
import {T0,cleanups,click,defaultPlan,makeView,mountDock,setViewport,statusesOf} from '../subscription-ui/fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
type Discovered=NonNullable<LiveViewExt['discovered']>[number]
const paid=(over:Partial<Discovered>):Discovered=>({providerId:'openrouter',name:'OpenRouter',route:'openrouter',billing:'payg',
  quota:'none',status:'opt-in-required',billingNotice:'会按量扣费',reason:'默认不启用，需手动勾选才参与',limit:1,limitSource:'default',
  bound:false,enabled:false,...over} as Discovered)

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


describe('按量线路刚勾选',()=>{
  it('says 按实际返回 from the first frame instead of 未读取',()=>{
    const base=defaultPlan()
    const plan={...base,groups:[...base.groups,{id:'or-main',route:'openrouter',label:'OpenRouter',limit:1}],
      endpoints:[...base.endpoints,{id:'or-1',label:'OpenRouter',route:'openrouter',group:'or-main',limit:1,enabled:true,providerRef:'openrouter'}]}
    // The Host lists the line and its channel in the same first view; no reading exists yet.
    const v=makeView({discovered:[paid({bound:true,enabled:true})],endpointPlan:plan,endpoints:statusesOf(plan),
      channels:[{id:'openrouter',name:'OpenRouter',shortName:'OpenRouter',billing:'payg',quota:'none',enabled:true,autoEnrolled:false,limit:1,limitSource:'default'}]})
    v.endpoints=v.endpoints.map(e=>e.id==='or-1'?{...e,status:statusOf({on:true,busy:0,limit:1,metered:false},T0)}:e)
    const d=diagnoseRouteMeter(v,'openrouter',T0)
    expect(d.quotaUnknown).toBe(true)
    expect(d.tag).toBe('可用 · 查不到额度')
  })
})

describe('主面板',()=>{
  it('does not count a connected-but-off candidate as 默认未启用',async()=>{
    const d=await mountDock(container,makeView({discovered:[paid({bound:true,enabled:false}),paid({providerId:'sf',name:'硅基流动',route:'sf',bound:true,enabled:true})]}))
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="discovered-hint"]')).toBeNull()
  })
})
