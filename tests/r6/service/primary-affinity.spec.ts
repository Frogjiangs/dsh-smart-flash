import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultEndpoints, type EndpointConfig } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines, type Target, type AcquireOptions } from '../../../subscription/lines.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'

const active: Lines[]=[]
afterEach(()=>{for(const l of active.splice(0))l.dispose();vi.useRealTimers()})
const ok={state:'ok',usage:{inputTokens:265000,outputTokens:60},metrics:{ttftMs:420}} as const
const signal=()=>AbortSignal.timeout(3000)
async function fixture(initialLeft?: Record<string, number>) {
  // 固定非峰时（周三世界时 20 点），避免全天候时钟漂移触发 2× 峰时切线。
  vi.useFakeTimers({now:Date.UTC(2026,11,16,20),toFake:['Date']})
  const left:Record<string,number>={...{'go-1':99,'ollama-1':70,'ol-2':67},...initialLeft}
  let plan=defaultEndpoints()
  const source=plan.endpoints.find(e=>e.id==='ollama-1')!
  plan={...plan,groups:[...plan.groups,{...plan.groups.find(g=>g.id===source.group)!,id:'ol-two',label:'Ollama B'}],
    endpoints:[...plan.endpoints,{...source,id:'ol-2',group:'ol-two',providerRef:'ollama-cloud-2',label:'B'}]}
  const target=(ep:EndpointConfig):Target=>({
    route:ep.route,provider:ep.providerRef??(ep.route==='go'?'opencode-go':'ollama-cloud'),
    model:ep.route==='go'?'deepseek-v4.1-flash':'deepseek-v4.1-flash:1214',baseURL:'https://test.invalid',
  })
  const check=async(ep:EndpointConfig):Promise<LiveBinding>=>({
    ...target(ep),eligible:true,checkedAt:Date.now(),account:'fake-'+ep.id,
    windows:[{key:'month',percent:100-(left[ep.id]??0),resetsAt:new Date(Date.now()+86400000*12).toISOString(),status:'ok'}],
  })
  const lines=new Lines({store:{read:()=>structuredClone(plan),save:p=>{plan=structuredClone(p);return structuredClone(plan)}},registry:DEFAULT_REGISTRY,target,check})
  active.push(lines)
  const refresh=()=>lines.refresh(signal())
  await refresh()
  const take=async (id:string,opts:Partial<AcquireOptions>={},prefer?:string,purpose?:string)=>{
    const a=await lines.acquire(id,signal(),prefer,purpose,{primary:true,...opts})
    expect(a.billing).toBe('subscription')
    expect(a.admit()).toBe(true)
    return a
  }
  const sent=async(id:string,opts:Partial<AcquireOptions>={},prefer?:string)=>{
    const a=await take(id,opts,prefer)
    a.finish(ok)
    return a.endpointId
  }
  return {lines,left,refresh,take,sent}
}

describe('0.5.0 · 给主对话选账号（无厂商特权，按余量均衡）',()=>{
  it('主会话按余量选账号（废除 ollamaFirst 厂商特权），同会话不逐笔平均，近额账号供新对话轮用',async()=>{
    const {lines,sent}=await fixture()
    const first=await sent('owner')
    expect(first).toBe('go-1')
    for(let i=0;i<4;i++)expect(await sent('owner')).toBe(first)
    expect(lines.view('owner').capacity?.totalInFlight).toBe(0)
    expect(lines.isOfficialEnabled()).toBe(false)

    // 余量相近（90% 档内）：新对话轮用另一账号，老对话仍稳定留住原号
    const pair=await fixture({'go-1':95,'ollama-1':92,'ol-2':40})
    expect(await pair.sent('a')).toBe('go-1')
    expect(await pair.sent('b')).toBe('ollama-1')
    expect(await pair.sent('a')).toBe('go-1')
  })
  it('移除 checkpoint-choice 后压缩前后均保持健康原号，仅原号不可用时换号并稳定留住',async()=>{
    const {sent,left,refresh,take}=await fixture()
    expect(await sent('long')).toBe('go-1')
    left['go-1']=64
    await refresh()
    expect(await sent('long',{afterCheckpoint:true})).toBe('go-1')
    left['go-1']=20
    await refresh()
    expect(await sent('long')).toBe('go-1')
    expect(await sent('long',{afterCheckpoint:true},'opencode-go')).toBe('go-1')
    // 原号遇限流冷却后切换到余量更高的 ollama-1，即使原号恢复后也不来回跳
    const hit=await take('long')
    expect(hit.endpointId).toBe('go-1')
    hit.finish({state:'refused',reason:'rate',retryMs:60000})
    expect(await sent('long')).toBe('ollama-1')
    left['go-1']=90
    await refresh()
    expect(await sent('long')).toBe('ollama-1')
  })
  it('子请求首笔沿用订阅策略，压缩和手选都不能把手选 Go 改成 Ollama',async()=>{
    const {lines,sent}=await fixture()
    expect(await sent('child',{primary:false,background:true})).toBe('go-1')
    lines.pick('manual','go','user')
    expect(await sent('manual',{afterCheckpoint:true})).toBe('go-1')
    expect(await sent('manual')).toBe('go-1')
  })
  it('上游要求冷却时记下来源，切换后不因旧账号恢复就来回跳',async()=>{
    const {lines,take,sent,refresh}=await fixture()
    const a=await take('long')
    expect(a.endpointId).toBe('go-1')
    a.finish({state:'refused',reason:'rate',retryMs:60000})
    const ep=lines.view('long').endpoints.find(x=>x.id==='go-1')!
    expect(ep.status?.source).toBe('provider')
    expect(ep.retryAtMs).toBeGreaterThan(Date.now()+50000)
    expect(await sent('long')).toBe('ollama-1')
    await refresh()
    expect(await sent('long')).toBe('ollama-1')
  })
  it('取消或未发送的改派，不改写最近成功账号，未发送不改绑',async()=>{
    const {lines,sent,take}=await fixture()
    expect(await sent('owner')).toBe('go-1')
    const switched=await take('owner',{avoidEndpoints:['go-1']})
    expect(switched.endpointId).toBe('ollama-1')
    switched.finish({state:'cancelled'})
    expect(lines.view('owner').preferredEndpoint).toBe('go-1')
    const late=await lines.acquire('owner',signal(),undefined,undefined,{primary:true,avoidEndpoints:['go-1']})
    expect(late.endpointId).toBe('ollama-1')
    late.finish({state:'unsent'})
    expect(await sent('owner')).toBe('go-1')
  })
  it('辅助请求走其他线路也不改写主会话的账号',async()=>{
    const {lines,sent,take}=await fixture()
    expect(await sent('owner')).toBe('go-1')
    const title=await take('owner',{excludeEndpoints:['go-1']},undefined,'session-title')
    expect(title.endpointId).not.toBe('go-1')
    title.finish(ok)
    expect(lines.view('owner').preferredEndpoint).toBe('go-1')
    expect(await sent('owner')).toBe('go-1')
  })
  it('本地退避不会冒充上游通知，释放席位后没有空占',async()=>{
    const {lines,take}=await fixture()
    const req=await take('local')
    req.finish({state:'refused',reason:'rate'})
    const view=lines.view('local')
    expect(view.endpoints.find(x=>x.id===req.endpointId)?.status?.source).toBe('router')
    expect(view.capacity?.totalInFlight).toBe(0)
    expect(view.receipts.at(-1)?.refusal).toBe('rate')
  })
})
