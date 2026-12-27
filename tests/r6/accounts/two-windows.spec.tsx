// @vitest-environment jsdom
/** 两个窗口各改各的：两边的改动都在，同一处后改的算数，对方同步以后看到的就是存着的，页面上不提“其他窗口”。
 * 编号沿用 0.4.47 的独立复核题；06–10、14、15 考的是草稿、冲突和“其他窗口改过”那句话，改完就存以后都没有了。
 * 两个真实 Dock 窗口共用同一份内存宿主（真实 LocalEndpointStore + Lines + index.ts 同款命令分发）。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {LocalEndpointStore} from '../../../src/endpoint-store.ts'
import {validateEndpoints,type EndpointConfig,type EndpointPlan} from '../../../src/endpoints.ts'
import {DEFAULT_REGISTRY,isOfficialBalanceRoute} from '../../../subscription/channels.ts'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {Lines,offIn} from '../../../subscription/lines.ts'
import {changePlan} from '../../../subscription/plan-change.ts'
import {
  T0,acct,cleanups,click,deferred,goUsed,makeView,mountDock,ollamaLeft,poll,setViewport,statusesOf,tick,visibleText,
} from '../subscription-ui/fixture.tsx'

const PROVIDERS=[
  {id:'opencode-go',name:'OpenCode Go',route:'go'},
  {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
  {id:'deepseek',name:'DeepSeek',route:'deepseek-api'},
] as const

let container:HTMLDivElement,sessions=0,nowMs=T0
beforeEach(()=>{
  nowMs=T0
  vi.spyOn(Date,'now').mockReturnValue(nowMs)
  setViewport(1282,822)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}
const syncAll=async()=>{nowMs+=60_000;await poll(nowMs);await settle()}

function basePlan(officialOn=false):EndpointPlan {
  return {
    revision:0,
    groups:[
      {id:'go-main',route:'go',label:'Go 主组',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3},
      {id:'official-main',route:'official',label:'官方占位',limit:1},
      {id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主接入',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'ollama-1',label:'Ollama 主接入',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
      {
        id:'deepseek-api-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,
        enabled:officialOn,paidApproved:officialOn,providerRef:'deepseek',
      },
    ],
  }
}

type Hook=(winId:string,cmd:LiveCommand)=>unknown
function createHost(opts:{officialOn?:boolean;fixedGo?:boolean;before?:Hook}={}) {
  const target=(ep:EndpointConfig)=>({
    route:ep.route,
    provider:ep.providerRef??DEFAULT_REGISTRY.get(ep.route)?.defaultProvider??ep.route,
    model:'deepseek-v4.1-flash',
    baseURL:'https://example.invalid',
  })
  const store=new LocalEndpointStore(':memory:',basePlan(opts.officialOn??false))
  const lines=new Lines({
    store,
    registry:DEFAULT_REGISTRY,
    target,
    // Every subscription has quota left; the official balance is empty.
    check:async ep=>({...target(ep),account:ep.id,checkedAt:Date.now(),
      ...isOfficialBalanceRoute(ep.route)?{eligible:false,reason:'OFFICIAL_BALANCE_INSUFFICIENT',balanceCny:0}:{eligible:true,quotaUnknown:true}}) as never,
  })
  if(opts.fixedGo)lines.setLimitMode('go-main','fixed',2)
  cleanups.push(()=>{lines.dispose();store.close()})

  const viewOf=(sid:string):LiveViewExt=>({
    ...lines.view(sid),
    providers:[...PROVIDERS],
    projection:{active:undefined,lastDispatch:undefined,lastReceipt:undefined,auxiliary:undefined,waiting:undefined},
  } as unknown as LiveViewExt)

  const handle=async(sid:string,cmd:LiveCommand):Promise<LiveViewExt>=>{
    await opts.before?.(sid,cmd)
    switch(cmd.kind){
      case 'read':break
      case 'pick':lines.pick(sid,cmd.value,'user');break
      case 'changePlan':lines.save(validateEndpoints(changePlan(lines.endpointPlan(),cmd.change)));break
      case 'setMonthlyResetDay':lines.setMonthlyResetDay(cmd.groupId,cmd.monthlyResetDay);break
      case 'setLimitMode':lines.setLimitMode(cmd.groupId,cmd.mode,cmd.limit);break
      case 'setTotalLimit':lines.setTotalLimit(cmd.limit);break
      case 'setSharePolicy':lines.setSharePolicy(cmd.policy);break
      case 'setOfficial':{
        if(!cmd.on){
          if(lines.isOfficialEnabled()||lines.officialOffPending())lines.save(offIn(lines.endpointPlan()),true)
          break
        }
        const inForce=lines.endpointPlan()
        const rows=inForce.endpoints.filter(e=>isOfficialBalanceRoute(e.route))
        const row=cmd.id===undefined?rows[0]:rows.find(e=>e.id===cmd.id)
        if(!row)throw Error('找不到这个官方账号，可能在别处删了。开关没变。')
        if(!(row.enabled&&row.paidApproved===true&&lines.isOfficialEnabled())){
          lines.save({...inForce,endpoints:inForce.endpoints.map(e=>e.id===row.id?{...e,enabled:true}:e)},true)
        }
        break
      }
      default:break
    }
    return viewOf(sid)
  }

  /** The plugin reads the balances, finds the official one empty and switches it off by itself. */
  const balanceRunsOut=async()=>{
    await act(async()=>{await lines.refresh(new AbortController().signal)})
    expect(lines.isOfficialEnabled()).toBe(false)
  }
  return {store,lines,viewOf,handle,balanceRunsOut,plan:()=>lines.endpointPlan(),officialOn:()=>lines.isOfficialEnabled()}
}

type Host=ReturnType<typeof createHost>

async function openWin(host:Host,page:'manage'|'main'='manage') {
  const sid='rev0447-'+ ++sessions
  const d=await mountDock(container,host.viewOf(sid),{id:sid,handler:cmd=>host.handle(sid,cmd)})
  await click(d.trigger())
  const panel=()=>{
    const id=d.trigger().getAttribute('aria-controls')
    return id?document.getElementById(id)!:d.panel()!
  }
  const el=<T extends HTMLElement=HTMLElement>(sel:string)=>panel().querySelector<T>(sel)
  if(page==='manage'){
    await click(el('[data-sfl="endpoints"]')!)
    await settle()
  }
  return {
    ...d,sid,panel,el,
    /** 从前会在这里提别的窗口。 */
    says:()=>panel().textContent!.match(/其他窗口|冲突|未保存|合到一起/)?.[0]??'',
    officialSwitch:()=>el('[data-sfl-parent="deepseek-api"] button[role="switch"]')!,
    homeOfficialSwitch:()=>el('[data-sfl="official-row"] button[role="switch"]')!,
    epSwitch:(id:string)=>el(`[data-sfl-endpoint="${id}"] button[role="switch"]`)!,
    groupRow:(id:string)=>el(`[data-sfl-group-edit="${id}"]`)!,
  }
}

type Win=Awaited<ReturnType<typeof openWin>>

function typeIn(input:HTMLInputElement,value:string) {
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value)
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
}
async function expandGroup(w:Win,id:string) {
  const r=w.groupRow(id),btn=r.querySelector<HTMLElement>('[data-sfl="account-open"]')!
  if(btn.getAttribute('aria-expanded')==='false')await click(btn)
  return r
}
/** 打字，再离开这一格：改完就存。 */
async function put(input:HTMLInputElement,value:string) {
  act(()=>input.focus())
  typeIn(input,value)
  await act(async()=>{input.blur();await tick()})
  await settle()
}
const editOllama=async(w:Win,alias:string)=>put((await expandGroup(w,'ollama-main')).querySelector<HTMLInputElement>('.sfl-cell-alias')!,alias)
async function setLimitFixed(w:Win,group:string,n?:string) {
  const box=w.el(`[data-sfl-group-limit="${group}"]`)!
  if(n!==undefined)typeIn(box.querySelector<HTMLInputElement>('input')!,n)
  await click(box.querySelector<HTMLElement>('[data-sfl="mode-fixed"]')!)
  await settle()
}
async function setLimitAuto(w:Win,group:string) {
  const box=w.el(`[data-sfl-group-limit="${group}"]`)!
  await click(box.querySelector<HTMLElement>('[data-sfl="mode-auto"]')!)
  await settle()
}

describe('1. 自己拨官方余额/改上限，与另一窗口并发或紧邻改动',()=>{
  it('01 A 拨官方余额开，紧接着 B 停用 Ollama，A 同步后两边改动都在',async()=>{
    const host=createHost()
    const a=await openWin(host)
    await click(a.officialSwitch());await settle()
    expect(host.officialOn()).toBe(true)

    const b=await openWin(host)
    expect(b.officialSwitch().getAttribute('aria-checked')).toBe('true')
    await click(b.epSwitch('ollama-1'));await settle()
    expect(host.plan().endpoints.find(e=>e.id==='ollama-1')?.enabled).toBe(false)
    expect(host.officialOn()).toBe(true)

    await syncAll()
    expect(a.officialSwitch().getAttribute('aria-checked')).toBe('true')
    expect(a.epSwitch('ollama-1').getAttribute('aria-checked')).toBe('false')
    expect(a.says()+b.says()).toBe('')
  })

  it.each([
    ['02 点「固定」当前上限 2（不改数字）',false,(a:Win)=>setLimitFixed(a,'go-main')],
    ['03 把固定上限切回「自动」',true,(a:Win)=>setLimitAuto(a,'go-main')],
  ] as const)('%s 之前 B 打开了官方余额，A 还没刷到：官方余额还开着，A 当场看到',async(_name,fixedGo,change)=>{
    const host=createHost({officialOn:false,fixedGo})
    const a=await openWin(host)
    const b=await openWin(host)
    await click(b.officialSwitch());await settle()
    expect(host.officialOn()).toBe(true)
    expect(a.officialSwitch().getAttribute('aria-checked')).toBe('false')

    await change(a)
    expect(host.officialOn()).toBe(true)
    expect(a.officialSwitch().getAttribute('aria-checked')).toBe('true')
    expect(a.says()).toBe('')
  })

  it('04 A 改上限 2→3，紧接着 B 改成 4：最后存的是 4，A 同步后显示 4',async()=>{
    const host=createHost()
    const a=await openWin(host)
    const b=await openWin(host)

    await setLimitFixed(a,'go-main','3')
    expect(host.plan().groups.find(g=>g.id==='go-main')?.limit).toBe(3)

    await setLimitFixed(b,'go-main','4')
    expect(host.plan().groups.find(g=>g.id==='go-main')?.limit).toBe(4)

    await syncAll()
    expect(a.el('[data-sfl-group-limit="go-main"] [data-sfl="limit-summary"]')?.textContent).toContain('4')
    expect((await expandGroup(a,'go-main')).querySelector<HTMLInputElement>('[data-sfl-field$=":limit"]')!.value).toBe('4')
    expect(a.says()).toBe('')
  })

  it('05 B 改了 Ollama 的名字和 Go 的上限，A 还没刷到又把 Go 固定成 3：B 改的名字还在，A 当场看到',async()=>{
    const host=createHost()
    const a=await openWin(host)
    const b=await openWin(host)

    await editOllama(b,'B改的名')
    await put((await expandGroup(b,'go-main')).querySelector<HTMLInputElement>('[data-sfl-field$=":limit"]')!,'3')
    expect(host.plan().groups.find(g=>g.id==='ollama-main')?.label).toBe('B改的名')
    expect(host.plan().groups.find(g=>g.id==='go-main')?.limit).toBe(3)

    await setLimitFixed(a,'go-main','3')
    expect(a.groupRow('ollama-main').textContent).toContain('B改的名')
    expect(host.plan().groups.find(g=>g.id==='ollama-main')?.label).toBe('B改的名')
    expect(a.says()).toBe('')
  })
})

describe('3. 官方余额开关：两边先后拨，显示与实存必须一致',()=>{
  it('11 两边先后/交错拨官方余额（含主页底栏、管理页、并发交错、关闭失败），两端显示与实存始终一致',async()=>{
    // (a) A 开 -> B 关 -> A 同步：都关，实存关
    const host1=createHost({officialOn:false})
    const a1=await openWin(host1)
    const b1=await openWin(host1)
    await click(a1.officialSwitch());await settle()
    expect(host1.officialOn()).toBe(true)
    await syncAll()
    expect(b1.officialSwitch().getAttribute('aria-checked')).toBe('true')
    await click(b1.officialSwitch());await settle()
    expect(host1.officialOn()).toBe(false)
    await syncAll()
    expect(a1.officialSwitch().getAttribute('aria-checked')).toBe('false')
    expect(b1.officialSwitch().getAttribute('aria-checked')).toBe('false')

    // (b) 初始开：A 关 -> B 在主页底栏重新打开 -> A 同步：A 必须显示开，绝不能显示关其实开
    const host2=createHost({officialOn:true})
    const a2=await openWin(host2,'manage')
    const b2=await openWin(host2,'main')
    await click(a2.officialSwitch());await settle()
    expect(host2.officialOn()).toBe(false)
    expect(a2.officialSwitch().getAttribute('aria-checked')).toBe('false')
    await syncAll()
    expect(b2.homeOfficialSwitch().getAttribute('aria-checked')).toBe('false')
    await click(b2.homeOfficialSwitch());await settle()
    expect(host2.officialOn()).toBe(true)
    expect(b2.homeOfficialSwitch().getAttribute('aria-checked')).toBe('true')
    await syncAll()
    expect(a2.officialSwitch().getAttribute('aria-checked')).toBe('true')

    // (c) A 开还没返回时，B 先开，A 再点关（排队），最终都关且实存关
    const gate=deferred<void>()
    let held=false,a3Sid=''
    const host3=createHost({officialOn:false,before:async(sid,cmd)=>{
      if(sid===a3Sid&&cmd.kind==='setOfficial'&&cmd.on&&!held){held=true;await gate.promise}
    }})
    const a3=await openWin(host3)
    a3Sid=a3.sid
    const b3=await openWin(host3)
    await click(a3.officialSwitch())
    await click(b3.officialSwitch());await settle()
    expect(host3.officialOn()).toBe(true)
    await click(a3.officialSwitch()) // A 看到 pending=true，点成关，排队等待
    gate.resolve()
    await settle()
    await syncAll()
    expect(host3.officialOn()).toBe(false)
    expect(a3.officialSwitch().getAttribute('aria-checked')).toBe('false')
    expect(b3.officialSwitch().getAttribute('aria-checked')).toBe('false')

    // (d) 初始开，A 点关但宿主报错：A 必须弹回“开”，绝不能显示关其实开
    let failOff=true
    const host4=createHost({officialOn:true,before:(_sid,cmd)=>{
      if(cmd.kind==='setOfficial'&&!cmd.on&&failOff)throw Error('临时网络错误')
    }})
    const a4=await openWin(host4)
    await click(a4.officialSwitch());await settle()
    expect(host4.officialOn()).toBe(true)
    expect(a4.officialSwitch().getAttribute('aria-checked')).toBe('true')
    failOff=false
  })
})

describe('插件自己把官方余额关掉',()=>{
  it('13 开关变成关；接着改名字，存完它还是关着',async()=>{
    const host=createHost({officialOn:true})
    const a=await openWin(host)
    await host.balanceRunsOut()
    expect(host.plan().revision).toBe(1)
    await editOllama(a,'A改的名')
    expect(host.plan().groups.find(g=>g.id==='ollama-main')?.label).toBe('A改的名')
    expect(host.officialOn()).toBe(false)
    await syncAll()
    expect(a.officialSwitch().getAttribute('aria-checked')).toBe('false')
    expect(a.says()).toBe('')
  })
})

describe('4. 名字：两家同名、没起名、名字很长',()=>{
  it('12 「平时怎么分」、状态行和小条：不认错是哪一家',async()=>{
    const longName='这是一个非常非常非常非常非常非常非常长的工作主力账号名称一二三四'
    const accounts=(g1:string,g2:string,o1:string)=>[
      acct('go','go-main',g1,goUsed(10,10,20)),
      acct('go','go-2',g2,goUsed(0,0,0)),
      acct('ollama','ollama-main',o1,ollamaLeft(18,20)),
    ]
    const openHome=async(view:LiveViewExt)=>{
      const d=await mountDock(container,view,{id:'name-'+ ++sessions})
      await click(d.trigger())
      const id=d.trigger().getAttribute('aria-controls')!
      return {...d,panel:()=>document.getElementById(id)!}
    }

    // (a) 两家同名 + 名字很长：「平时怎么分」里两家都带前缀，不认错
    const vLongDup=makeView({accounts:accounts(longName,'备用',longName),sharePolicy:{mode:'balance',weights:{},order:[],counts:{}}})
    const d1=await openHome(vLongDup)
    await click(d1.panel().querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    const names1=[...d1.panel().querySelectorAll('.sfl-share-name')].map(e=>e.textContent)
    expect(names1).toEqual(['OpenCode Go '+longName,'备用','Ollama Cloud '+longName])
    d1.unmount()

    // (b) 没起名（含旧版“默认额度组”）：「平时怎么分」写清两家名字
    const vUnnamed=makeView({accounts:accounts('默认额度组','备用','默认账号'),sharePolicy:{mode:'order',weights:{},order:[],counts:{}}})
    const d2=await openHome(vUnnamed)
    await click(d2.panel().querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    const names2=[...d2.panel().querySelectorAll('.sfl-share-name')].map(e=>e.textContent)
    expect(names2).toEqual(['OpenCode Go','备用','Ollama Cloud'])
    d2.unmount()

    // (c) 两家同名「主号」且 Go 主号密钥无效：状态行和小条能否看出是哪一家
    const vDupFault=makeView({accounts:accounts('主号','备用','主号')})
    const p=vDupFault.endpointPlan,plan={
      ...p,
      groups:[...p.groups,{id:'go-2',route:'go',label:'备用',limit:2}],
      endpoints:[...p.endpoints,{id:'go-2-1',label:'备用',route:'go',group:'go-2',limit:2,enabled:true,providerRef:'opencode-go-2'}],
    }
    const d3=await openHome({...vDupFault,endpointPlan:plan,endpoints:statusesOf(plan,{'go-1':{state:'unavailable',reason:'401 INVALID_CREDENTIAL'}})})
    const statusText=visibleText(d3.panel().querySelector('[data-sfl="status"]')!)
    const triggerText=visibleText(d3.trigger())
    expect(statusText).toContain('OpenCode Go 主号 密钥无效')
    // 小条里两家同名「主号」时 chipWord 不带路线名（仅「主号 密钥无效」，不拦发版，记作发现）
    expect(triggerText).toContain('主号 密钥无效')
    d3.unmount()

    // (d) 超长同名故障：状态行开头带路线名、小条收成「1 个密钥无效」，不认错是哪一家
    const vLongFault=makeView({accounts:accounts(longName,'备用',longName)})
    const d4=await openHome({...vLongFault,endpointPlan:plan,endpoints:statusesOf(plan,{'go-1':{state:'unavailable',reason:'401 INVALID_CREDENTIAL'}})})
    expect(visibleText(d4.panel().querySelector('[data-sfl="status"]')!)).toContain('OpenCode Go '+longName+' 密钥无效')
    expect(visibleText(d4.trigger())).toContain('1 个密钥无效')
    d4.unmount()
  })
})
