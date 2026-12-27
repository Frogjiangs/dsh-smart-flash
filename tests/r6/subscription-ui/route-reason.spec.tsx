// @vitest-environment jsdom
/**
 * 0.4.25 · 看懂换账号（真实 Dock/面板，纯内存视图，不触网、不读写真实会话）：
 * - 最近的请求只显示宿主随当笔记下的选路说明，排在用量和拒绝原因之后。
 * - 没记下的那笔不写。辅助、未发出、官方从来不记，见 service/route-reason。
 * - 后来的线路状态、首选或手选不能改写或补出过去的说明。
 * - 首屏分开说正在用的账号和首选账号，一致时只说一句。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {sessionFacts} from './served.ts'
import {T0,cleanups,click,goUsed,makeView,mountDock,plan3,planWithOfficial,setViewport,statusesOf,view3,visibleText} from './fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

type BaseReceipt=LiveViewExt['receipts'][number]
/** routeReason 按 unknown 传入：同一份题在旧版也能执行并显示失败。 */
type Row=Partial<Omit<BaseReceipt,'routeReason'>>&{routeReason?:unknown}

const REASONS:[string,string][]=[
  ['first','自动分配'],
  ['retained','沿用原账号'],
  ['manual','按指定线路'],
  ['checkpoint','压缩后重选'],
  ['wait-expired','等不到空位，换了别的订阅'],
  ['retry','上次没成功，换到这个账号'],
  ['unavailable','原账号用不了，换到这个账号'],
]

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const go=(secondsAgo:number,over:Row={}):Row=>({
  route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-secondsAgo*1000,input:100,output:20,...over,
})
const view=(rows:Row[],over:Partial<LiveViewExt>={})=>asLiveView(makeView({receipts:rows as unknown as BaseReceipt[],...over}))
const squash=(s:string|null|undefined)=>(s??'').replace(/\s+/g,' ').trim()

async function open(v:LiveViewExt){
  const dock=await mountDock(container,v)
  await click(dock.trigger())
  const panel=dock.panel()!
  const rows=[...panel.querySelectorAll<HTMLElement>('[data-sfl="receipts"] li')]
  const text=(name:string)=>{
    const el=panel.querySelector(`[data-sfl="${name}"]`)
    return el?squash(visibleText(el)):undefined
  }
  return {dock,panel,rows,why:rows.map(r=>squash(r.querySelector('[data-sfl="route-reason"]')?.textContent)||undefined),
    now:text('session-now'),preferred:text('session-account')}
}

describe('最近的请求 · 当笔选路说明',()=>{
  it('八种已记录的原因各有自己的短句，没记录的那笔不写',async()=>{
    const {rows,why}=await open(view([...REASONS.map(([routeReason],i)=>go(i+1,{routeReason})),go(99)]))
    expect(why).toEqual([...REASONS.map(([,text])=>text),undefined])
    expect(rows.at(-1)!.querySelector('[data-sfl="route-reason"]')).toBeNull()
    // 360 宽的说明列约 250px，12px 字放得下 20 个全角字。
    for(const [,text] of REASONS)expect(text.length).toBeLessThanOrEqual(16)
  })

  it('在跑和各种已发出的结果都保留说明，用量和拒绝原因排在前面',async()=>{
    const {rows,why}=await open(view([
      go(1,{state:'pending',input:undefined,output:undefined,routeReason:'retry'}),
      go(2,{state:'refused',refusal:'rate',routeReason:'retained'}),
      go(3,{state:'unknown',routeReason:'checkpoint'}),
      go(4,{state:'cancelled',routeReason:'manual'}),
    ]))
    expect(why.every(Boolean)).toBe(true)
    expect(squash(rows[0]!.querySelector('.sfl-receipt-tokens')!.textContent)).toBe('上次没成功，换到这个账号')
    expect(rows[0]!.textContent).not.toContain('没收到用量')
    expect(squash(rows[1]!.querySelector('.sfl-receipt-tokens')!.textContent))
      .toBe('原因：限流中 输入 100 · 输出 20 沿用原账号')
    // 异常仍是警示色，说明不抢。
    expect(rows[1]!.querySelector('.sfl-warn-text')!.textContent).toContain('限流')
    expect(rows[1]!.querySelector('[data-sfl="route-reason"]')!.closest('.sfl-warn-text')).toBeNull()
  })

  it('后来的手选、首选和线路故障不改写也不补出过去的说明',async()=>{
    const rows=[go(1,{routeReason:'retained'}),go(2),go(3,{routeReason:'first'})]
    const calm=await open(view(rows,{preferredEndpoint:'go-1'}))
    expect(calm.why).toEqual(['沿用原账号',undefined,'自动分配'])
    calm.dock.unmount()
    const plan=makeView().endpointPlan
    const later=await open(view(rows,{
      pick:'ollama',picked:{by:'user',at:T0-500},
      endpoints:statusesOf(plan,{'go-1':{state:'cooldown',reason:'被限流'} as never}),
    }))
    expect(later.why).toEqual(calm.why)
  })

  it('筛选和展开沿用同一说明，不发送命令，缓存汇总仍在',async()=>{
    const {dock,panel}=await open(view([
      go(1,{state:'refused',refusal:'rate',routeReason:'retry'}),
      ...Array.from({length:12},(_,i)=>go(i+2,{cacheRead:50,routeReason:'retained'})),
    ]))
    const before=dock.sent.length
    expect(panel.querySelector('[data-sfl="session-metrics"]')).toBeTruthy()
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="receipt-more"]')!)
    expect(panel.querySelectorAll('[data-sfl="route-reason"]')).toHaveLength(13)
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="receipt-filter-issues"]')!)
    expect([...panel.querySelectorAll('[data-sfl="route-reason"]')].map(e=>squash(e.textContent))).toEqual(['上次没成功，换到这个账号'])
    expect(dock.sent).toHaveLength(before)
  })
})

describe('首屏 · 正在用和首选',()=>{
  const meters={a:goUsed(10,20,30),b:goUsed(5,10,10),c:goUsed(0,0,0)}
  const on=(endpointId:string,over:Row={}):Row=>{
    const e=plan3().endpoints.find(x=>x.id===endpointId)!
    return {route:e.route,endpointId,label:e.label,provider:e.providerRef!,state:'ok',at:T0-1000,input:100,output:20,...over}
  }
  const pending=(id:string,over:Row={})=>on(id,{state:'pending',input:undefined,output:undefined,...over})
  const v3=(rows:Row[],over:Partial<LiveViewExt>={},status:Parameters<typeof view3>[2]={})=>
    asLiveView(view3(meters,{receipts:rows as unknown as BaseReceipt[],preferredEndpoint:'ol-11',...over},status))

  it('正在用的不是首选时分两句说，附上当笔原因，并说明首选何时变',async()=>{
    const {now,preferred,panel}=await open(v3([pending('go-b1',{routeReason:'retry'}),on('ol-11',{at:T0-9000})]))
    expect(now).toBe('本会话正在用 OpenCode Go · 备用（上次没成功，换到这个账号）。')
    expect(preferred).toBe('首选账号还是 Ollama Cloud · Ollama 1，这次成功后才换。')
    // 都在线路和余量这一节，不用往下找。
    const first=panel.querySelector('[data-sfl="pick-section"]')!
    expect(first.contains(panel.querySelector('[data-sfl="session-now"]'))).toBe(true)
    expect(first.contains(panel.querySelector('[data-sfl="session-account"]'))).toBe(true)
  })

  it('正在用的就是首选时只说一句，自己占满并发也不说要等位',async()=>{
    const {now,preferred,panel}=await open(v3([pending('ol-11',{routeReason:'retained'})],{},{'ol-11':{state:'full',inFlight:3}}))
    expect(now).toBe('本会话正在用 Ollama Cloud · Ollama 1（沿用原账号），也是首选账号。')
    expect(preferred).toBeUndefined()
    expect(visibleText(panel.querySelector('[data-sfl="pick-section"]')!)).not.toContain('等空位')
  })

  it('空闲时只说首选。上次用了别的账号就点明，用的是同一个就不重复',async()=>{
    const moved=await open(v3([on('go-b1',{state:'refused',refusal:'rate',routeReason:'wait-expired'})]))
    expect(moved.now).toBeUndefined()
    expect(moved.preferred).toBe('本会话首选 Ollama Cloud · Ollama 1。上次请求用的是 OpenCode Go · 备用。空闲时不占名额。')
    moved.dock.unmount()
    const same=await open(v3([on('ol-11')],{},{'ol-11':{state:'full',inFlight:3}}))
    expect(same.preferred).toBe('本会话首选 Ollama Cloud · Ollama 1。已满，后面的消息要等空位。')
  })

  it('已经换线接着处理时，保留上笔限流信息，不能提示用户再发一遍',async()=>{
    const first=on('ol-11',{state:'refused',refusal:'rate',at:T0-6000})
    const {panel}=await open(v3([pending('go-b1',{routeReason:'retry'}),first]))
    const last=panel.querySelector('[data-sfl="last-used"]')!
    expect(visibleText(last)).toContain('限流')
    expect(visibleText(last)).toContain('正在换一条线路重试')
    expect(visibleText(last)).not.toMatch(/稍后再发|换一条线路。/)
  })

  it('上笔结果未知且系统在换线时，先等当前结果，不提示重发',async()=>{
    const {panel}=await open(v3([pending('go-b1',{routeReason:'retry'}),on('ol-11',{state:'unknown',at:T0-6000})]))
    const last=visibleText(panel.querySelector('[data-sfl="last-used"]')!)
    expect(last).toContain('结果未知')
    expect(last).toContain('正在换一条线路重试')
    expect(last).not.toContain('没有再重发')
  })

  it('「下一条用它」和蓝格子标这个会话自己的账号；它用不了时，才标会换去的那个',async()=>{
    const nextAuto={group:'ol-2',route:'ollama',label:'Ollama 2',reason:'本月还剩 88%，剩得最多'} as never
    const marked=(at:ParentNode)=>[...at.querySelectorAll('[data-sfl-account]')]
      .filter(e=>e.querySelector('[data-sfl="account-word"]')?.textContent==='下一条用它').map(e=>e.getAttribute('data-sfl-account'))
    const own=await open(v3([on('ol-11')],{nextAuto}))
    expect(own.preferred).toContain('Ollama 1')
    expect(marked(own.panel)).toEqual(['ol-1'])
    expect(own.panel.querySelector('[data-sfl-account="ol-1"] .sfl-sr')?.textContent).toContain('下一条用它')
    own.dock.unmount()
    const moved=await open(v3([on('ol-11')],{nextAuto},{'ol-11':{state:'cooldown',reason:'被限流',retryAtMs:T0+60_000} as never}))
    expect(marked(moved.panel)).toEqual(['ol-2'])
  })

  it('重启后沿用原账号的提示来自本笔回执，不从旧的首选或未发出的尝试推断',async()=>{
    const current=await open(v3([pending('ol-11',{routeReason:'retained'})]))
    expect(current.now).toContain('沿用原账号')
    expect(current.why).toEqual(['沿用原账号'])
    current.dock.unmount()
    const stale=await open(v3([pending('ol-11'),on('go-b1',{state:'unsent'})]))
    expect(stale.now).not.toContain('沿用')
    expect(stale.why).toEqual([undefined,undefined])
  })

  it('没有首选时仍说正在用的账号，下一个新对话的建议不冒充本会话',async()=>{
    const {now,preferred,panel}=await open(v3([pending('go-a1',{routeReason:'first'})],{
      preferredEndpoint:undefined,nextAuto:{group:'ol-2',route:'ollama',label:'Ollama 2',reason:'本月还剩 88%，剩得最多'} as never,
    }))
    expect(now).toBe('本会话正在用 OpenCode Go · 主号（自动分配）。')
    expect(preferred).toBeUndefined()
    expect(panel.querySelector('[data-sfl="auto-next"]')!.textContent).toContain('新对话先用 Ollama 2')
  })

  it('手选线路时说清是哪个账号，不出现首选',async()=>{
    const {now,preferred}=await open(v3([pending('go-b1',{routeReason:'manual'})],{pick:'go'}))
    expect(now).toBe('本会话正在用 OpenCode Go · 备用（按指定线路）。')
    expect(preferred).toBeUndefined()
  })

  it('辅助请求在跑、只有旧版 active 或只剩未发出的尝试，都不说成本会话的账号',async()=>{
    for(const v of [
      v3([pending('go-b1',{auxiliary:true,routeReason:'retry'})]),
      v3([],{active:'go-b1'}),
      v3([on('go-b1',{state:'unsent',input:undefined,output:undefined,routeReason:'retry'})]),
    ]){
      const {dock,now,preferred}=await open(v)
      expect(now).toBeUndefined()
      expect(preferred).toBe('本会话首选 Ollama Cloud · Ollama 1。空闲时不占名额。')
      dock.unmount()
    }
  })

  it('正在走官方余额时带官方标记，不写选路原因，也不说首选会跟着换',async()=>{
    const plan=planWithOfficial(true)
    const {now,preferred,panel}=await open(asLiveView(makeView({
      endpointPlan:plan,endpoints:statusesOf(plan),preferredEndpoint:'go-1',
      receipts:[{route:'deepseek-api',endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'pending',at:T0-1000}] as unknown as BaseReceipt[],
    })))
    expect(now).toBe('本会话正在用 DeepSeek 官方余额。')
    expect(panel.querySelector('[data-sfl="session-now"] .sfl-tag')?.textContent).toBe('官方余额')
    expect(preferred).toBe('首选账号还是 OpenCode Go · Go 主接入。')
  })

  it('宿主投影里的在途请求只在唯一对得上时借用那一行的原因',()=>{
    const active={route:'go',endpointId:'go-b1',provider:'opencode-go-2',model:'flash',admittedAt:T0-900}
    const facts=(rows:Row[])=>sessionFacts(v3(rows,{projection:{active} as never}))
    expect(facts([pending('go-b1',{routeReason:'checkpoint'})]).inFlight?.routeReason).toBe('checkpoint')
    expect(facts([pending('go-b1',{routeReason:'checkpoint'}),pending('go-b1',{routeReason:'retained',at:T0-5000})]).inFlight?.routeReason).toBeUndefined()
    expect(facts([pending('go-a1',{routeReason:'retained'})]).inFlight?.routeReason).toBeUndefined()
    expect(facts([on('go-b1',{routeReason:'retained'})]).inFlight?.routeReason).toBeUndefined()
  })
})
