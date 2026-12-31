// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {ReceiptList,receiptSets} from '../../../subscription/client-receipts.tsx'
import {sessionFacts,type LiveReceiptExt} from '../../../subscription/client-live.tsx'
import {acct,makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

const when=Date.parse('2026-12-29T00:50:17Z')
const row=(i:number,over:Partial<LiveReceiptExt>={}):LiveReceiptExt=>({
  route:'ollama',endpointId:'ollama-1',label:'Studio',provider:'ollama-cloud',model:'deepseek-v4.1-flash:1214',
  state:'ok',at:when-2000-i,endedAt:when-100-i,bindingChanged:false,input:100_000,cacheRead:80_000,output:5_000,...over,
})
const readings=(left=12)=>({eligible:true,includedUsd:left,allowanceUsd:60,checkedAt:when})
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.useFakeTimers()
  vi.setSystemTime(when)
  el=document.createElement('div')
  document.body.append(el)
  root=createRoot(el)
})
afterEach(()=>{
  act(()=>root.unmount())
  el.remove()
  resetLocaleForTests()
  vi.useRealTimers()
})
const live=()=>el.querySelector<HTMLElement>('[data-sfl="allowance-reading"]')
const amount=()=>el.querySelector<HTMLInputElement>('[data-sfl="allowance-capacity"] input[inputmode="decimal"]')!
const details=()=>el.querySelector<HTMLDetailsElement>('[data-sfl="session-metrics"]')!
function draw(rows=[row(1),row(2)],meter=readings()){
  const account=acct('ollama','ollama-main','Studio',meter,{endpointIds:['ollama-1']})
  const view=served(makeView({receipts:rows,accounts:[account],meters:{ollama:meter}}),when)
  act(()=>root.render(<ReceiptList view={view} sets={receiptSets(view)} facts={sessionFacts(view)}
    jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/>))
}
async function open(language:'zh'|'en'='zh'){
  setLocale(language)
  draw()
  expect(live()).toBeNull()
  act(()=>details().querySelector('summary')!.click())
  await act(async()=>vi.advanceTimersByTimeAsync(2))
  expect(details().open).toBe(true)
}
it.each(['zh','en'] as const)('uses only the observed allowance, independent of the manual amount (%s)',async lang=>{
  await open(lang)
  const reading=live()
  expect(reading?.textContent).toContain('Studio')
  expect(reading?.textContent).toContain('US$12')
  expect(reading?.textContent).toContain('US$60')
  expect(reading?.textContent).toMatch(lang==='zh'?/闲时.*2\.02亿.*高峰.*1\.01亿/:/Off-peak.*202M.*Peak.*101M/)
  expect(reading?.querySelector('time')?.dateTime).toBe(new Date(when).toISOString())
  expect(reading?.querySelector('form,button,a,input')).toBeNull()
  const input=amount()
  expect(input.value).toBe('1')
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'125')
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  draw(undefined,readings(6))
  expect(amount().value).toBe('125')
  expect(live()?.textContent).toContain('US$6')
  expect(live()?.textContent).not.toContain('US$12')
  expect(live()?.textContent).not.toContain('125')
})
it('stops showing an aged reading at its own deadline while keeping manual estimates',async()=>{
  await open()
  await act(async()=>vi.advanceTimersByTimeAsync(119_998))
  expect(live()).not.toBeNull()
  await act(async()=>vi.advanceTimersByTimeAsync(1))
  expect(live()).toBeNull()
  expect(amount().value).toBe('1')
})
it('keeps historical receipts for manual estimates but immediately drops a rebound account',async()=>{
  await open()
  expect(live()).not.toBeNull()
  draw([row(1,{bindingChanged:true}),row(2)])
  expect(live()).toBeNull()
  expect(amount().value).toBe('1')
  draw([row(1),row(2)],{...readings(),checkedAt:when+5000})
  expect(live()).toBeNull()
})
