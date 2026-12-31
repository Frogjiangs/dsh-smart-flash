// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {ReceiptList,receiptSets} from '../../../subscription/client-receipts.tsx'
import {sessionFacts,type LiveReceiptExt} from '../../../subscription/client-live.tsx'
import {makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const when=Date.parse('2026-12-29T00:59:59Z')
const row=(i:number,changes:Partial<LiveReceiptExt>={}):LiveReceiptExt=>({
  state:'ok',endpointId:'go',label:'Demo',provider:'opencode-go',route:'go',model:'deepseek-v4.1-flash',
  input:1_000_000,output:50_000,cacheRead:800_000,at:when-2000-i,endedAt:when-100-i,...changes,
})
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.useFakeTimers()
  vi.setSystemTime(when)
  el=document.createElement('div');document.body.append(el);root=createRoot(el)
})
afterEach(()=>{
  act(()=>root.unmount());el.remove();resetLocaleForTests();vi.useRealTimers()
})
const box=()=>el.querySelector<HTMLElement>('[data-sfl="allowance-capacity"]')
const info=()=>el.querySelector<HTMLDetailsElement>('[data-sfl="session-metrics"]')!
function render(receipts:LiveReceiptExt[],lang:'en'|'zh'='zh'){
  const view=served(makeView({receipts}),when)
  act(()=>{setLocale(lang);root.render(<ReceiptList view={view} sets={receiptSets(view)} facts={sessionFacts(view)}
    jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/>)})
}

async function show(receipts:LiveReceiptExt[],lang:'en'|'zh'='zh'){
  render(receipts,lang)
  expect(info().open).toBe(false)
  expect(box()).toBeNull()
  act(()=>info().querySelector('summary')!.click())
  await act(async()=>vi.advanceTimersByTimeAsync(2))
  expect(info().open).toBe(true)
}
function type(v:string){
  const input=box()!.querySelector('input')!
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,v)
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  return input
}
it('estimates totals for the entered plan allowance, with Chinese units, and never treats it as a purchase',async()=>{
  await show([row(1),row(2),row(3,{usageUncertain:true}),row(4,{auxiliary:true})])
  expect(box()?.textContent).toContain('套餐额度')
  expect(box()?.textContent).toContain('2/3')
  expect(box()?.textContent).toContain('210万')
  expect(box()?.textContent).toContain('未计入')
  expect(box()?.textContent).toContain('当前闲时')
  expect(box()?.textContent).toContain('1680万')
  expect(box()?.textContent).toContain('841万')
  expect(box()?.textContent).toContain('2026-12-15')
  const input=type('100')
  expect(input.closest('label')?.textContent).toContain('US$')
  expect(box()?.textContent).toContain('16.8亿')
  expect(box()?.textContent).toContain('8.41亿')
  expect(box()?.textContent).toContain('实付')
  expect(box()?.querySelector('a,button,form')).toBeNull()
})
it('includes the uncached first request in both periods and labels the assumption next to the result',async()=>{
  const cold={input:500_000,output:1_000,cacheRead:undefined}
  const hot={...cold,cacheRead:499_000}
  await show([row(1,cold),row(2,hot),row(3,hot),row(4,{...cold,auxiliary:true})])
  type('60')
  const text=box()?.textContent
  expect(text).toContain('3/3')
  expect(text).toContain('11.3亿')
  expect(text).toContain('5.63亿')
  expect(text).toMatch(/1 条.*按未命中/)
  expect(text).toContain('标题和摘要')
  expect(text).not.toContain('用量不全')
})
it('uses only the latest 30 cold requests, with no cache reads invented',async()=>{
  const recent=Array.from({length:30},(_,i)=>row(i,{input:500_000,output:1_000,cacheRead:undefined}))
  await show([...recent,row(30)],'en')
  expect(box()?.textContent).toContain('30/30')
  expect(box()?.textContent).toContain('6.63M')
  expect(box()?.textContent).toMatch(/no cache hits for 30 requests/i)
  expect(box()?.textContent).toContain('titles and summaries')
  expect(box()?.textContent).not.toMatch(/[\u4e00-\u9fff]/)
})
it.each(['zh','en'] as const)('lets the user include matching background usage locally in %s',async lang=>{
  const hot={input:500_000,output:1_000,cacheRead:499_000}
  const cold={...hot,auxiliary:true,cacheRead:undefined}
  await show([row(1,hot),row(2,hot),row(3,cold),row(4,{...cold,model:'other'})],lang)
  const title=info().querySelector('summary')!.textContent
  const amount=type('60')
  const result=()=>box()?.querySelector('output')?.textContent
  const checkbox=box()?.querySelector<HTMLInputElement>('input[type="checkbox"]')
  expect(checkbox?.checked).toBe(false)
  expect(checkbox?.labels?.[0]?.textContent).toMatch(/标题和摘要|titles and summaries/)
  expect(result()).toContain('2/2')
  expect(result()).toContain(lang==='zh'?'134亿':'13.4B')
  act(()=>checkbox!.click())
  expect(result()).toContain('3/3')
  expect(result()).toContain(lang==='zh'?'11.3亿':'1.13B')
  expect(result()).toContain(lang==='zh'?'5.63亿':'563M')
  expect(result()).toMatch(/1 条辅助请求|1 auxiliary request/)
  expect(box()?.textContent).not.toMatch(/未计入标题和摘要|excluding titles and summaries/)
  expect(info().querySelector('summary')?.textContent).toBe(title)
  act(()=>checkbox!.click())
  expect(result()).toContain('2/2')
  expect(amount.value).toBe('60')
  expect(result()).not.toMatch(/1 条辅助请求|1 auxiliary request/)
  if(lang==='en')expect(box()?.textContent).not.toMatch(/[\u4e00-\u9fff]/)
})
it('does not offer a comparison for other models, unpaid failures or missing usage',async()=>{
  await show([row(1),row(2),row(3,{auxiliary:true,model:'other'}),row(4,{auxiliary:true,state:'failed'}),
    row(5,{auxiliary:true,input:undefined})])
  expect(box()?.querySelector('input[type="checkbox"]')).toBeNull()
  expect(box()?.textContent).toContain('2/2')
})
it('updates the current window across an idle boundary and on wake without resetting the amount',async()=>{
  await show([row(1),row(2)],'en')
  expect(box()?.textContent).toContain('Off-peak now')
  type('100')
  await act(async()=>vi.advanceTimersByTimeAsync(1000))
  expect(box()?.textContent).toContain('Peak now')
  expect(box()?.textContent).toContain('1.68B')
  expect(box()?.textContent).toContain('841M')
  expect(box()?.textContent).not.toMatch(/[\u4e00-\u9fff]/)
  vi.setSystemTime(when+4*3_600_000)
  act(()=>{window.dispatchEvent(new Event('focus'))})
  expect(box()?.textContent).toContain('Off-peak now')
  expect(box()?.querySelector('input')?.value).toBe('100')
  vi.setSystemTime(Date.parse('2027-04-01T00:00:00Z'))
  act(()=>{window.dispatchEvent(new Event('pageshow'))})
  expect(box()).toBeNull()
})
for(const lang of ['zh','en'] as const)it(lang+' · names expired plans and keeps the draft while suppressing stale totals',async()=>{
  const second={route:'ollama',model:'deepseek-v4.1-flash:1214',endpointId:'ollama',provider:'ollama-cloud'}
  await show([row(1),row(2),row(3,second),row(4,second)],lang)
  type('60')
  const notice=()=>el.querySelector('[data-sfl="allowance-expired"]')?.textContent??''
  expect(notice()).toBe('')
  vi.setSystemTime('2027-03-15T00:00:00Z')
  act(()=>{window.dispatchEvent(new Event('focus'))})
  expect(notice()).toContain('OpenCode Go')
  expect(notice()).not.toContain('Ollama')
  expect(box()?.querySelector('output')?.textContent).not.toContain('OpenCode Go')
  expect(box()?.querySelector('output')?.textContent).toContain('Ollama Cloud')
  vi.setSystemTime('2027-03-28T00:00:00Z')
  act(()=>{window.dispatchEvent(new Event('pageshow'))})
  expect(box()).toBeNull()
  expect(notice()).toMatch(lang==='zh'?/过期/:/outdated|expired/i)
  expect(notice()).toContain('OpenCode Go')
  expect(notice()).toContain('Ollama Cloud')
  vi.setSystemTime('2026-12-30T00:00:00Z')
  act(()=>{window.dispatchEvent(new Event('focus'))})
  expect(notice()).toBe('')
  expect(box()?.querySelector('input')?.value).toBe('60')
})

it('suppresses the previous result while the allowance is invalid and accepts exact cents',async()=>{
  await show([row(1),row(2)],'en')
  for(const text of ['', '-1','0','0.001','1e2','NaN','Infinity','9x','4..2']){
    expect(type(text).getAttribute('aria-invalid')).toBe('true')
    expect(box()?.textContent).not.toContain('16.8M')
    expect(box()?.querySelector('output')).toBeNull()
  }
  expect(type('0.50').getAttribute('aria-invalid')).not.toBe('true')
  expect(box()?.textContent).toContain('8.41M')
})
it('drops a previous conversation’s input and clock when its summary disappears',async()=>{
  await show([row(1),row(2)])
  type('85')
  render([])
  expect(info()).toBeNull()
  render([row(7),row(8)])
  expect(info().open).toBe(false)
  expect(box()).toBeNull()
  act(()=>info().querySelector('summary')!.click())
  await act(async()=>vi.advanceTimersByTimeAsync(2))
  expect(box()?.querySelector('input')?.value).toBe('1')
})
it('never goes beyond the existing 30 receipts or promotes incomplete usage to usable data',async()=>{
  const many=Array.from({length:31},(_,i)=>row(i,{output:i===0||i===30?100:undefined}))
  await show(many)
  expect(box()).toBeNull()
})

it('keeps this chat’s allowance and auxiliary choice while folded or checking failed requests',async()=>{
  await show([row(1),row(2),row(3,{auxiliary:true}),row(4,{state:'refused',refusal:'quota'})])
  const aux=()=>box()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  const click=async(target:string)=>{
    act(()=>el.querySelector<HTMLElement>(target)!.click())
    await act(async()=>vi.advanceTimersByTimeAsync(2))
  }
  type('60.50')
  act(()=>aux().click())
  const reopen=async()=>{
    expect(box()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    await click('[data-sfl="session-metrics"] summary')
    expect(box()?.querySelector('input')?.value).toBe('60.50')
    expect(aux().checked).toBe(true)
    expect(box()?.querySelector('output')?.textContent).toContain('1 条辅助请求')
  }
  await click('[data-sfl="session-metrics"] summary')
  await reopen()
  await click('[data-sfl="receipt-filter-issues"]')
  expect(info()).toBeNull()
  await click('[data-sfl="receipt-filter-all"]')
  await reopen()
})
it('keeps invalid input visible after reopening without displaying a stale estimate',async()=>{
  await show([row(1),row(2)],'en')
  type('0.001')
  for(const open of [false,true]){
    act(()=>info().querySelector('summary')!.click())
    await act(async()=>vi.advanceTimersByTimeAsync(2))
    expect(info().open).toBe(open)
  }
  expect(box()?.querySelector('input')?.value).toBe('0.001')
  expect(box()?.querySelector('input')?.getAttribute('aria-invalid')).toBe('true')
  expect(box()?.querySelector('output')).toBeNull()
})
it('keeps the rates date together after the missing counts note',async()=>{
  await show([row(1),row(2),row(3,{usageUncertain:true})],'en')
  expect(box()?.textContent).toContain('incomplete')
  expect(box()?.querySelector('time[datetime="2026-12-15"]')?.textContent).toBe('2026-12-15')
})
it.each(['zh','en'] as const)('shows the next local rate change for each plan in %s and refreshes it on wake',async lang=>{
  const ollama={route:'ollama',model:'deepseek-v4.1-flash:1214'}
  await show([row(1),row(2),row(3,ollama),row(4,ollama)],lang)
  const changes=()=>Array.from(box()!.querySelectorAll<HTMLTimeElement>('time[data-sfl="allowance-change"]'))
  const summary=()=>changes().map(t=>t.dateTime)
  expect(summary()).toEqual(['2026-12-29T01:00:00.000Z','2026-12-29T12:00:00.000Z'])
  expect(changes()[0]!.textContent).toMatch(lang==='en'?/peak starts/i:/本地.*进入高峰/)
  const local=new Date(when+1000)
  const clock=[local.getHours(),local.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':')
  expect(changes()[0]!.textContent).toContain(clock)
  type('60')
  await act(async()=>vi.advanceTimersByTimeAsync(1000))
  expect(summary()[0]).toBe('2026-12-29T04:00:00.000Z')
  expect(changes()[0]!.textContent).toMatch(lang==='en'?/peak ends/i:/本地.*恢复闲时/)
  vi.setSystemTime(Date.parse('2027-01-02T12:00:00Z'))
  act(()=>{window.dispatchEvent(new Event('pageshow'))})
  expect(summary()).toEqual(['2027-01-04T01:00:00.000Z','2027-01-04T12:00:00.000Z'])
  expect(box()?.querySelector('input')?.value).toBe('60')
  vi.setSystemTime(Date.parse('2026-12-15T00:00:00Z')+90*86_400_000-1)
  act(()=>{window.dispatchEvent(new Event('focus'))})
  expect(box()?.querySelector('output')).toBeTruthy()
  expect(summary()).toEqual(['2027-03-15T12:00:00.000Z'])
  vi.setSystemTime(Date.parse('2026-12-28T00:00:00Z')+90*86_400_000-1)
  act(()=>{window.dispatchEvent(new Event('focus'))})
  expect(box()?.querySelector('output')).toBeTruthy()
  expect(box()?.querySelector('time[datetime="2026-12-28"]')).toBeTruthy()
  expect(changes()).toHaveLength(0)
})
