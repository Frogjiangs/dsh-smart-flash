// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,expect,it,vi} from 'vitest'
import {PlanGuideDetails,PlanSummary} from '../../../subscription/client-plan-guide.tsx'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'
import {planTime,peakIsEstimate} from '../../../subscription/plan-time.ts'
import {doubleNow} from '../../../subscription/double-hours.ts'
import {allowanceEstimate} from '../../../subscription/receipt-allowance.ts'

const route='tencent-tokenhub-personal',model='deepseek-v4.1-flash-1214'
const holiday=Date.parse('2027-01-01T02:00Z')
const normal=Date.parse('2027-01-04T02:00Z')
const receipt=(at:number,endedAt=at+1000)=>allowanceEstimate({
  route,model,state:'ok',at,endedAt,input:100,output:50,cacheRead:30,
},'zh')
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();resetLocaleForTests()})

it('keeps avoiding possible peak time without quoting an unverified holiday rate',()=>{
  for(const instant of [holiday,Date.parse('2027-02-09T02:00Z')]){
    expect(doubleNow(route,instant,model)).toBe(true)
    expect(peakIsEstimate(route,instant,model)).toBe(true)
    expect(planTime(route,instant,model)).toBeUndefined()
    expect(receipt(instant)?.basis).toMatch(/不足|未核实/)
    expect(receipt(instant)?.summary).not.toMatch(/×2|2×/)
  }
  const justBefore=Date.parse('2027-01-01T00:59:59Z')
  expect(planTime(route,justBefore,model)).toEqual({busy:false,multiplier:1,zone:'Asia/Shanghai'})
  expect(receipt(justBefore,holiday)?.summary).not.toMatch(/×[12]|[12]×/)
  expect(peakIsEstimate(route,normal,model)).toBe(false)
  expect(receipt(normal)?.summary).toMatch(/×2|2×/)
  expect(planTime(route,holiday,'glm-5.4')?.multiplier).toBe(1)
  expect(planTime('go',holiday)?.multiplier).toBe(2)
  expect(planTime('qwen-token-plan-individual-cn',holiday)?.multiplier).toBe(1)
})

it.each(['zh','en'] as const)('distinguishes unconfirmed holidays from the usual timetable (%s)',lang=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.useFakeTimers()
  vi.setSystemTime(holiday)
  setLocale(lang)
  const el=document.createElement('div'),root=createRoot(el)
  try{
    act(()=>root.render(<><PlanSummary route={route} model={model}/><PlanGuideDetails route={route} model={model} embedded/></>))
    const text=(what:string)=>el.querySelector('[data-sfl="'+what+'"]')?.textContent
    expect(text('plan-hours')).toMatch(lang==='zh'?/节假日.*待核实/:/holidays?.*unconfirmed/i)
    expect(text('plan-hours')).not.toMatch(/照常|also applies on holidays/)
    expect(text('plan-time')).toMatch(lang==='zh'?/未核实当前时段/:/No confirmed multiplier/)
    expect(text('plan-time')).not.toMatch(/恢复平时|peak ends/i)
    act(()=>{vi.setSystemTime(normal);window.dispatchEvent(new Event('focus'))})
    expect(text('plan-time')).toMatch(lang==='zh'?/高峰.*额度 ×2/:/Peak.*Quota ×2/)
  }finally{act(()=>root.unmount())}
})
