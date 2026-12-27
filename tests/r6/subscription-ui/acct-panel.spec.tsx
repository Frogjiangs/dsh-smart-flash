// @vitest-environment jsdom
/** 卡 E · 接上剩余数字，调整页面顺序：
 * 1. 管理页账号行右边那一格和主面板账号行是同一个「剩余 x%」（官方余额写余额）。
 * 2. 读数过期的账号这一格是灰色（data-tone="mute"）。
 * 3. 页面顺序：账号列表（endpoint-editor）→ 平时怎么分（share-policy）→ 其他设置（advanced-concurrency）。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {defaultEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveAccountMeter,LiveMeter} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,iso,makeView,mountDock,setViewport,statusesOf} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** Go 一个窗口的读数：rolling 用了 rollingPercent%，其余窗口足够宽裕，所以最紧的就是 rolling。 */
const goMeter=(rollingPercent:number,stale=false):LiveMeter=>({
  eligible:true,checkedAt:T0-5_000,
  ...(stale?{stale:true}:{}),
  windows:[
    {key:'rolling',percent:rollingPercent,resetsAt:iso(T0+3_600_000),status:'ok'},
    {key:'weekly',percent:10,resetsAt:iso(T0+5*86_400_000),status:'ok'},
    {key:'monthly',percent:20,resetsAt:iso(T0+15*86_400_000),status:'ok'},
  ],
})

function acctView(opts:{staleThird?:boolean;official?:boolean}={}):LiveViewExt {
  const base=defaultEndpoints()
  const official=opts.official===true
  const endpointPlan:EndpointPlan={
    ...base,
    revision:5,
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2},
      {id:'go-sub',route:'go',label:'Go 备用号',limit:2},
      {id:'go-third',route:'go',label:'Go 第三号',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 主号',limit:3},
      base.groups.find(g=>g.route==='official')!,
      ...(official?[{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}]:[]),
    ],
    endpoints:[
      {id:'go-1',route:'go',group:'go-main',label:'Go 主号',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-2',route:'go',group:'go-sub',label:'Go 备用号',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'go-3',route:'go',group:'go-third',label:'Go 第三号',limit:2,enabled:true,providerRef:'opencode-go-3'},
      {id:'ollama-1',route:'ollama',group:'ollama-main',label:'Ollama 主号',limit:3,enabled:true,providerRef:'ollama-cloud'},
      base.endpoints.find(e=>e.route==='official')!,
      ...(official?[{id:'deepseek-api-1',route:'deepseek-api',group:'deepseek-api-main',label:'DeepSeek 官方余额',limit:4,enabled:true,paidApproved:true,providerRef:'deepseek'}]:[]),
    ],
  }
  const accounts:LiveAccountMeter[]=[
    {route:'go',group:'go-main',label:'Go 主号',meter:goMeter(20),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'go',group:'go-sub',label:'Go 备用号',meter:goMeter(80),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'go',group:'go-third',label:'Go 第三号',meter:goMeter(50,opts.staleThird===true),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'ollama',group:'ollama-main',label:'Ollama 主号',meter:{eligible:true,checkedAt:T0-5_000,includedUsd:15,allowanceUsd:20},limit:3,limitSource:'official',inFlight:0,usable:true},
  ]
  return makeView({
    endpointPlan,
    endpoints:statusesOf(endpointPlan,official?{'deepseek-api-1':{state:'ready',checkState:'ok',inFlight:0,groupInFlight:0}}:{}),
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2,limitSource:'default',limitMode:'auto',inFlight:0},
      {id:'go-sub',route:'go',label:'Go 备用号',limit:2,limitSource:'default',limitMode:'auto',inFlight:0},
      {id:'go-third',route:'go',label:'Go 第三号',limit:2,limitSource:'default',limitMode:'auto',inFlight:0},
      {id:'ollama-main',route:'ollama',label:'Ollama 主号',limit:3,limitSource:'official',limitMode:'auto',inFlight:0},
      ...(official?[{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4,limitSource:'default',limitMode:'fixed',inFlight:0}]:[]),
    ],
    accounts,
    channels:[
      {id:'go',name:'OpenCode Go',shortName:'Go',defaultProvider:'opencode-go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:false,limit:6,limitSource:'default'},
      {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',defaultProvider:'ollama-cloud',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:false,limit:3,limitSource:'official'},
      ...(official?[{id:'deepseek-api',name:'DeepSeek 官方余额',shortName:'官方',defaultProvider:'deepseek',billing:'payg',quota:'deepseek',enabled:true,autoEnrolled:false,limit:4,limitSource:'default'}]:[]),
    ],
    providers:[
      {id:'opencode-go',name:'OpenCode Go',route:'go'},
      {id:'opencode-go-2',name:'Go 备用',route:'go'},
      {id:'opencode-go-3',name:'Go 第三',route:'go'},
      {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
      ...(official?[{id:'deepseek',name:'DeepSeek 官方余额',route:'deepseek-api'}]:[]),
    ],
    meters:{
      go:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:15,allowanceUsd:20},
      ...(official?{'deepseek-api':{eligible:true,checkedAt:T0-5_000,balanceCny:86.2}}:{}),
    },
    sharePolicy:{mode:'balance',weights:{},order:[],counts:{}},
  })
}

async function openManage(d:Awaited<ReturnType<typeof mountDock>>):Promise<HTMLElement> {
  if(!d.panel())await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

const manageRemain=(p:HTMLElement,group:string):HTMLElement=>{
  const el=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] [data-sfl="account-remain"]`)
  if(!el)throw new Error('missing remain cell for '+group)
  return el
}

describe('卡 E · 管理页账号行接上剩余数字',()=>{
  it('管理页每个 Go 账号行的剩余和主面板同一个账号的「剩余 x%」相同，颜色同主面板（ok/warn）',async()=>{
    const d=await mountDock(container,acctView())
    await click(d.trigger())
    const panel=d.panel()!
    // 主面板的 Go 线路块一个号一行；每行的 data-sfl-left 就是该号最紧窗口的剩余数。
    const mainLeft=new Map<string,string>()
    for(const g of ['go-main','go-sub','go-third']){
      const row=panel.querySelector(`[data-sfl-line="go"] [data-sfl-account="${g}"]`)
      mainLeft.set(g,row?.getAttribute('data-sfl-left')??'')
    }
    expect(mainLeft.get('go-main')).toBe('80')
    expect(mainLeft.get('go-sub')).toBe('20')
    expect(mainLeft.get('go-third')).toBe('50')

    const p=await openManage(d)
    for(const g of ['go-main','go-sub','go-third']){
      const cell=manageRemain(p,g)
      expect(cell.textContent).toBe('5 小时余 '+mainLeft.get(g)+'%')
    }
    expect(manageRemain(p,'go-main').getAttribute('data-tone')).toBe('ok')
    expect(manageRemain(p,'go-sub').getAttribute('data-tone')).toBe('warn')
    expect(manageRemain(p,'go-third').getAttribute('data-tone')).toBe('ok')
    // 单账号的订阅线也有读数：Ollama 套餐 15/20 = 75%。
    expect(manageRemain(p,'ollama-main').textContent).toBe('套餐余 75%')
    expect(manageRemain(p,'ollama-main').getAttribute('data-tone')).toBe('ok')
  })

  it('读数过期的账号这一格是灰色 data-tone="mute"',async()=>{
    const d=await mountDock(container,acctView({staleThird:true}))
    const p=await openManage(d)
    const cell=manageRemain(p,'go-third')
    expect(cell.getAttribute('data-tone')).toBe('mute')
    expect(cell.textContent).toBe('5 小时余 50%')
    // 没过期的账号不受影响。
    expect(manageRemain(p,'go-main').getAttribute('data-tone')).toBe('ok')
  })

  it('官方余额打开、有余额读数时，它那一行写余额（¥86.20）',async()=>{
    const d=await mountDock(container,acctView({official:true}))
    await click(d.trigger())
    const panel=d.panel()!
    expect(panel.querySelector('[data-sfl="official-text"]')?.textContent).toContain('¥86.20')
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p=d.panel()!
    const cell=manageRemain(p,'deepseek-api-main')
    expect(cell.textContent).toBe('¥86.20')
    expect(cell.getAttribute('data-tone')).toBe('mute')
  })

  it('管理页 DOM 顺序（0.6.0）：总上限 → 平时怎么分 → 账号列表 → 后台选项与其它设置',async()=>{
    const d=await mountDock(container,acctView())
    const p=await openManage(d)
    const body=p.querySelector<HTMLElement>('[data-sfl="body"]')!
    const total=body.querySelector<HTMLElement>('[data-sfl="manage-total-limit"]')
    const editor=body.querySelector<HTMLElement>('[data-sfl="endpoint-editor"]')
    const share=body.querySelector<HTMLElement>('[data-sfl="share-policy"]')
    const adv=body.querySelector<HTMLElement>('[data-sfl="advanced-concurrency"]')
    const background=body.querySelector<HTMLElement>('[data-sfl="background-settings"]')
    expect(total).not.toBeNull()
    expect(editor).not.toBeNull()
    expect(share).not.toBeNull()
    expect(adv).not.toBeNull()
    const after=(a:HTMLElement,b:HTMLElement)=>Boolean(a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)
    expect(after(total!,share!)).toBe(true)
    expect(after(share!,editor!)).toBe(true)
    expect(after(editor!,adv!)).toBe(true)
    if(background){
      expect(after(editor!,background)).toBe(true)
      expect(after(background,adv!)).toBe(true)
    }
    // 三块紧挨着，是正文里同一层的兄弟（外面多一层滚动跟随的包裹也不影响）。
    const children=[...editor!.parentElement!.children]
    const at=children.indexOf(total!)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(children.slice(at,at+3)).toEqual([total,share,editor])
  })
})
