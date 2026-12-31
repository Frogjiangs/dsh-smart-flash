import {describe,expect,it} from 'vitest'
import {allowanceCapacity,type AllowanceReceipt} from '../../../subscription/receipt-allowance.ts'

const time=Date.parse('2026-12-29T00:59:59.000Z')
const hour=3_600_000
const go=(change:Partial<AllowanceReceipt>={}):AllowanceReceipt=>({
  route:'go',model:'deepseek-v4.1-flash',state:'ok',at:time-60_000,endedAt:time-100,
  input:1_000_000,cacheRead:800_000,output:50_000,...change,
})
const ollama=()=>go({route:'ollama',model:'deepseek-v4.1-flash:1214'})

describe('Plan allowance expressed as total tokens at the current chat mix',()=>{
  it('adds exact token counts and costs before dividing, counting cached input once',()=>{
    // Regular rates per M are 0.15, 0.003 and 0.60. A costs 0.0624, B costs 0.066.
    // Together 3.15M tokens / 0.1284 allowance units. An average of per-request ratios gives the wrong answer.
    const b=go({route:'opencode-go',input:2_000_000,cacheRead:2_000_000,output:100_000})
    const [g]=allowanceCapacity([go(),b],time)
    expect(g).toMatchObject({plan:'OpenCode Go',asOf:'2026-12-15',samples:2,eligible:2,total:3_150_000,busy:false})
    expect(g!.standard).toBeCloseTo(24_532_710.28037,4)
    expect(g!.peak).toBeCloseTo(12_266_355.14019,4)
  })
  it('splits the two providers even with identical rates and changes the active period on the provider clock',()=>{
    const rows=Object.freeze([go(),go(),ollama(),ollama()])
    const at=(offset:number)=>allowanceCapacity(rows,time+offset).map(g=>[g.plan,g.busy,g.samples])
    expect(at(0)).toEqual([['OpenCode Go',false,2],['Ollama Cloud',false,2]])
    expect(at(1000)).toEqual([['OpenCode Go',true,2],['Ollama Cloud',false,2]])
    expect(at(12*hour)).toEqual([['OpenCode Go',false,2],['Ollama Cloud',true,2]])
  })
  it('reports the next provider change independently and stops at the rate expiry',()=>{
    const rows=[go(),go(),ollama(),ollama()]
    const windows=(instant:string)=>allowanceCapacity(rows,Date.parse(instant)).map(p=>[p.busy,p.nextAt])
    expect(windows('2026-12-29T00:59:59Z')).toEqual([
      [false,Date.parse('2026-12-29T01:00:00Z')],[false,Date.parse('2026-12-29T12:00:00Z')],
    ])
    expect(windows('2026-12-29T01:00:00Z')[0]).toEqual([true,Date.parse('2026-12-29T04:00:00Z')])
    expect(windows('2027-01-01T17:59:59Z')).toEqual([
      [false,Date.parse('2027-01-04T01:00:00Z')],[true,Date.parse('2027-01-01T18:00:00Z')],
    ])
    expect(windows('2027-01-02T12:00:00Z')).toEqual([
      [false,Date.parse('2027-01-04T01:00:00Z')],[false,Date.parse('2027-01-04T12:00:00Z')],
    ])
    const last=Date.parse('2026-12-15T00:00:00Z')+90*24*hour-1
    expect(allowanceCapacity(rows,last).map(p=>p.nextAt)).toEqual([undefined,Date.parse('2027-03-15T12:00:00Z')])
    const later=Date.parse('2026-12-28T00:00:00Z')+90*24*hour
    expect(allowanceCapacity(rows,last+1).map(p=>p.plan)).toEqual(['Ollama Cloud'])
    expect(allowanceCapacity(rows,later-1).map(p=>p.nextAt)).toEqual([undefined])
    expect(allowanceCapacity(rows,later)).toEqual([])
  })
  it('keeps completed samples at the same verified rate and never predates its first observation',()=>{
    const at=Date.parse('2026-12-19T07:30:00Z'),sample={...ollama(),at,endedAt:at+1000}
    const old={...sample,at:Date.parse('2026-12-14T07:30:00Z'),endedAt:Date.parse('2026-12-14T07:30:01Z')}
    expect(allowanceCapacity([old,sample],time)).toEqual([])
    expect(allowanceCapacity([sample,sample],at+2000)[0]).toMatchObject({asOf:'2026-12-15',samples:2})
    expect(allowanceCapacity([old,sample,ollama()],time)[0]).toMatchObject({asOf:'2026-12-28',samples:2,eligible:3})
  })
  it('excludes auxiliary, failed, other models, official payments and unsupported plans',()=>{
    const noise=[
      go({auxiliary:true}),go({state:'failed'}),go({state:'unsent'}),go({state:'refused'}),
      go({route:'official'}),go({route:'command-code'}),go({route:'qwen-token-plan-individual'}),
      go({model:'flash-1214'}),go({model:undefined}),go({model:'deepseek-v4.1-flash:1214'}),
    ]
    expect(allowanceCapacity([go(),...noise,...noise],time)).toEqual([])
    const got=allowanceCapacity([...noise,go(),go()],time)
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({samples:2,eligible:2,total:2_100_000})
  })
  it.each([
    {input:0},{input:NaN},{output:0},{output:-1},{output:undefined},{input:0.7},{usageUncertain:true},
    {cacheRead:NaN},{cacheRead:1_100_000},{cacheRead:-10},{cacheWrite:10},{cacheWrite:NaN},
    {input:Number.MAX_SAFE_INTEGER},{at:time},{endedAt:undefined},{sentAt:time+1},{sentAt:time-hour},
    {endedAt:time+1},{at:time-25*hour},{at:time-24*hour*20,endedAt:time-24*hour*20+1},
  ])('skips an incomplete case %j and discloses sample coverage',bad=>{
    const invalid=go(bad)
    expect(allowanceCapacity([go(),invalid],time)).toEqual([])
    const [g]=allowanceCapacity([invalid,go(),go()],time)
    expect(g).toMatchObject({samples:2,eligible:3,total:2_100_000})
    expect(g!.standard).toBeCloseTo(16_826_923.07692,4)
  })
  it('can count auxiliary requests for the matching plan and model without creating a sample from titles alone',()=>{
    const hot=go({input:500_000,cacheRead:499_000,output:1_000})
    const job=go({input:500_000,cacheRead:undefined,output:1_000,auxiliary:true})
    const noise=[go({auxiliary:true,model:'other'}),go({auxiliary:true,route:'official'}),{...ollama(),auxiliary:true}]
    const all=[hot,hot,job,...noise]
    const [chat]=allowanceCapacity(all,time)
    expect(chat).toMatchObject({samples:2,eligible:2,total:1_002_000,auxiliarySamples:0})
    expect(chat!.standard).toBeCloseTo(222963951.9359,2)
    const mixed=allowanceCapacity(all,time,'with-auxiliary')
    expect(mixed).toHaveLength(1)
    expect(mixed[0]).toMatchObject({samples:3,eligible:3,total:1_503_000,assumedMisses:1,auxiliarySamples:1})
    expect(mixed[0]!.standard).toBeCloseTo(18_765_450.59555,4)
    expect(allowanceCapacity([hot,job,job,...noise],time,'with-auxiliary')).toEqual([])
    expect(allowanceCapacity([hot,hot,job,{...job,usageUncertain:true}],time,'with-auxiliary')[0])
      .toMatchObject({samples:3,eligible:4,auxiliarySamples:1})
  })
  it.each([go(),ollama()])('keeps the cold start even when the host omits a zero cache count ($route)',receipt=>{
    const cold={...receipt,input:500_000,output:1_000,cacheRead:undefined}
    const hot={...cold,cacheRead:499_000}
    const [mixed]=allowanceCapacity([cold,hot,hot],time)
    expect(mixed).toMatchObject({samples:3,eligible:3,total:1_503_000,assumedMisses:1})
    // At $60 of allowance, the three requests cost $0.0756 + 2 × $0.002247.
    expect(60*mixed!.standard).toBeCloseTo(1_125_927_035.73,1)
    expect(60*mixed!.peak).toBeCloseTo(562_963_517.87,1)
    const [allCold]=allowanceCapacity([cold,cold,cold],time)
    expect(allCold).toMatchObject({samples:3,assumedMisses:3})
    expect(allCold!.standard).toBeCloseTo(6_626_984.12698,4)
    const [explicit]=allowanceCapacity([{...cold,cacheRead:0},hot,hot],time)
    expect(explicit).toMatchObject({assumedMisses:0,standard:mixed!.standard,peak:mixed!.peak})
  })
  it('uses the date of the projection as well as the date of the inputs to enforce expiry',()=>{
    const rows=[go(),go()],end=Date.parse('2026-12-15T00:00:00Z')+90*24*hour
    expect(allowanceCapacity(rows,end-1)).toHaveLength(1)
    for(const now of [end,Infinity,NaN,time-101])expect(allowanceCapacity(rows,now)).toEqual([])
  })
  it('accepts a measured zero cache rate and does not round a tiny request to zero before dividing',()=>{
    // (0.15 + 0.6) per 2 tokens, at prices per million tokens
    const tiny=go({input:1,output:1,cacheRead:0})
    expect(allowanceCapacity([tiny,tiny],time)[0]?.standard).toBeCloseTo(2_666_666.66667,4)
  })
})
