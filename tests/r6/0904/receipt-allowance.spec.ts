/** Synthetic receipts only. Every expected figure is worked out by hand in a comment, not taken from the module. */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {receiptAllowance,type AllowanceReceipt} from '../../../subscription/receipt-allowance.ts'
import {CATALOG_PROFILES_0615} from '../../../subscription/profiles/catalog-0615.mjs'

const MIN=60_000,DAY=86_400_000
const GO='deepseek-v4.1-flash',OLLAMA='deepseek-v4.1-flash:1214'
const utc=(text:string)=>{const at=Date.parse(text+'Z');expect(at).not.toBeNaN();return at}
// Tuesday. Go peaks 01–04 and 06–10 UTC, Ollama 12–18 UTC.
const CALM=utc('2026-12-29T05:00'),GO_PEAK=utc('2026-12-29T02:00'),OLLAMA_PEAK=utc('2026-12-29T13:00')
/** 200,000 misses, 800,000 cache reads, 50,000 output. */
const receipt=(more:Partial<AllowanceReceipt>={}):AllowanceReceipt=>{
  const at=more.at??CALM
  return {route:'go',model:GO,state:'ok',at,endedAt:at+MIN,input:1_000_000,cacheRead:800_000,output:50_000,...more}
}
const zh=(more?:Partial<AllowanceReceipt>)=>receiptAllowance(receipt(more),'zh')
const en=(more?:Partial<AllowanceReceipt>)=>receiptAllowance(receipt(more),'en')
const ollama={route:'ollama',model:OLLAMA}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals()})

describe('Go and Ollama Flash',()=>{
  it('matches the hand-worked allowance in both languages',()=>{
    // 200,000×0.15 + 800,000×0.003 + 50,000×0.60 = 30,000 + 2,400 + 30,000 = 62,400 → $0.0624
    const calm='估算用了约 US$0.062 套餐额度（平时，2026-12-15 标价）。实扣以供应商账单为准。'
    // Peak: 200,000×0.30 + 800,000×0.006 + 50,000×1.20 = 60,000 + 4,800 + 60,000 = 124,800 → $0.1248
    const peak='估算用了约 US$0.12 套餐额度（高峰，2026-12-15 标价）。实扣以供应商账单为准。'
    expect(zh()).toBe(calm)
    expect(zh({at:GO_PEAK})).toBe(peak)
    expect(zh(ollama)).toBe(calm.replace('2026-12-15','2026-12-28'))
    expect(zh({...ollama,at:OLLAMA_PEAK})).toBe(peak.replace('2026-12-15','2026-12-28'))
    expect(zh({...ollama,at:utc('2026-12-19T07:30')})).toBe(calm)
    expect(zh({...ollama,at:utc('2026-12-14T07:30')})).toBeUndefined()
    expect(zh({...ollama,at:utc('2027-03-17T07:30')})).toContain('2026-12-28 标价')
    expect(zh({...ollama,at:utc('2027-03-28T07:30')})).toBeUndefined()
    expect(en()).toBe('Estimated usage is about US$0.062 of plan allowance (standard, prices from 2026-12-15). Check your provider’s bill for actual usage.')
    expect(en({at:GO_PEAK})).toBe('Estimated usage is about US$0.12 of plan allowance (peak, prices from 2026-12-15). Check your provider’s bill for actual usage.')
  })
  it('keeps each plan on its own hours',()=>{
    expect(zh({...ollama,at:GO_PEAK})).toContain('US$0.062 ')
    expect(zh({at:OLLAMA_PEAK})).toContain('US$0.062 ')
    expect(zh({at:utc('2026-12-26T02:00')})).toContain('平时') // Saturday
    expect(zh({at:utc('2027-01-01T02:00')})).toContain('高峰') // Go makes no holiday exception
  })
  it('accepts the live route and the catalog ID as the same plan',()=>{
    expect(zh({route:'opencode-go'})).toBe(zh())
    expect(zh({...ollama,route:'ollama-cloud'})).toBe(zh(ollama))
  })
  it('gives both prices when the reply touches another period',()=>{
    const edge=utc('2026-12-29T01:00'),both='估算用了约 US$0.062–0.12 套餐额度（跨平时和高峰，2026-12-15 标价）。实扣以供应商账单为准。'
    expect(zh({at:edge-MIN,endedAt:edge-1})).toContain('US$0.062 套餐额度（平时')
    expect(zh({at:edge-MIN,endedAt:edge})).toBe(both)
    expect(zh({at:edge,endedAt:edge})).toContain('US$0.12 套餐额度（高峰')
    // Both ends are in a peak, with the standard hours of 04–06 in between.
    expect(zh({at:utc('2026-12-29T03:59'),endedAt:utc('2026-12-29T06:01')})).toBe(both)
    expect(en({at:edge-MIN,endedAt:edge})).toContain('about US$0.062–0.12 of plan allowance (spans standard and peak, ')
  })
  it('gives an upper bound without a cache reading, never rounded down',()=>{
    // All misses: 1,000,000×0.15 + 50,000×0.60 = 180,000 → $0.18. Peak: $0.36.
    expect(zh({cacheRead:undefined})).toBe('估算最多用了 US$0.18 套餐额度（没有缓存读数，平时，2026-12-15 标价）。实扣以供应商账单为准。')
    expect(en({cacheRead:undefined})).toContain('up to US$0.18 of plan allowance (no cache reading, standard, ')
    expect(zh({cacheRead:undefined,at:utc('2026-12-29T00:59'),endedAt:utc('2026-12-29T01:01')})).toContain('最多用了 US$0.36 套餐额度（没有缓存读数，跨平时和高峰')
    // 123,457×0.15 + 1,000×0.60 = 19,118.55 → $0.01911855, shown as 0.020 rather than 0.019
    expect(zh({cacheRead:undefined,input:123_457,output:1_000})).toContain('最多用了 US$0.020 ')
    expect(zh({cacheRead:0})).toContain('用了约 US$0.18 ')
  })
  it('reads well for very small and large replies',()=>{
    // 200×0.15 + 50×0.60 = 60 → $0.00006
    expect(zh({input:200,cacheRead:0,output:50})).toContain('估算用了不到 US$0.0001 套餐额度')
    expect(en({input:200,cacheRead:0,output:50})).toContain('Estimated usage is less than US$0.0001 of')
    // 10,000,000×0.15 + 1,000,000×0.60 = 2,100,000 → $2.10
    expect(zh({input:10_000_000,cacheRead:0,output:1_000_000})).toContain('约 US$2.10 ')
  })
  it('has no price for cache writes, so any write leaves the note out',()=>{
    expect(zh({cacheWrite:0})).toBe(zh())
    expect(zh({cacheWrite:1})).toBeUndefined()
    expect(zh({cacheRead:undefined,cacheWrite:1})).toBeUndefined()
  })
})

describe('says nothing',()=>{
  it.each<[string,Partial<AllowanceReceipt>]>([
    ['refused',{state:'refused'}],['cancelled',{state:'cancelled'}],['unknown',{state:'unknown'}],['unsent',{state:'unsent'}],['running',{state:'pending'}],
    ['title, summary or cache warm',{auxiliary:true}],
    ['0/0, which means not reported',{input:0,output:0,cacheRead:undefined}],['no input',{input:0,cacheRead:0}],['no output count',{output:0}],
    ['input missing',{input:undefined}],['output missing',{output:undefined}],
    ['negative input',{input:-1}],['negative output',{output:-1}],['fraction',{output:1.5}],['NaN',{input:NaN}],['infinite',{input:Infinity}],['unsafe integer',{input:2**53}],
    ['negative cache read',{cacheRead:-1}],['NaN cache read',{cacheRead:NaN}],['negative cache write',{cacheWrite:-1}],
    ['more cached than sent',{cacheRead:1_000_001}],['reads and writes above the input',{cacheRead:800_000,cacheWrite:200_001}],
    ['null cache read from a bad message',{cacheRead:null as unknown as undefined}],['text input',{input:'1000' as unknown as number}],
    ['model not recorded',{model:undefined}],['menu name instead of the sent ID',{model:'flash-1214'}],['another Flash version',{model:'deepseek-v4.1-flash-1017'}],
    ['dated ID Go does not list',{model:'deepseek-v4.1-flash-1214'}],['Ollama tag on Go',{model:OLLAMA}],['another model',{model:'glm-5.3'}],['different case',{model:'DeepSeek-V4.1-Flash'}],
    ['custom account',{route:'custom-1'}],['unknown route',{route:'constructor'}],['empty route',{route:''}],
    ['official balance',{route:'deepseek-api',model:'deepseek-flash'}],
    ['no finish time',{endedAt:undefined}],['bad finish time',{endedAt:NaN}],['bad start time',{at:NaN,endedAt:CALM}],
    ['clock set back during the reply',{endedAt:CALM-1}],['clock jumped ahead by over a day',{endedAt:CALM+DAY+1}],['date out of range',{at:9e15,endedAt:9e15}],
  ])('%s',(_,more)=>{
    expect(zh(more)).toBeUndefined()
    expect(en(more)).toBeUndefined()
  })
  it('before the price was read, or once it is 90 days old',()=>{
    const read=utc('2026-12-15T00:00')
    expect(zh({at:read-1})).toBeUndefined()
    expect(zh({at:read})).toContain('2026-12-15 标价')
    expect(zh({at:read+90*DAY-MIN-1})).toContain('2026-12-15 标价')
    expect(zh({at:read+90*DAY-MIN})).toBeUndefined()
  })
})

describe('other plans',()=>{
  const step={route:'stepfun-step-plan-cn',model:GO}
  it('states the multiplier only, never an amount',()=>{
    const cc={route:'command-code',model:'deepseek/deepseek-v4.1-flash'} // has unit prices, but none for cache reads
    expect(zh({...cc,at:GO_PEAK})).toBe('估算套餐额度按 ×2 计（高峰，2026-12-28 资料）。实扣以供应商账单为准。')
    expect(en(cc)).toBe('Estimated usage counts ×1 against plan allowance (standard, data from 2026-12-28). Check your provider’s bill for actual usage.')
    expect(zh({...cc,at:utc('2026-12-29T00:59'),endedAt:utc('2026-12-29T01:01')})).toContain('按 ×1 或 ×2 计（跨平时和高峰')
    expect(zh({...cc,at:utc('2026-12-27T02:00')})).toBeUndefined() // a day before that page was read
    // The timetable alone would take the menu name for the plan's own Flash. A receipt needs the ID that was sent.
    for(const route of [cc.route,step.route])expect(zh({route,model:'flash-1214',at:GO_PEAK})).toBeUndefined()
  })
  it('follows confirmed holidays and stays silent on unconfirmed days off',()=>{
    expect(zh({...step,at:utc('2027-01-01T02:00')})).toContain('×1 计（平时')
    expect(zh({...step,at:utc('2027-01-04T02:00')})).toContain('×2 计（高峰')
    expect(zh({...step,at:utc('2027-02-09T02:00')})).toBeUndefined()
    expect(zh({...step,at:utc('2027-02-09T00:59'),endedAt:utc('2027-02-09T01:01')})).toBeUndefined()
    expect(zh({...step,at:utc('2027-02-09T00:50'),endedAt:utc('2027-02-09T00:59')})).toContain('×1 计（平时')
    // Standard at both ends, with the whole unconfirmed window in between.
    expect(zh({...step,at:utc('2027-02-09T00:59'),endedAt:utc('2027-02-09T05:00')})).toBeUndefined()
  })
  it.each([
    ['CN MiniMax hours are an estimate','minimax-m-plan-cn','DeepSeek-Flash'],['older CN plans exempt Step 5','stepfun-step-plan-cn','step-5'],
    ['MiMo night rate is unconfirmed','mimo-sgp','mimo-v2.6-flash'],['one price all day','tencent-tokenhub-personal','hy4-flash'],
    ['MiniMax hours for its own model are not on file','minimax-m-plan-global','MiniMax-M4'],['no hours on file','kimi-code-plan-cn','k3.2-flash'],
  ])('%s',(_,route,model)=>{
    for(const at of [GO_PEAK,CALM,utc('2026-12-29T17:00')])expect(zh({route,model,at})).toBeUndefined()
  })
  it('puts a money figure on Go and Ollama alone, across the whole catalog',()=>{
    const priced=new Set<string>(),timed=new Set<string>()
    for(const {id,supportedModelIds} of CATALOG_PROFILES_0615)for(const model of supportedModelIds)for(const at of [GO_PEAK,CALM,OLLAMA_PEAK])for(const text of [zh({route:id,model,at}),en({route:id,model,at})]){
      if(text)(/[$¥]/.test(text)?priced:timed).add(id)
    }
    expect([...priced].sort()).toEqual(['ollama-cloud','opencode-go'])
    expect([...timed].sort()).toEqual(['command-code','minimax-m-plan-global','qwen-token-plan-individual','qwen-token-plan-individual-cn',
      'stepfun-step-plan-cn','stepfun-step-plan-global','tencent-tokenhub-personal'])
  })
})

it('always reads as an estimate, with its date, in at most two sentences',()=>{
  for(const more of [{},{at:GO_PEAK},{cacheRead:undefined},{at:utc('2026-12-29T00:59'),endedAt:utc('2026-12-29T01:01')},{route:'command-code',model:'deepseek/deepseek-v4.1-flash'}]){
    const a=zh(more)!,b=en(more)!
    expect(a).toMatch(/^估算[^。]*2026-12-\d\d (标价|资料)）。实扣以供应商账单为准。$/)
    expect(b).toMatch(/^Estimated usage (?:is |counts ).*2026-12-\d\d\)\. Check your provider’s bill for actual usage\.$/)
    expect(b).not.toMatch(/\p{Script=Han}|charged|cost|paid/u)
    expect(a.length).toBeLessThan(70)
  }
})
it('needs no clock, network or storage, and leaves the receipt alone',()=>{
  const boom=()=>{throw Error('side effect')}
  vi.spyOn(Date,'now').mockImplementation(boom)
  vi.stubGlobal('fetch',boom)
  vi.stubGlobal('localStorage',new Proxy({},{get:boom}))
  const r=Object.freeze(receipt())
  expect(receiptAllowance(r,'zh')).toBe(receiptAllowance(r,'zh'))
  expect(receiptAllowance(r,'en')).toContain('US$0.062')
})
it('relies on rates that change on the hour',()=>{
  for(const {peakRules} of CATALOG_PROFILES_0615)for(const hour of peakRules.flat())expect(Number.isInteger(hour)).toBe(true)
})
