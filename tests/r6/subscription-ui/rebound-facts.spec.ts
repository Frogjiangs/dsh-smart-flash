// @vitest-environment jsdom
/** 同一行换绑 A→B：sessionFacts 不把 B 或辅助请求的账号名/effort/cacheRead 借给仍属 A 的主请求；有匹配回执时保留 A 的字段，新 B 照常显示。纯内存 LiveView。 */
import {describe,expect,it} from 'vitest'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,makeView} from './fixture.tsx'
import {receiptHint,sessionFacts} from './served.ts'
const ID='go-1',A='opencode-go',B='opencode-go-2',A_LABEL='A 账号',B_LABEL='B 账号'
const base=makeView()
const planB={...base.endpointPlan,revision:base.endpointPlan.revision+1,
  endpoints:base.endpointPlan.endpoints.map(e=>e.id===ID?{...e,label:B_LABEL,providerRef:B}:e)}
const view=(over:Record<string,unknown>)=>makeView({endpointPlan:planB,...(over as Partial<LiveViewExt>)})
const dispatch=(over:Record<string,unknown>={})=>({route:'go',endpointId:ID,provider:A,model:'mA',admittedAt:T0-5000,...over})
const receipt=(over:Record<string,unknown>={})=>({route:'go',endpointId:ID,label:A_LABEL,provider:A,state:'ok',at:T0-1000,input:400,output:50,...over})
const aProjection=()=>({active:dispatch({admittedAt:T0}),lastDispatch:dispatch(),lastReceipt:dispatch({state:'ok',input:400,output:50})})
describe('同一行换绑 A→B 后的 sessionFacts',()=>{
  it('不把 B 的账号名、effort、cacheRead 借给仍在途或上次回答的 A',()=>{
    const f=sessionFacts(view({projection:aProjection(),receipts:[
      receipt({provider:B,label:B_LABEL,state:'pending',at:T0+2000,effort:'B_IN_EFFORT'}),
      receipt({provider:B,label:B_LABEL,state:'ok',at:T0+1000,effort:'B_LAST_EFFORT',cacheRead:999}),
    ]}))
    expect(f.inFlight).toMatchObject({route:'go',endpointId:ID,provider:A,state:'pending'})
    expect(f.lastUsed).toMatchObject({route:'go',endpointId:ID,provider:A,state:'ok'})
    expect(f.inFlight?.label).not.toBe(B_LABEL)
    expect(f.inFlight?.effort).not.toBe('B_IN_EFFORT')
    expect(f.lastUsed?.label).not.toBe(B_LABEL)
    expect(f.lastUsed?.effort).not.toBe('B_LAST_EFFORT')
    expect(f.lastUsed?.cacheRead).not.toBe(999)
  })
  it('不把辅助请求的 effort、cacheRead 借给 A',()=>{
    const f=sessionFacts(view({projection:aProjection(),receipts:[
      receipt({provider:A,state:'pending',at:T0+2000,auxiliary:true,effort:'AUX_IN_EFFORT'}),
      receipt({provider:A,state:'ok',at:T0+1000,auxiliary:true,effort:'AUX_LAST_EFFORT',cacheRead:777}),
    ]}))
    expect(f.inFlight).toMatchObject({provider:A,state:'pending'})
    expect(f.lastUsed).toMatchObject({provider:A,state:'ok'})
    expect(f.inFlight?.label).not.toBe(B_LABEL)
    expect(f.inFlight?.effort).not.toBe('AUX_IN_EFFORT')
    expect(f.lastUsed?.label).not.toBe(B_LABEL)
    expect(f.lastUsed?.effort).not.toBe('AUX_LAST_EFFORT')
    expect(f.lastUsed?.cacheRead).not.toBe(777)
  })
  it('缺少匹配回执时不显示当前 B 的 label',()=>{
    const f=sessionFacts(view({projection:aProjection(),receipts:[]}))
    expect(f.inFlight?.provider).toBe(A)
    expect(f.lastUsed?.provider).toBe(A)
    expect(f.inFlight?.label).not.toBe(B_LABEL)
    expect(f.lastUsed?.label).not.toBe(B_LABEL)
  })
  it('同一主请求的 A 回执足够时保留 A 的账号名与附加字段',()=>{
    const f=sessionFacts(view({projection:aProjection(),receipts:[
      receipt({provider:A,label:A_LABEL,state:'pending',at:T0,effort:'A_IN_EFFORT'}),
      receipt({provider:A,label:A_LABEL,state:'ok',at:T0-5000,effort:'A_LAST_EFFORT',cacheRead:321}),
    ]}))
    expect(f.inFlight).toMatchObject({provider:A,label:A_LABEL,effort:'A_IN_EFFORT',state:'pending'})
    expect(f.lastUsed).toMatchObject({provider:A,label:A_LABEL,effort:'A_LAST_EFFORT',cacheRead:321,state:'ok',input:400,output:50})
  })
  it('新 B 的投影正常显示 B 的账号名与附加字段',()=>{
    const f=sessionFacts(view({projection:{
      active:dispatch({provider:B,model:'mB',admittedAt:T0}),
      lastDispatch:dispatch({provider:B,model:'mB'}),
      lastReceipt:dispatch({provider:B,model:'mB',state:'ok',input:400,output:50}),
    },receipts:[
      receipt({provider:B,label:B_LABEL,state:'pending',at:T0,effort:'NEW_IN_EFFORT'}),
      receipt({provider:B,label:B_LABEL,state:'ok',at:T0-5000,effort:'NEW_LAST_EFFORT',cacheRead:456}),
    ]}))
    expect(f.inFlight).toMatchObject({provider:B,label:B_LABEL,effort:'NEW_IN_EFFORT',state:'pending'})
    expect(f.lastUsed).toMatchObject({provider:B,label:B_LABEL,effort:'NEW_LAST_EFFORT',cacheRead:456,state:'ok'})
  })
})

it('旧拒绝不借换绑后账号的新错误来解释',()=>{
  const changed=view({})
  const ep=changed.endpoints.find(e=>e.id===ID)!
  ep.reason='HTTP_401'
  const text=receiptHint({route:'go',endpointId:ID,provider:A,state:'refused'},changed)
  expect(text).toContain('后来换过账号')
  expect(text).not.toMatch(/限流|密钥无效/)
  expect(receiptHint({route:'go',endpointId:ID,provider:B,state:'refused'},changed)).toContain('密钥无效')
})
