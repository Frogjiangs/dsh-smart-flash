// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {allowanceCapacity,receiptAllowance} from '../../../subscription/receipt-allowance.ts'
import {ReceiptList,receiptSets} from '../../../subscription/client-receipts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {sessionFacts,type LiveReceiptExt} from '../../../subscription/client-live.tsx'
import {makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'
import {plan,rig,signal,useClock,warm,type Rig} from '../routing/harness.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const MODEL='deepseek-v4.1-flash'
const start=Date.parse('2026-12-29T00:59:55.000Z')
const usage={inputTokens:200_000,cacheReadTokens:800_000,outputTokens:50_000,reasoningTokens:20_000,totalTokens:1_050_000}
const base:LiveReceiptExt={route:'go',model:MODEL,at:start,sentAt:start,endedAt:start+1000,endpointId:'go',label:'My Go',provider:'opencode-go',
  state:'ok',input:1_000_000,cacheRead:800_000,output:50_000}

describe('the receipt follows the request that was sent',()=>{
  let f:Rig
  beforeEach(async()=>{
    useClock();vi.setSystemTime(start)
    f=rig(plan([{id:'go-main',route:'go',limit:2}],[{id:'go-a',route:'go',group:'go-main',limit:2,providerRef:'opencode-go'}]))
    await warm(f)
  })
  afterEach(()=>{f.router.dispose();vi.useRealTimers()})
  it('uses the time of sending, even when the seat was reserved before peak hours',async()=>{
    const seat=await f.router.acquire('owner',signal())
    expect(seat.receipt()).not.toHaveProperty('model')
    vi.setSystemTime(start+6000)
    expect(seat.admit()).toBe(true)
    vi.setSystemTime(start+7500)
    seat.finish({state:'ok',usage})
    const row=JSON.parse(JSON.stringify(f.router.view('owner').receipts[0]))
    expect(row).toMatchObject({state:'ok',model:MODEL,at:start,sentAt:start+6000,endedAt:start+7500,input:1_000_000,cacheRead:800_000,output:50_000})
    expect(receiptAllowance(row,'zh')).toContain('约 US$0.12 套餐额度（高峰')
  })
  it('keeps an omitted cache count from the first response in the same sample as cache hits',async()=>{
    for(const hits of [0,499_000,499_000]){
      const seat=await f.router.acquire('owner',signal())
      expect(seat.admit()).toBe(true)
      seat.finish({state:'ok',usage:{inputTokens:500_000-hits,outputTokens:1_000,totalTokens:501_000,
        ...(hits?{cacheReadTokens:hits}:{})}})
    }
    const rows=JSON.parse(JSON.stringify(f.router.view('owner').receipts))
    expect(rows[0]).not.toHaveProperty('cacheRead')
    const [mix]=allowanceCapacity(rows,start)
    expect(mix).toMatchObject({samples:3,total:1_503_000,assumedMisses:1})
    expect(mix!.standard).toBeCloseTo(18_765_450.59555,4)
  })
  it('keeps a stable local row number even when equal timestamps fill the 30-item list',async()=>{
    for(let n=0;n<32;n++){
      const seat=await f.router.acquire('owner',signal())
      expect(seat.admit()).toBe(true)
      seat.finish({state:'ok',usage})
    }
    const rows=f.router.view('owner').receipts
    expect(new Set(rows.map(r=>r.at)).size).toBe(1)
    expect(rows.map(r=>r.localSequence)).toEqual(Array.from({length:30},(_,i)=>i+3))
  })
  it('never labels a released, unsent attempt as a model that was used',async()=>{
    const seat=await f.router.acquire('owner',signal())
    expect(seat.admit()).toBe(true)
    seat.finish({state:'unsent'})
    expect(seat.receipt()).not.toHaveProperty('model')
    expect(seat.receipt()).not.toHaveProperty('sentAt')
  })
  it.each([
    ['unpriced cache write',{...usage,inputTokens:100_000,cacheWriteTokens:100_000}],
    ['cache hit clamped by an adapter',{...usage,inputTokens:0,cacheReadTokens:1_000_000}],
    ['missing input component',{...usage,inputTokens:undefined}],
    ['contradictory total',{...usage,totalTokens:10}],
  ] as const)('suppresses the estimate on %s while retaining the receipt',async(_,values)=>{
    const seat=await f.router.acquire('owner',signal())
    expect(seat.admit()).toBe(true)
    seat.finish({state:'ok',usage:values as typeof usage})
    const row=f.router.view('owner').receipts[0]!
    expect(row.state).toBe('ok')
    if('cacheWriteTokens' in values)expect(row.cacheWrite).toBe(100_000)
    expect(receiptAllowance(row,'zh')).toBeUndefined()
  })
})

describe('The last reply is matched to the corresponding usage entry',()=>{
  const pick=(receipts:LiveReceiptExt[])=>sessionFacts(makeView({receipts,projection:{lastReceipt:{
    endpointId:base.endpointId,route:base.route,provider:base.provider,model:MODEL,admittedAt:start+50,
    state:'ok',input:base.input,output:base.output,
  }} as never})).lastUsed
  it('excludes another model and a later send, even if both totals are identical',()=>{
    const later={...base,at:start+5000,sentAt:start+5000,endedAt:start+7000,cacheRead:2}
    const other={...base,model:'glm-5.3',cacheRead:1}
    expect(pick([base,later,other])?.cacheRead).toBe(base.cacheRead)
    expect(pick([base,other])?.cacheRead).toBe(base.cacheRead)
    expect(pick([later,other])?.cacheRead).toBeUndefined()
  })
  it('does not borrow details from either of two indistinguishable concurrent replies',()=>{
    const last=pick([{...base,effort:'high'},{...base,effort:'low',cacheRead:0}])
    expect(last?.input).toBe(base.input)
    expect(last?.cacheRead).toBeUndefined()
    expect(last?.effort).toBeUndefined()
  })
})

describe('receipt details in the panel',()=>{
  let el:HTMLElement,root:Root
  beforeEach(()=>{el=document.createElement('div');document.body.append(el);root=createRoot(el)})
  afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests()})
  function rows(receipts:LiveReceiptExt[],lang:'en'|'zh'='zh'){
    const view=served(makeView({receipts}),start+30_000)
    act(()=>{setLocale(lang);root.render(<ReceiptList view={view} sets={receiptSets(view)} facts={sessionFacts(view)}
      jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/>)})
    return el.querySelector<HTMLElement>('[data-sfl="receipt-row"]')!
  }
  const show=(row:LiveReceiptExt,lang:'en'|'zh'='zh')=>rows([row],lang)
  it.each([
    {scenario:'distinct sequence numbers',first:1,second:2,third:3},
    {scenario:'the same timestamp and sequence',first:1,second:1,third:1},
    {scenario:'mixed legacy and current receipts',first:undefined,second:0,third:1},
  ])('keeps the estimate open on the original receipt with $scenario',({first,second,third})=>{
    const error=vi.spyOn(console,'error')
    try{
      const items=[{...base,localSequence:first},{...base,localSequence:second,input:1_100_000}]
      const current=rows(items)
      const details=current.querySelector<HTMLDetailsElement>('details')!
      act(()=>details.querySelector('summary')!.click())
      expect(details.open).toBe(true)
      rows([...items.map(r=>({...r})),{...base,localSequence:third,input:1_200_000}])
      const kept=el.querySelectorAll<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')
      expect([...kept].map(d=>d.open)).toEqual([false,true,false])
      expect(kept[1]).toBe(details)
      rows([...items,{...base,localSequence:third,auxiliary:true}])
      act(()=>el.querySelector<HTMLButtonElement>('[data-sfl="receipt-filter-main"]')!.click())
      expect(el.querySelectorAll('[data-sfl="receipt-row"]')).toHaveLength(2)
      expect(el.querySelector('[data-sfl="receipt-estimate"]')).toBe(details)
      expect(details.open).toBe(true)
      act(()=>el.querySelector<HTMLButtonElement>('[data-sfl="receipt-filter-all"]')!.click())
      rows([{...base,state:'refused',refusal:'rate'},{...base,state:'refused',refusal:'rate',retryAfterMs:10_000}])
      expect(el.querySelectorAll('[data-sfl="receipt-row"]')).toHaveLength(2)
      expect(el.querySelectorAll('[data-sfl="retry-after"]')).toHaveLength(1)
      expect(error.mock.calls.filter(([s])=>String(s).includes('same key'))).toEqual([])
    }finally{error.mockRestore()}
  })
  it.each(['zh','en'] as const)('discloses the actual model and the estimate basis in %s',lang=>{
    const entry=show(base,lang)
    expect(entry.querySelector('[data-sfl="receipt-model"]')?.textContent).toContain(MODEL)
    const details=entry.querySelector<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')!
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain('US$0.062')
    act(()=>details.querySelector('summary')!.click())
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('2026-12-15')
    expect(details.textContent).toContain(lang==='zh'?'账单':'bill')
    expect(details.textContent).toContain(lang==='zh'?'每百万 token':'per million tokens')
    expect(details.textContent).toContain('0.003')
    expect(details.textContent?.match(/0\.062/g)).toHaveLength(1)
    expect(details.textContent).not.toContain(lang==='zh'?'已扣费':'charged')
  })
  it.each(['zh','en'] as const)('shows the rate period even when the upper estimates are identical in %s',lang=>{
    const summary=(sentAt:number,endedAt:number)=>{
      const row=show({...base,sentAt,endedAt,input:1000,cacheRead:undefined,output:5},lang)
      const details=row.querySelector<HTMLDetailsElement>('[data-sfl="receipt-estimate"]')!
      expect(details.open).toBe(false)
      return details.querySelector('summary')!.textContent!
    }
    const crossed=summary(start,start+6000)
    const peak=summary(start+7000,start+8000)
    const regular=summary(start,start+1000)
    for(const value of [crossed,peak])expect(value).toContain(lang==='zh'?'最多 US$0.00031':'up to US$0.00031')
    const span=lang==='zh'?'跨平时和高峰':'spans standard and peak'
    expect(crossed).toContain(span)
    expect(peak).not.toContain(span)
    expect(peak).toContain(lang==='zh'?'高峰':'peak')
    expect(regular).toContain(lang==='zh'?'平时':'standard')
    expect(regular).not.toContain(lang==='zh'?'高峰':'peak')
  })
  it('shows only the plan multiplier where prices are unverified',()=>{
    const row=show({...base,route:'stepfun-step-plan-cn',provider:'stepfun-step-plan-cn',endedAt:start+10_000})
    const note=row.querySelector('[data-sfl="receipt-estimate"]')
    expect(note?.textContent).toContain('×1 或 ×2')
    expect(note?.textContent).not.toMatch(/[$¥]/)
  })
  it.each(['zh','en'] as const)('explains missing prices instead of silently dropping the estimate in %s',lang=>{
    const hint=(more:Partial<LiveReceiptExt>)=>show({...base,...more},lang).querySelector('[data-sfl="receipt-unpriced"]')?.textContent
    expect(hint({model:'glm-5.3'})).toContain(lang==='zh'?'未估算':'No estimate')
    expect(hint({usageUncertain:true})).toContain(lang==='zh'?'用量':'usage')
    const full=hint({usageUncertain:true,cacheRead:base.input})
    expect(full).toContain(lang==='zh'?'全命中':'full cache hit')
    expect(full).not.toMatch(/US\$|¥/)
    expect(hint({cacheWrite:100})).toContain(lang==='zh'?'缓存写入':'cache write')
    expect(hint({at:Date.UTC(2027,4,8),sentAt:Date.UTC(2027,4,8),endedAt:Date.UTC(2027,4,8,0,1)})).toContain('90')
    for(const more of [{route:'deepseek-api'},{state:'unknown'},{state:'refused'},{state:'unsent'},{auxiliary:true}]){
      expect(hint(more)).toBeUndefined()
    }
  })
  it('never echoes arbitrary model strings, even in a title attribute',()=>{
    for(const model of ['user-typed-private-id','test@private.example','https://lab.example.invalid/v1']){
      const entry=show({...base,model})
      expect(entry.outerHTML).not.toContain(model)
      expect(entry.querySelector('[data-sfl="receipt-model"]')).toBeNull()
    }
  })
  it('does not turn a failed, auxiliary, unpriced or old-format request into an estimate',()=>{
    for(const change of [{state:'unknown'},{state:'refused'},{state:'cancelled'},{auxiliary:true},{cacheWrite:1500},{endedAt:undefined},
      {model:'glm-5.3'},{route:'deepseek-api'},{usageUncertain:true},{sentAt:start-1}] as const){
      expect(show({...base,...change}).querySelector('[data-sfl="receipt-estimate"]')).toBeNull()
    }
  })
})
