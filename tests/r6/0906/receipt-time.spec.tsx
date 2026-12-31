// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { ReceiptList, receiptSets, SentFacts } from '../../../subscription/client-receipts.tsx'
import { Savings } from '../../../subscription/client-savings.tsx'
import { ToolUsagePart } from '../../../subscription/client-tool-usage.tsx'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { makeView } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const local = (month:number,day:number) => new Date(2026,month-1,day,9,30,7).getTime()
const now = local(13,1)+60_000, last = local(12,31)
function preview(times:number[], model='deepseek-v4.1-flash') {
  const receipts:LiveReceiptExt[]=times.map((sentAt,i)=>({route:'go', endpointId:'go-1', label:'Go',provider:'opencode-go',model,
    at:sentAt-60_000, sentAt, endedAt:sentAt+1000, state:'ok',input:10,output:5,localSequence:i+1}))
  const view=served(makeView({receipts}),now)
  if(view.projection.lastReceipt)Object.assign(view.projection.lastReceipt,{model,admittedAt:times.at(-1)})
  const facts=sessionFacts(view), el=document.createElement('div')
  el.innerHTML=renderToStaticMarkup(<><SentFacts view={view} facts={facts} waiting={false} told={undefined}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)} jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/></>)
  return el
}
afterEach(()=>{vi.restoreAllMocks();resetLocaleForTests()})
it.each(['zh','en'] as const)('distinguishes three local dates and uses send time, %s', lang=>{
  setLocale(lang)
  vi.spyOn(Date,'now').mockReturnValue(now)
  const rows=preview([local(12,30),last,local(13,1)])
  const times=Array.from(rows.querySelectorAll('.sfl-receipt-time'))
  expect(times.map(r=>r.textContent?.replace(/\s+/g,''))).toEqual(['09:30:07','2026-12-3109:30:07','2026-12-3009:30:07'])
  expect(times[1]!.getAttribute('datetime')).toBe(new Date(last).toISOString())
  expect(times[0]!.getAttribute('title')).toContain('2027-01-01')
  const prior=preview([last]).querySelector('[data-sfl="last-used"]')!.textContent
  expect(prior).toContain('2026-12-31')
  expect(prior).toContain('09:30:07')
  expect(prior).toContain('deepseek-v4.1-flash')
})
it.each(['zh','en'] as const)('a previous date in this year is localized, %s',lang=>{
  setLocale(lang)
  vi.spyOn(Date,'now').mockReturnValue(last+60_000)
  const d=preview([local(12,30)]).querySelector('.sfl-receipt-time')!
  expect(d.textContent).toContain(lang==='zh'?'12月30日':'Dec 30')
  expect(d.getAttribute('title')).toBe('2026-12-30 09:30:07')
})
it('uses the local send date if a reservation crosses midnight',()=>{
  setLocale('zh')
  const midnight=new Date(2027,0,1,0,0,10).getTime()
  vi.spyOn(Date,'now').mockReturnValue(midnight+600_000)
  const when=preview([midnight]).querySelector('.sfl-receipt-time')!
  expect(when.getAttribute('title')).toBe('2027-01-01 00:00:10')
  expect(when.getAttribute('datetime')).toBe(new Date(midnight).toISOString())
})
it('names only verified public model IDs, including in the previous reply',()=>{
  setLocale('zh')
  const privateName='private-model-for-tests'
  const rows=preview([last],privateName)
  expect(rows.innerHTML).not.toContain(privateName)
  expect(rows.querySelector('[data-sfl="last-used"]')?.textContent).toContain('未收录模型')
})
it.each(['zh','en'] as const)('dates the rate used for estimates and flags older prices in the closed summary, %s',lang=>{
  setLocale(lang)
  const used={input:100000,output:1000,read:10000,cost:0.17}
  const tools=[{kind:'tool' as const, tools:['codex-cli'], today:used,month:used,accounts:[]}]
  const data={month:[{provider:'OpenCode Go',read:8_000_000,saved:1.18,warm:0,rescued:1}],week:[],tools}
  const old=lang==='zh'?'旧价':'older rates'
  const stamp=Date.parse('2026-12-28')+90*86400_000, clock=vi.spyOn(Date,'now')
  for (const at of [stamp-1,stamp,stamp+30_000,stamp-1]) {
    clock.mockReturnValue(at)
    const el=document.createElement('div')
    el.innerHTML=renderToStaticMarkup(<Savings data={data}/>)
    const label=el.querySelector('summary')!.textContent!
    expect(label.includes(old)).toBe(at>=stamp)
    expect(label).toContain('$1.18')
    expect(el.textContent?.match(/2026-12-28/g)).toHaveLength(1)
    el.innerHTML=renderToStaticMarkup(<ToolUsagePart rows={tools} accountOf={a=>a.label}/>)
    expect(el.textContent).toContain('Codex CLI')
    expect(el.textContent).toContain('2026-12-28')
    expect(el.textContent?.includes(old)).toBe(at>=stamp)
  }
})
