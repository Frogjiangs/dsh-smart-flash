// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {usePlanNow} from '../../../subscription/client-plan-guide.tsx'
import {useLive} from '../../../subscription/client-live.tsx'
import {statusHealth} from '../../../subscription/client-health.ts'
import {SettingsInfo,type SettingsHub} from '../../../subscription/client-settings.tsx'
import {statusOf} from '../../../subscription/line-health-helpers.ts'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const start=Date.parse('2027-01-05T00:20:01Z'), shifted=Date.parse('2027-01-05T01:37:42Z')
const minute=(ms:number)=>Math.floor(ms/60_000)
let box:HTMLDivElement,root:Root
beforeEach(()=>{
  box=document.createElement('div')
  root=createRoot(box)
  vi.useFakeTimers()
  vi.setSystemTime(start)
})
afterEach(()=>{
  act(()=>root.unmount())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('one local timer serves several open cards and does not render them every second',()=>{
  const renders=vi.fn()
  function Card(){
    const time=usePlanNow()
    renders()
    return <span>{minute(time)}</span>
  }
  const initial=vi.getTimerCount()
  act(()=>root.render(<><Card/><Card/><Card/></>))
  expect(vi.getTimerCount()-initial).toBe(1)
  const before=renders.mock.calls.length
  act(()=>vi.advanceTimersByTime(20_000))
  expect(renders).toHaveBeenCalledTimes(before)
  vi.setSystemTime(shifted)
  act(()=>vi.advanceTimersByTime(1_000))
  expect([...box.children].map(c=>Number(c.textContent))).toEqual(Array(3).fill(minute(shifted)))
  act(()=>root.render(null))
  expect(vi.getTimerCount()).toBe(initial)
})

it('keeps no timer in a hidden dialog and catches up on return',()=>{
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(false)
  function Card(){return <span>{minute(usePlanNow())}</span>}
  act(()=>root.render(<Card/>))
  hidden.mockReturnValue(true)
  act(()=>{document.dispatchEvent(new Event('visibilitychange'))})
  expect(vi.getTimerCount()).toBe(0)
  vi.setSystemTime(shifted)
  hidden.mockReturnValue(false)
  act(()=>{document.dispatchEvent(new Event('visibilitychange'))})
  expect(Number(box.textContent)).toBe(minute(shifted))
})

it.each([
  {name:'forward',from:start,to:shifted,reads:2},
  {name:'backward',from:shifted,to:start,reads:2},
  {name:'unchanged tariff',from:start,to:start+60_000,reads:1},
])('checks a silent clock change without a focus event ($name)',async({from,to,reads})=>{
  vi.setSystemTime(from)
  const sent:string[]=[]
  const channel=async(c:LiveCommand)=>{
    sent.push(c.kind)
    return served(makeView(),Date.now())
  }
  function Observer(){useLive(channel,{open:true,selected:true});return null}
  await act(async()=>{root.render(<Observer/>);await vi.advanceTimersByTimeAsync(0)})
  expect(sent).toEqual(['read'])
  vi.setSystemTime(to)
  await act(async()=>{await vi.advanceTimersByTimeAsync(1_000)})
  expect(sent).toEqual(Array(reads).fill('read'))
  await act(async()=>{await vi.advanceTimersByTimeAsync(2_999)})
  expect(sent).toHaveLength(reads)
})

it('marks stale or unread endpoints as rereading while keeping first-read and ok semantics separate',()=>{
  const reading=Promise.resolve(undefined)
  const base={busy:0,limit:2,on:true,metered:true,reading}
  const stale=statusOf({...base,meter:{eligible:true,checkedAt:start-180_000}},start)
  expect(stale).toEqual({kind:'stale',rereading:true})
  expect(statusHealth(stale,start)).toMatchObject({code:'unread',word:'待更新'})
  expect(statusOf({...base,meter:{eligible:false,checkedAt:start-5_000,readFailed:true}},start)).toEqual({kind:'unread',rereading:true})
  expect(statusOf({...base,meter:{eligible:true,checkedAt:start-5_000}},start)).toEqual({kind:'ok'})
  expect(statusOf({...base,meter:undefined},start)).toEqual({kind:'stale',reading:true})
  expect(statusOf({...base,meter:{eligible:false,checkedAt:start-5_000},spent:{look:start+60_000}},start)).toEqual({kind:'quota'})
})

it('polls the panel every second while an endpoint is rereading and slows back down once fresh',async()=>{
  let reads=0
  const channel=async(c:LiveCommand)=>{
    expect(c.kind).toBe('read')
    reads++
    const view=served(makeView(),Date.now())
    if(reads===1)view.endpoints[0]!.status={kind:'stale',rereading:true}
    return view
  }
  function Observer(){useLive(channel,{open:true,selected:true});return null}
  await act(async()=>{root.render(<Observer/>);await vi.advanceTimersByTimeAsync(0)})
  expect(reads).toBe(1)
  await act(async()=>{await vi.advanceTimersByTimeAsync(1_000)})
  expect(reads).toBe(2)
  await act(async()=>{await vi.advanceTimersByTimeAsync(3_000)})
  expect(reads).toBe(2)
  await act(async()=>{await vi.advanceTimersByTimeAsync(2_000)})
  expect(reads).toBe(3)
})

it('quietly re-reads settings while an endpoint is rereading and stops once fresh',async()=>{
  let reads=0
  const hub:SettingsHub={
    currentDock:()=>undefined,
    subscribe:()=>()=>{},
    registerDock:()=>()=>{},
    call:async(_sid,c)=>{
      expect(c.kind).toBe('read')
      reads++
      const view=served(makeView(),Date.now())
      if(reads===1)view.endpoints[0]!.status={kind:'stale',rereading:true}
      return view
    },
  }
  await act(async()=>{root.render(<SettingsInfo hub={hub}/>);await vi.advanceTimersByTimeAsync(0)})
  expect(reads).toBe(1)
  await act(async()=>{await vi.advanceTimersByTimeAsync(1_500)})
  expect(reads).toBe(2)
  await act(async()=>{await vi.advanceTimersByTimeAsync(4_500)})
  expect(reads).toBe(2)
})
