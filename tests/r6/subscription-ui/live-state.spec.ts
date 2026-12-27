/** F06 · pure state, meter freshness, multi-endpoint capacity, and main-vs-auxiliary separation tests. */
import {describe,expect,it} from 'vitest'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import {asLiveView,errorText,safeText,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {activePickIssue,capacityOf,diagnoseRouteMeter,receiptHint,sessionFacts} from './served.ts'

/** 主对话的线路：在跑的那条，没有就是上次用的那条，不算辅助请求。 */
const actualRoute=(v:LiveViewExt)=>{const f=sessionFacts(v);return (f.inFlight??f.lastUsed)?.route}

const T0=Date.UTC(2026,11,16,8,0,0)
const iso=(ms:number)=>new Date(ms).toISOString()

it('uses the host combined cap, rather than summing both parents',()=>{
  const cap=capacityOf(asLiveView(makeView({capacity:{
    totalLimit:12,totalEffectiveLimit:3,
  }})))
  expect(cap.totalEffectiveLimit).toBe(3)
})

function basePlan(over:Partial<EndpointPlan>={}):EndpointPlan {
  return {
    revision:1,
    groups:[
      {id:'go-main',route:'go',label:'Go 主组',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3},
      {id:'official-main',route:'official',label:'官方占位',limit:1},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主接入',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'ollama-1',label:'Ollama 主接入',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
    ],
    ...over,
  }
}

function statusesOf(plan:EndpointPlan,over:Record<string,Partial<EndpointStatus>&{reason?:string;checkState?:string;probing?:true}>={}):EndpointStatus[] {
  return plan.endpoints.map(e=>{
    const g=plan.groups.find(x=>x.id===e.group)
    return {
      ...e,inFlight:0,groupInFlight:0,groupLimit:g?.limit??0,
      state:e.enabled?'ready':'disabled',
      ...(over[e.id]??{}),
    } as EndpointStatus
  })
}

function makeView(over:Partial<LiveViewExt>={}):LiveViewExt {
  const endpointPlan=over.endpointPlan??basePlan()
  return {
    endpointPlan,
    endpoints:over.endpoints??statusesOf(endpointPlan),
    pick:'auto',
    meters:{},
    receipts:[],
    ...over,
  }
}

describe('隐私脱敏',()=>{
  it('redacts/rejects URLs, credentials, user paths, and simulation wording in safeText/errorText',()=>{
    expect(safeText('正常提示')).toBe('正常提示')
    expect(safeText('Bearer sk-1234567890')).toBeUndefined()
    expect(safeText('https://opencode.ai/v1')).toBeUndefined()
    expect(safeText('读取 C:\\Users\\alice\\secret.json 失败')).toBeUndefined()
    expect(safeText('读取 /Users/bob/key 失败')).toBeUndefined()
    expect(safeText('这是模拟数据')).toBeUndefined()
    expect(errorText(Object.assign(new Error('raw'),{code:'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'}),'fallback')).toContain('智能订阅没有启用')
    expect(errorText(new Error('failed at C:\\Users\\alice\\a.json'),'安全回退')).toBe('安全回退')
  })
})

describe('sessionFacts · 区分上次使用、在途、下次选择与辅助请求',()=>{
  it('never treats view.active as in-flight',()=>{
    const view=makeView({
      pick:'auto',
      active:'go-1',
      receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0,input:120,output:30}],
    })
    const facts=sessionFacts(view)
    expect(facts.inFlight).toBeUndefined()
    expect(facts.lastUsed).toMatchObject({route:'go',endpointId:'go-1',state:'ok',input:120,output:30})
    expect(facts.nextPick).toBe('auto')
    expect(actualRoute(view)).toBe('go')
  })

  it('takes nothing from view.active when no request was made',()=>{
    const view=makeView({active:'ollama-1',receipts:[]})
    const facts=sessionFacts(view)
    expect(facts.inFlight).toBeUndefined()
    expect(facts.lastUsed).toBeUndefined()
    expect(actualRoute(view)).toBeUndefined()
  })

  it('separates pending main receipt (in-flight), settled main receipt (last-used), and different next pick',()=>{
    const view=makeView({
      pick:'ollama',
      active:'go-1',
      receipts:[
        {route:'ollama',endpointId:'ollama-1',label:'Ollama 主接入',provider:'ollama-cloud',state:'ok',at:T0-10_000,input:50,output:12},
        {route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'pending',at:T0},
      ],
    })
    const facts=sessionFacts(view)
    expect(facts.inFlight).toMatchObject({route:'go',endpointId:'go-1',state:'pending'})
    expect(facts.lastUsed).toMatchObject({route:'ollama',endpointId:'ollama-1',state:'ok'})
    expect(facts.nextPick).toBe('ollama')
    expect(actualRoute(view)).toBe('go')
  })

  it('keeps auxiliary requests (auxiliary/projection.auxiliary) out of main in-flight and last-used',()=>{
    const legacyAux=makeView({
      pick:'auto',
      receipts:[
        {route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-2000,input:90,output:15},
        {route:'ollama',endpointId:'ollama-1',label:'Ollama 主接入',provider:'ollama-cloud',state:'pending',at:T0,auxiliary:true},
      ],
    })
    const f1=sessionFacts(legacyAux)
    expect(f1.inFlight).toBeUndefined()
    expect(f1.lastUsed).toMatchObject({route:'go',endpointId:'go-1',state:'ok'})
    expect(f1.auxiliaryInFlight).toMatchObject({route:'ollama',endpointId:'ollama-1'})
    expect(actualRoute(legacyAux)).toBe('go')

    const projectedAux=makeView({
      pick:'ollama',
      active:'ollama-1', // legacy router.view.active was touched by title call
      projection:{
        lastDispatch:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-5000},
        lastReceipt:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-5000,state:'ok',input:300,output:40},
        auxiliary:{
          active:{route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',model:'deepseek-v4.1-flash:1214',admittedAt:T0},
        },
      },
      receipts:[
        {route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-5000,input:300,output:40},
        {route:'ollama',endpointId:'ollama-1',label:'Ollama 主接入',provider:'ollama-cloud',state:'pending',at:T0},
      ],
    })
    const f2=sessionFacts(projectedAux)
    expect(f2.inFlight).toBeUndefined()
    expect(f2.lastUsed).toMatchObject({route:'go',endpointId:'go-1',state:'ok'})
    expect(f2.auxiliaryInFlight).toMatchObject({route:'ollama',endpointId:'ollama-1'})
    expect(actualRoute(projectedAux)).toBe('go')
  })

  it('never tells the user to blindly resend on an unknown main receipt',()=>{
    const hint=receiptHint({route:'go',endpointId:'go-1',state:'unknown'})
    expect(hint).toContain('请先看对话里有没有回答')
    expect(hint).not.toContain('立即重发')
  })
})

describe('diagnoseRouteMeter · 未知、过期、真实零、禁用严格分明',()=>{
  it('marks route with all endpoints disabled as disabled (not unknown)',()=>{
    const plan=basePlan({
      endpoints:basePlan().endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e),
    })
    const view=makeView({endpointPlan:plan})
    const go=diagnoseRouteMeter(view,'go',T0)
    expect(go.state).toBe('disabled')
    expect(go.tag).toBe('已停用')
  })

  it('marks absent meter as unknown without fabricating 0',()=>{
    const view=makeView({meters:{}})
    const go=diagnoseRouteMeter(view,'go',T0)
    const ol=diagnoseRouteMeter(view,'ollama',T0)
    expect(go.state).toBe('unknown')
    expect(go.windows).toEqual([])
    expect(ol.state).toBe('unknown')
    expect(ol.includedUsd).toBeUndefined()
  })

  it('keeps real 0% on Go and real $0.00 on Ollama distinct from unknown',()=>{
    const view=makeView({
      meters:{
        go:{
          eligible:true,checkedAt:T0-5_000,
          windows:[
            {key:'rolling',percent:0,resetsAt:iso(T0+3_600_000),status:'ok'},
            {key:'weekly',percent:12,resetsAt:iso(T0+86_400_000),status:'ok'},
            {key:'monthly',percent:0,resetsAt:iso(T0+86_400_000*10),status:'ok'},
          ],
        },
        ollama:{
          eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE',
        },
      },
    })
    const go=diagnoseRouteMeter(view,'go',T0)
    expect(go.state).toBe('ready')
    expect(go.windows.map(w=>[w.name,w.percent])).toEqual([['5 小时',0],['本周',12],['本月',0]])

    const ol=diagnoseRouteMeter(view,'ollama',T0)
    expect(ol.state).toBe('exhausted')
    expect(ol.realZero).toBe(true)
    expect(ol.includedUsd).toBe(0)
    expect(ol.tag).toBe('额度用完')
  })

  it('never shows an expired reading as ready (rolled window, two refreshes missed, or explicit stale)',()=>{
    const rolled=makeView({
      meters:{
        go:{
          eligible:true,checkedAt:T0-5_000,
          windows:[{key:'rolling',percent:25,resetsAt:iso(T0-1_000),status:'ok'}],
        },
      },
    })
    expect(diagnoseRouteMeter(rolled,'go',T0)).toMatchObject({state:'expired',tag:'待更新',expired:true})

    const pastNormalTtl=makeView({
      meters:{
        go:{
          eligible:true,checkedAt:T0-120_000-1_000,
          windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}],
        },
      },
    })
    expect(diagnoseRouteMeter(pastNormalTtl,'go',T0)).toMatchObject({state:'expired',tag:'待更新',expired:true})

    // Nearly used up and half a minute old is still the current reading: the service refreshes every minute.
    const nearEdge=makeView({
      meters:{
        go:{
          eligible:true,checkedAt:T0-30_000-1_000,
          windows:[{key:'rolling',percent:80,resetsAt:iso(T0+3_600_000),status:'ok'}],
        },
      },
    })
    expect(diagnoseRouteMeter(nearEdge,'go',T0)).toMatchObject({state:'ready',tag:'可用',expired:false})

    // Permanent config error past TTL stays unavailable (actionable), not merely expired
    const configErr=makeView({
      meters:{
        ollama:{eligible:false,checkedAt:T0-300_000,reason:'NOT_CONFIGURED'},
      },
    })
    expect(diagnoseRouteMeter(configErr,'ollama',T0)).toMatchObject({state:'unavailable',tag:'密钥无效',tone:'bad'})
  })
})

describe('capacityOf & activePickIssue · 多接入点、额度组与母商有效并发上限',()=>{
  it('caps shared group at group limit (extra keys do not double concurrency); no parent or total cap of its own (0.3.0)',()=>{
    const plan:EndpointPlan={
      revision:3,
      groups:[
        {id:'go-shared',route:'go',label:'Go 共享组',limit:2},
        {id:'go-indep',route:'go',label:'Go 独立组',limit:8},
        {id:'ol-g1',route:'ollama',label:'Ollama A',limit:6},
        {id:'ol-g2',route:'ollama',label:'Ollama B',limit:6},
        {id:'official-main',route:'official',label:'官方占位',limit:1},
      ],
      endpoints:[
        {id:'go-a',label:'Go A',route:'go',group:'go-shared',limit:2,enabled:true,providerRef:'go-a'},
        {id:'go-b',label:'Go B',route:'go',group:'go-shared',limit:2,enabled:true,providerRef:'go-b'},
        {id:'go-c',label:'Go C',route:'go',group:'go-indep',limit:8,enabled:true,providerRef:'go-c'},
        {id:'ol-a',label:'Ollama A',route:'ollama',group:'ol-g1',limit:6,enabled:true,providerRef:'ol-a'},
        {id:'ol-b',label:'Ollama B',route:'ollama',group:'ol-g2',limit:6,enabled:true,providerRef:'ol-b'},
        {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
      ],
    }
    const view=makeView({
      endpointPlan:plan,
      endpoints:statusesOf(plan,{
        'go-a':{inFlight:1,groupInFlight:2,state:'full'},
        'go-b':{inFlight:1,groupInFlight:2,state:'full'},
        'ol-a':{inFlight:2,groupInFlight:2,state:'ready'},
      }),
    })
    const cap=capacityOf(view)
    // Shared group has 2 endpoints x limit 2 = 4, but group cap is 2 -> effectiveLimit = 2, shared = true!
    const shared=cap.routes.go.groups.find(g=>g.id==='go-shared')!
    expect(shared.effectiveLimit).toBe(2)
    expect(shared.shared).toBe(true)
    expect(shared.inFlight).toBe(2)
    // Parent Go: 2 + 8 = 10 configured, and 10 it stays: the panel has no parent cap of its own (it used to show 8).
    expect(cap.routes.go.configuredLimit).toBe(10)
    expect(cap.routes.go.effectiveLimit).toBe(10)
    expect(cap.routes.go.cappedBySafety).toBe(false)
    expect(cap.routes.ollama.effectiveLimit).toBe(12)
    expect(cap.routes.ollama.cappedBySafety).toBe(false)
    // Total: 10 + 12 = 22, no total cap of its own (it used to be held to 12); only the owner's cap holds it lower.
    expect(cap.totalEffectiveLimit).toBe(22)
    expect(cap.totalInFlight).toBe(4)
  })

  it('offers actionable pick-auto recovery when pinned route is exhausted while the other route is ready',()=>{
    const view=makeView({
      pick:'ollama',
      meters:{
        go:{
          eligible:true,checkedAt:T0-5_000,
          windows:[{key:'rolling',percent:10,resetsAt:iso(T0+3_600_000),status:'ok'}],
        },
        ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
      },
    })
    const diags={go:diagnoseRouteMeter(view,'go',T0),ollama:diagnoseRouteMeter(view,'ollama',T0)}
    const issue=activePickIssue(view,diags,capacityOf(view),T0)
    expect(issue?.summary).toContain('$0.00')
    expect(issue?.action).toEqual({kind:'pick-auto',label:'切回自动'})
  })

  it('keeps the first try after a rest (限流中) apart from full concurrency in capacityOf',()=>{
    const plan=basePlan()
    const view=makeView({
      endpointPlan:plan,
      endpoints:statusesOf(plan,{
        'go-1':{inFlight:2,groupInFlight:2,state:'full'},
        'ollama-1':{inFlight:1,groupInFlight:1,state:'full',reason:'刚连续出错，正在用 1 个请求试探恢复'},
      }),
    })
    const cap=capacityOf(view)
    expect(cap.routes.ollama.endpoints.map(e=>e.status?.kind)).toEqual(['rate'])
    expect(cap.routes.go.endpoints.map(e=>e.status?.kind)).toEqual(['full'])
    expect(cap.anyIssue).toBe(true)
  })
})
