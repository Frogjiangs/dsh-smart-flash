/** F06 0.2.3 · pure contract of the "quota LEFT" view: Go used percent → left, Ollama balance / allowance,
 * one colour rule and bar direction for both, missing never invented, stale readings kept but never ready,
 * Host stale/lastAttemptAt fields, the single status line, and concurrency never read as quota. */
import {describe,expect,it} from 'vitest'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import {GO_BLOCK_PERCENT,clock,isExpiryIssue,remainNow,remainText,remainTone,remainingOf,type LiveViewExt,type RouteMeterDiagnosis} from '../../../subscription/client-live.tsx'
import {minUsdWarnOf} from '../../../subscription/profiles/builtin.ts'
const OLLAMA_MIN_USD=minUsdWarnOf('ollama')
import type {LiveMeter,LiveRoute} from '../../../subscription/contracts.ts'
import {activePickIssue,capacityOf,diagnoseRouteMeter,pickStatus,remainMeters,remainSummary,statusLine} from './served.ts'

const T0=Date.UTC(2026,11,16,8,0,0)
const iso=(ms:number)=>new Date(ms).toISOString()
const HOUR=3_600_000

function plan():EndpointPlan {
  return {
    revision:1,
    groups:[{id:'go-main',route:'go',label:'Go',limit:2},{id:'ol-main',route:'ollama',label:'Ollama',limit:3}],
    endpoints:[
      {id:'go-1',label:'Go 1',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'ollama-1',label:'Ollama 1',route:'ollama',group:'ol-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
    ],
  }
}
function view(meters:Partial<Record<LiveRoute,LiveMeter>>,over:Partial<LiveViewExt>={}):LiveViewExt {
  const p=over.endpointPlan??plan()
  const endpoints=over.endpoints??p.endpoints.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:2,state:'ready'}) as EndpointStatus)
  return {endpointPlan:p,endpoints,pick:'auto',meters,receipts:[],...over}
}
const goWindows=(...used:number[])=>used.map((percent,i)=>({
  key:['rolling','weekly','monthly'][i]!,percent,resetsAt:iso(T0+(i+1)*HOUR),status:'ok',
}))
const diag=(v:LiveViewExt,route:LiveRoute)=>diagnoseRouteMeter(v,route,T0)
const both=(v:LiveViewExt):Record<LiveRoute,RouteMeterDiagnosis>=>({go:diag(v,'go'),ollama:diag(v,'ollama')})

describe('remainingOf / remainText / remainNow · 剩余换算，100% 满、0% 空、缺失不伪造',()=>{
  it('maps reported used 0 / 1 / 100 to left 100 / 99 / 0 and keeps fractions exact',()=>{
    expect([0,1,50,100].map(remainingOf)).toEqual([100,99,50,0])
    expect(remainText(50)).toBe('50%')
    expect(remainingOf(37.5)).toBe(62.5)
    expect(remainingOf(99.6)).toBeCloseTo(0.4)
  })

  it('refuses anything outside 0–100 or not a number: unknown, never 0 % or 100 % left',()=>{
    for(const bad of [-1,100.01,101,Number.NaN,Number.POSITIVE_INFINITY,'50',null,undefined,{}])
      expect(remainingOf(bad),String(bad)).toBeUndefined()
  })

  it('prints 100 % only when nothing is used and 0 % only when nothing is left (rounding never flatters)',()=>{
    expect(remainText(100)).toBe('100%')
    expect(remainText(99)).toBe('99%')
    expect(remainText(99.6)).toBe('99%')
    expect(remainText(62.5)).toBe('62%')
    expect(remainText(0.4)).toBe('<1%')
    expect(remainText(0)).toBe('0%')
    expect(remainText(-3)).toBe('0%')
    // The spoken number equals the printed one
    expect([100,99.6,62.5,0.4,0].map(remainNow)).toEqual([100,99,62,0.4,0])
  })
})

describe('remainMeters · Go 与 Ollama 同一视觉、色义与进度方向',()=>{
  it('Go: reported used 0 / 1 / 100 becomes 剩余 100% / 99% / 0% with bars full / nearly full / empty',()=>{
    const v=view({go:{eligible:false,checkedAt:T0-5_000,windows:goWindows(0,1,100),reason:'订阅额度不足'}})
    const d=diag(v,'go')
    expect(d.state).toBe('exhausted')
    expect(d.tag).toBe('额度用完')
    expect(d.tone).toBe('warn')
    const m=remainMeters('go',d)
    expect(m.map(x=>[x.name,x.value,x.left,x.valueNow])).toEqual([
      ['5 小时','剩余 100%',100,100],['本周','剩余 99%',99,99],['本月','剩余 0%',0,0],
    ])
    expect(m.map(x=>x.tone)).toEqual(['ok','ok','warn'])
    expect(m[0]!.label).toBe('OpenCode Go 5 小时剩余')
  })

  it('Ollama: the real balance and its share of the allowance, same words and bar as Go',()=>{
    const d=diag(view({ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:42,allowanceUsd:60}}),'ollama')
    const [m]=remainMeters('ollama',d)
    expect(m).toMatchObject({name:'套餐',left:70,valueNow:70,value:'剩余 $42.00 / $60.00 · 70%',tone:'ok',
      label:'Ollama Cloud 套餐剩余',valueText:'$42.00 / $60.00，70%'})
    expect(remainSummary('ollama',d)).toBe('剩余 $42.00 / $60.00 · 70%')
  })

  it('Ollama: $0 is a real empty reading; a missing allowance shows the amount without inventing a share or a bar',()=>{
    const zero=diag(view({ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}}),'ollama')
    expect(zero).toMatchObject({state:'exhausted',tag:'额度用完',tone:'warn',realZero:true})
    expect(remainMeters('ollama',zero)[0]).toMatchObject({left:0,value:'剩余 $0.00 / $20.00 · 0%',tone:'warn'})

    const noTotal=diag(view({ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:42}}),'ollama')
    const [m]=remainMeters('ollama',noTotal)
    expect(m!.left).toBeUndefined()
    expect(m!.value).toBe('剩余 $42.00')
    expect(m!.speech).toContain('套餐总额未知')
    expect(m!.value).not.toMatch(/%/)

    const over=diag(view({ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:25,allowanceUsd:20}}),'ollama')
    expect(remainMeters('ollama',over)[0]).toMatchObject({left:100,value:'剩余 $25.00 / $20.00 · 100%'})

    for(const bad of [-1,Number.NaN,'5'] as unknown[]){
      const d=diag(view({ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:bad as number,allowanceUsd:20}}),'ollama')
      expect(remainMeters('ollama',d),String(bad)).toEqual([])
    }
  })

  it('Go: an invalid window percent stays 未知 with no bar value; the others still show',()=>{
    const d=diag(view({go:{eligible:true,checkedAt:T0-5_000,windows:[
      {key:'rolling',percent:150,resetsAt:iso(T0+HOUR),status:'ok'},
      {key:'weekly',percent:-1,resetsAt:iso(T0+2*HOUR),status:'ok'},
      {key:'monthly',percent:40,resetsAt:iso(T0+3*HOUR),status:'ok'},
    ]}}),'go')
    expect(remainMeters('go',d).map(m=>[m.value,m.left])).toEqual([['未知',undefined],['未知',undefined],['剩余 60%',60]])
    expect(remainSummary('go',d)).toBe('本月 剩余 60%')
  })

  it('applies one colour rule to both routes: green, amber ≤25 %, red when empty or refused, grey when stale',()=>{
    expect(remainTone(80,false,false)).toBe('ok')
    // 0.2.16 · both plugins: ≥25 % green, 10–25 % amber, <10 % red, old grey.
    expect(remainTone(25,false,false)).toBe('ok')
    expect(remainTone(24.9,false,false)).toBe('warn')
    expect(remainTone(10,false,false)).toBe('warn')
    expect(remainTone(9.9,false,false)).toBe('warn')
    expect(remainTone(0,false,false)).toBe('warn')
    expect(remainTone(60,true,false)).toBe('warn')
    expect(remainTone(60,false,true)).toBe('mute')

    const pair=(goUsed:number,ollamaUsd:number)=>{
      const v=view({
        go:{eligible:true,checkedAt:T0-5_000,windows:goWindows(goUsed)},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:ollamaUsd,allowanceUsd:20},
      })
      const [g]=remainMeters('go',diag(v,'go')),[o]=remainMeters('ollama',diag(v,'ollama'))
      return [g!.left,g!.tone,o!.left,o!.tone]
    }
    expect(pair(20,16)).toEqual([80,'ok',80,'ok'])
    expect(pair(50,10)).toEqual([50,'ok',50,'ok'])
    expect(pair(80,4)).toEqual([20,'warn',20,'warn'])
    expect(pair(100,0)).toEqual([0,'warn',0,'warn'])
    // Refused by the scheduler is amber on both: Go full (100 % used), Ollama under its $1 floor
    expect(GO_BLOCK_PERCENT).toBe(100)
    expect(OLLAMA_MIN_USD).toBe(1)
    expect(pair(100,0.8)).toEqual([0,'warn',4,'warn'])
  })
})

describe('stale readings · 保留上次可信读数并明确过期，失败不假可用',()=>{
  it('Host stale=true: last good numbers greyed with their own time, never ready',()=>{
    const v=view({go:{
      eligible:false,stale:true,checkedAt:T0-60_000,lastAttemptAt:T0-5_000,reason:'额度查询超时',windows:goWindows(37),
    }})
    const d=diag(v,'go')
    expect(d).toMatchObject({status:{kind:'unread'},tag:'待更新',tone:'mute',expired:true})
    expect(d.checkedText).toBe(clock(T0-60_000))
    const [m]=remainMeters('go',d)
    expect(m).toMatchObject({value:'剩余 63%',tone:'mute',valueText:'63%，待更新'})
  })

  it('a failure with no history shows no number at all and is not 0, unknown-as-ready or a reading time',()=>{
    const d=diag(view({go:{eligible:false,checkedAt:T0-5_000,reason:'额度查询超时'}}),'go')
    expect(d).toMatchObject({state:'unknown',tag:'待更新',tone:'mute',expired:false})
    expect(d.checkedAt).toBeUndefined()
    expect(remainMeters('go',d)).toEqual([])
  })

  it('separates unknown readings from permanent failures, and a good reading after a failed try is simply current',()=>{
    expect(diag(view({ollama:{eligible:false,checkedAt:T0-5_000,reason:'无法确认套餐内额度'}}),'ollama'))
      .toMatchObject({state:'unknown',tag:'待更新'})
    expect(diag(view({go:{eligible:false,checkedAt:T0-5_000,reason:'凭据无效或无权查询额度'}}),'go'))
      .toMatchObject({state:'unavailable',tag:'密钥无效',tone:'bad'})
    const old=diag(view({go:{eligible:true,checkedAt:T0-5_000,lastAttemptAt:T0-50_000,windows:goWindows(10)}}),'go')
    expect(old.state).toBe('ready')
  })
})

describe('statusLine · 唯一状态行：读取时间、需刷新、刷新中、失败与连接',()=>{
  const fresh=view({
    go:{eligible:true,checkedAt:T0-5_000,windows:goWindows(10)},
    ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:10,allowanceUsd:20},
  })
  const base={error:'',viewAt:T0,refreshing:false,failure:null,switching:false}

  it('says when usage was read, as one time or a range',()=>{
    expect(statusLine({...base,view:fresh,diags:both(fresh)})).toEqual({text:'自动更新 · '+clock(T0-5_000),tone:'mute'})
    const apart=view({
      go:{eligible:true,checkedAt:T0-90_000,windows:goWindows(10)},
      ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:10,allowanceUsd:20},
    })
    expect(statusLine({...base,view:apart,diags:both(apart)}).text).toBe('自动更新 · '+clock(T0-5_000))
  })

  it('is the single place for "needs refresh"; it does not repeat the cards\' 已过期 chips',()=>{
    const stale=view({
      go:{eligible:true,checkedAt:T0-300_000,windows:goWindows(10)},
      ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:10,allowanceUsd:20},
    })
    const line=statusLine({...base,view:stale,diags:both(stale)})
    expect(line).toEqual({text:'Go、Ollama 待更新 · '+clock(T0-300_000)+' 的用量 · 稍后自动更新',tone:'mute'})
    expect(line.text).not.toContain('已过期')
    // Which route failed and why is on its card; the line names the stale/failing route
    const failed=view({go:{eligible:false,stale:true,checkedAt:T0-60_000,lastAttemptAt:T0-5_000,reason:'额度查询超时',windows:goWindows(10)}})
    expect(statusLine({...base,view:failed,diags:both(failed)})).toEqual({text:'Go 待更新 · '+clock(T0-60_000)+' 的用量 · 稍后自动更新',tone:'mute'})
    const nothing=view({go:{eligible:false,checkedAt:T0-5_000,reason:'额度查询超时'}})
    expect(statusLine({...base,view:nothing,diags:both(nothing)})).toEqual({text:'Go 待更新 · 没读到用量，会自动再查',tone:'mute'})
  })

  it('covers refreshing, refresh failure, lost connection, loading, no readings and model switching',()=>{
    const d=both(fresh)
    expect(statusLine({...base,view:fresh,diags:d,refreshing:true})).toEqual({text:'正在刷新用量…',tone:'busy'})
    expect(statusLine({...base,view:fresh,diags:d,failure:{kind:'refresh',text:'请稍后重试。'}}).text).toBe('刷新失败：请稍后重试。')
    expect(statusLine({...base,view:fresh,diags:d,error:'x',viewAt:T0-2_000}).text).toBe('连接中断，显示 '+clock(T0-2_000,true)+' 的状态')
    expect(statusLine({...base,view:undefined,diags:undefined}).text).toBe('正在读取线路状态…')
    expect(statusLine({...base,view:undefined,diags:undefined,error:'x'}).text).toBe('未连接')
    const none=view({})
    expect(statusLine({...base,view:none,diags:both(none)}).text).toBe('还没读到用量 · 点右上角「刷新用量」')
    expect(statusLine({...base,view:fresh,diags:d,switching:true}).text).toBe('模型切换中…')
  })
})

describe('pickStatus / activePickIssue · 同一词汇、过期只说一次、并发不是额度',()=>{
  it('auto says 待核实 instead of a third 已过期; a pinned route uses its own chip',()=>{
    const stale=view({
      go:{eligible:true,checkedAt:T0-300_000,windows:goWindows(10)},
      ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:10,allowanceUsd:20},
    })
    const d=both(stale),cap=capacityOf(stale)
    expect(pickStatus('auto',d)).toEqual({tag:'待更新',tone:'mute'})
    expect(pickStatus('go',d)).toEqual({tag:'待更新',tone:'mute'})
    expect(isExpiryIssue(activePickIssue(stale,d,cap,T0))).toBe(true)
    const pinned={...stale,pick:'go' as const}
    expect(activePickIssue(pinned,d,cap,T0)?.kind).toBe('expired')
  })

  it('a pinned empty route is red in the chip and in the issue alike',()=>{
    const v=view({
      go:{eligible:true,checkedAt:T0-5_000,windows:goWindows(10)},
      ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
    },{pick:'ollama'})
    const d=both(v)
    const issue=activePickIssue(v,d,capacityOf(v),T0)
    expect(d.ollama.tone).toBe('warn')
    expect(issue).toMatchObject({kind:'exhausted',tone:'warn',action:{kind:'pick-auto'}})
  })

  it('never derives quota from concurrency: a full route keeps its reading untouched',()=>{
    const meters={go:{eligible:true,checkedAt:T0-5_000,windows:goWindows(15)}}
    const idle=view(meters)
    const busy=view(meters,{endpoints:plan().endpoints.map(e=>({...e,inFlight:2,groupInFlight:2,groupLimit:2,state:'full'}) as EndpointStatus)})
    expect(capacityOf(busy).routes.go.inFlight).toBe(2)
    expect(remainMeters('go',diag(busy,'go'))).toEqual(remainMeters('go',diag(idle,'go')))
    expect(remainMeters('go',diag(busy,'go')).map(m=>m.speech).join()).not.toMatch(/在途|并发/)
  })

  it('订阅满了要排队，自动按钮不写可用；开着官方余额就说会走官方',()=>{
    const full=(official:boolean,over:Partial<Record<string,object>>={})=>{
      const base=plan()
      const p=!official?base:{...base,groups:[...base.groups,{id:'pay',route:'deepseek-api',label:'官方',limit:4}],
        endpoints:[...base.endpoints,{id:'deepseek-api-1',label:'官方',route:'deepseek-api',group:'pay',limit:4,enabled:true,paidApproved:true,providerRef:'deepseek'}]}
      return view({go:{eligible:true,checkedAt:T0-5_000,windows:goWindows(15)},ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:10,allowanceUsd:20}},
        {endpointPlan:p,endpoints:p.endpoints.map(e=>({...e,groupInFlight:0,groupLimit:e.limit,...e.route==='deepseek-api'?{inFlight:0,state:'ready'}:{inFlight:e.limit,state:'full'},...over[e.id]}) as EndpointStatus)})
    }
    const said=(v:LiveViewExt)=>pickStatus('auto',Object.fromEntries(['go','ollama','deepseek-api'].filter(r=>v.endpoints.some(e=>e.route===r)).map(r=>[r,diag(v,r)])),v)
    expect(said(full(false))).toEqual({tag:'已满',tone:'busy'})
    expect(said(full(true))).toEqual({tag:'可能用官方余额扣费',tone:'warn'})
    // 一条用完、一条满了：排队等满的那条，不说用完。
    expect(said(full(false,{'go-1':{inFlight:0,state:'cooldown',reason:'额度用完',retryAtMs:T0+3_600_000}}))).toEqual({tag:'已满',tone:'busy'})
  })
})
