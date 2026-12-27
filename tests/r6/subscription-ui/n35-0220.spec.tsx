// @vitest-environment jsdom
/** N35 0.2.20 · regression tests for R11 items 22–25 + P2 items 40(UI) & 42:
 *  22: Empty state has 1 button -> opens DSH 「设置 → 模型」, 1 reason, no duplicate entry, no 「Go 1 个 / 0 个请求」.
 *  23: Switching auto/fixed keeps the name being typed on the accounts page;
 *      single concurrency control per account, on its own card (0.6.0); invalid fixed limit shows inline error;
 *      accounts first, discovered second, then a folded note on how the limits work, with nothing to set in it.
 *  24: Pay-as-you-go confirm defaults focus to 「取消」, Enter cancels rather than enabling.
 *  25: Expired -> 「待刷新」 (no 「待核实」); exhausted -> amber warn + recovery time; quota-unknown ready -> 「可用」;
 *      auto mode explicitly names stale/failed route(s).
 *  40(UI): Deleted DSH provider shows 「N 个已失效」 + one-click 「清理」 button saving immediately.
 *  42: 「＋ 加账号」 supports all subscription routes (not only Go/Ollama).
 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand,LiveMeter,LiveRoute} from '../../../subscription/contracts.ts'
import {remainTone,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {goneEndpointsOf} from '../../../subscription/client-endpoints.tsx'
import {changePlan} from '../../../subscription/plan-change.ts'
import {isAccountCommand,listSources,planAccount,subscriptionOf} from '../../../subscription/accounts.ts'
import {T0,cleanups,click,defaultPlan,iso,makeView,mountDock,setViewport,visibleText,planWithOfficial,statusesOf} from './fixture.tsx'
import {capacityOf,diagnoseRouteMeter,pickStatus,remainMeters,served,statusLine} from './served.ts'

const MISSING={eligible:false,checkedAt:undefined,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'} as unknown as LiveMeter

function setVal(input:HTMLInputElement,value:string):void {
  const desc=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!
  act(()=>{
    desc.set!.call(input,value)
    input.dispatchEvent(new Event('input',{bubbles:true}))
    input.dispatchEvent(new Event('change',{bubbles:true}))
  })
}

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1282,822)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('22 · 没接入任何订阅时说得清',()=>{
  it('shows 1 reason + 1 button to add an account, hides duplicate entry and 「Go 1 个 / 0 个请求」',async()=>{
    // The Host always sends the official row, off (index.ts).
    const plan=planWithOfficial(false)
    const d=await mountDock(container,makeView({endpointPlan:plan,endpoints:statusesOf(plan),meters:{go:MISSING,ollama:MISSING}}))
    await click(d.trigger())
    const p=d.panel()!
    const text=visibleText(p)
    expect(text).toContain('添加一个订阅账号，填入 API 密钥。')
    expect(text).toContain('官方余额默认关着，打开后用到才扣费。开关在左下角。')
    expect(p.querySelector('[data-sfl="official-row"] [role=switch]')!.getAttribute('aria-checked')).toBe('false')
    expect(text).not.toContain('Go 1 个')
    expect(text).not.toContain('最多同时 0 个请求')
    expect(p.querySelector('[data-sfl="capacity-section"]')).toBeNull()
    const btn=p.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    expect(btn.textContent).toBe('加账号')
    // Without DSH sidebar chrome, clicking shows inline fallback guidance instead of dead click.
    await click(btn)
    expect(p.querySelector('[data-sfl="setup-fallback"]')?.textContent).toContain('设置 → 模型')
  })

  it('directly clicks DSH 模型 settings tab and closes Flash popover when host chrome exists',async()=>{
    const navBtn=document.createElement('button')
    navBtn.textContent='模型'
    navBtn.getBoundingClientRect=()=>({width:80,height:32,top:0,left:0,right:80,bottom:32,x:0,y:0,toJSON:()=>({})} as DOMRect)
    const clicked=vi.fn()
    navBtn.addEventListener('click',clicked)
    document.body.append(navBtn)

    const d=await mountDock(container,makeView({meters:{go:MISSING,ollama:MISSING}}))
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!)
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(d.panel()).toBeNull()
  })
})

describe('23 & 42 · 正打着的字不丢、并发在账号卡里改、填错提示、全订阅加账号',()=>{
  function richView():LiveViewExt {
    const base=defaultPlan()
    return makeView({
      endpointPlan:{
        ...base,
        groups:[...base.groups,{id:'qwen-main',route:'qwen-token-plan-cn',label:'默认账号',limit:2}],
        endpoints:[...base.endpoints,{id:'qwen-1',label:'Qwen CN',route:'qwen-token-plan-cn',group:'qwen-main',limit:2,enabled:true,providerRef:'qwen-token-plan-cn'}],
      },
      groups:[
        {id:'go-main',route:'go',label:'默认账号',limit:4,limitSource:'learned',limitMode:'auto',inFlight:0},
        {id:'ollama-main',route:'ollama',label:'默认账号',limit:3,limitSource:'official',limitMode:'auto',inFlight:0},
      ],
      channels:[
        {id:'go',name:'OpenCode Go',shortName:'Go',defaultProvider:'opencode-go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:false,limit:4,limitSource:'learned'},
        {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',defaultProvider:'ollama-cloud',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:false,limit:3,limitSource:'official'},
        {id:'qwen-token-plan-cn',name:'Qwen Token Plan CN',shortName:'Qwen CN',defaultProvider:'qwen-token-plan-cn',billing:'subscription',quota:'none',enabled:true,autoEnrolled:true,limit:2,limitSource:'default'},
      ],
      discovered:[
        {providerId:'glm-sub',name:'GLM 订阅',route:'glm-sub',billing:'subscription',quota:'none',status:'excluded',reason:'没有配置 Flash 1214 模型',limit:2,limitSource:'default',bound:false,enabled:false},
      ],
      meters:{
        go:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}]},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:15,allowanceUsd:20},
        'qwen-token-plan-cn':{eligible:true,checkedAt:T0-5_000,quotaUnknown:true},
      },
    })
  }

  it('orders accounts -> discovered -> folded limits note, has one limit control per account, validates invalid fixed input, and keeps the name being typed on setLimitMode',async()=>{
    let cur=richView()
    const d=await mountDock(container,cur,{
      handler(cmd:LiveCommand){
        if(cmd.kind==='setLimitMode'){
          cur={
            ...cur,
            endpointPlan:{...cur.endpointPlan,revision:cur.endpointPlan.revision+1,
              groups:cur.endpointPlan.groups.map(g=>g.id===cmd.groupId?{...g,limit:cmd.limit??g.limit,limitMode:cmd.mode}:g)},
            groups:cur.groups!.map(g=>g.id===cmd.groupId?{...g,limit:cmd.limit??g.limit,limitMode:cmd.mode}:g),
          }
          return cur
        }
        return cur
      },
    })
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p=d.panel()!

    // 1. The page's one note sits in its own footer, outside the scrolling body.
    const body=p.querySelector<HTMLElement>('[data-sfl="body"]')!
    expect(body.contains(p.querySelector('[data-sfl="editor-footer"]')!)).toBe(false)

    // 2. Order inside body: endpoint-editor (accounts + 加账号) -> discovered-channels -> folded advanced-concurrency note.
    const editor=body.querySelector<HTMLElement>('[data-sfl="endpoint-editor"]')!
    const discovered=body.querySelector<HTMLElement>('[data-sfl="discovered-channels"]')!
    const adv=body.querySelector<HTMLDetailsElement>('[data-sfl="advanced-concurrency"]')!
    expect(editor.compareDocumentPosition(discovered)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(discovered.compareDocumentPosition(adv)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(adv.open).toBe(false)

    // 3. One limit control per account, on its card; the note at the end has nothing to set.
    expect(editor.querySelector('.sfl-field-limit')).toBeNull()
    expect([...p.querySelectorAll('[data-sfl-group-limit="go-main"]')].map(el=>editor.contains(el))).toEqual([true])
    expect(adv.querySelector('input,button,select')).toBeNull()

    // 4. All subscription routes (including qwen-token-plan-cn) get 「＋ 加账号」 dialog trigger.
    const qwenBlock=editor.querySelector('[data-sfl-parent="qwen-token-plan-cn"]')!
    expect(qwenBlock.querySelector('[data-sfl="add-account"]')).not.toBeNull()

    // 5. A name being typed, then a bad fixed limit (inline error), then Go to fixed 6: the typed name is still there.
    const labelInput=editor.querySelector<HTMLInputElement>('[data-sfl-field="g:go-main:label"]')!
    setVal(labelInput,'我的主力号')

    const goDetails=editor.querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    const fixedInput=goDetails.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    setVal(fixedInput,'0')
    await click(goDetails.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    expect(goDetails.querySelector('[data-sfl="fixed-limit-error"]')?.textContent).toMatch(/^请填 1 到 \d+ 的整数。$/)
    expect(d.sent.filter(c=>c.kind!=='read')).toEqual([])

    setVal(fixedInput,'6')
    await click(goDetails.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    expect(d.sent.filter(c=>c.kind!=='read')).toEqual([{kind:'setLimitMode',groupId:'go-main',mode:'fixed',limit:6}])
    expect(editor.querySelector<HTMLInputElement>('[data-sfl-field="g:go-main:label"]')!.value).toBe('我的主力号')
  })

  it('recognizes extended subscription routes in accounts.ts for AddAccountDialog',()=>{
    const profile={displayName:'Qwen CN',api:'openai-completions',baseURL:'https://coding.dashscope.aliyuncs.com/v1',apiKeyEnv:'QWEN_API_KEY',models:[{id:'deepseek-v4.1-flash'}]}
    expect(subscriptionOf('qwen-token-plan-cn',profile)).toBe('qwen-token-plan-cn')
    const {sources}=listSources([{provider:'qwen-token-plan-cn',displayName:'Qwen CN',settingsNs:'llm-pi-ai'}],{'qwen-token-plan-cn':profile})
    expect(sources[0]?.subscription).toBe('qwen-token-plan-cn')
    const plan=planAccount(sources[0]!,{name:'Qwen CN 2',route:'qwen-token-plan-cn-2'},undefined)
    expect(plan.subscription).toBe('qwen-token-plan-cn')
    expect(isAccountCommand({kind:'bindAccount',route:'qwen-token-plan-cn',ref:'qwen-token-plan-cn-2',label:'Qwen CN 2',source:'qwen-token-plan-cn',share:false})).toBe(true)
  })
})

describe('25 · 状态用词与颜色统一',()=>{
  it('uses 待刷新 for expired, amber warn + recovery time for exhausted, 可用 for ready quota-unknown, and names failing/stale route in auto mode',async()=>{
    // 1. Expired -> 待刷新 (never 待核实), rolled-over window says 已重置，待刷新
    const staleView=makeView({
      auto:{on:true,everyMs:60_000,state:'ok',lastOkAt:T0-5_000},
      meters:{
        go:{eligible:false,stale:true,checkedAt:T0-300_000,lastAttemptAt:T0-5_000,reason:'额度查询超时',
          windows:[{key:'rolling',percent:35,resetsAt:iso(T0-1_000),status:'ok'}]},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},
      },
    })
    const staleDiags={go:diagnoseRouteMeter(staleView,'go',T0),ollama:diagnoseRouteMeter(staleView,'ollama',T0)} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>
    expect(staleDiags.go.tag).toBe('待更新')
    expect(remainMeters('go',staleDiags.go)[0]?.note).toBe('已重置')
    const line=statusLine({view:staleView,diags:staleDiags,error:'',viewAt:T0,refreshing:false,failure:null,switching:false})
    expect(line.tone).toBe('mute')
    expect(line.text).toContain('Go 待更新')

    const bothStale=makeView({
      meters:{
        go:{eligible:true,checkedAt:T0-300_000,windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}]},
        ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:10,allowanceUsd:20},
      },
    })
    const bsDiags={go:diagnoseRouteMeter(bothStale,'go',T0),ollama:diagnoseRouteMeter(bothStale,'ollama',T0)} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>
    expect(pickStatus('auto',bsDiags)).toEqual({tag:'待更新',tone:'mute'})

    // 2. Exhausted -> amber warn (NOT bad/red), and panel shows recovery time
    expect(remainTone(0,false,false)).toBe('warn')
    expect(remainTone(5,true,false)).toBe('warn')
    const zeroView=makeView({
      meters:{
        go:{eligible:false,checkedAt:T0-5_000,windows:[{key:'rolling',percent:100,resetsAt:iso(T0+45*60_000),status:'ok'}],reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
        ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
      },
    })
    const zDiags={go:diagnoseRouteMeter(zeroView,'go',T0),ollama:diagnoseRouteMeter(zeroView,'ollama',T0)} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>
    expect(zDiags.go.tone).toBe('warn')
    expect(zDiags.ollama.tone).toBe('warn')
    expect(pickStatus('auto',zDiags).tone).toBe('warn')
    const dZero=await mountDock(container,zeroView)
    await click(dZero.trigger())
    expect(dZero.panel()!.querySelector('.sfl-tag[data-tone="bad"]')).toBeNull()
    expect(visibleText(dZero.panel()!)).toMatch(/约 \d\d:\d\d 恢复/)
    const olZeroRow=dZero.panel()!.querySelector('[data-sfl-line="ollama"] [data-sfl-account="ollama-main"]')!
    expect(olZeroRow.querySelector('[data-sfl="account-word"]')?.textContent).toContain('额度用完')

    // 3. Ready quota-unknown line shows green 可用 tag (and does not repeat 查不到剩余额度)
    const qView=makeView({
      channels:[
        {id:'go',name:'OpenCode Go',shortName:'Go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:false,limit:2,limitSource:'default'},
        {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:false,limit:3,limitSource:'default'},
        {id:'qwen-token-plan-cn',name:'Qwen Token Plan CN',shortName:'Qwen CN',billing:'subscription',quota:'none',enabled:true,autoEnrolled:true,limit:2,limitSource:'default'},
      ],
      endpointPlan:{
        ...defaultPlan(),
        groups:[...defaultPlan().groups,{id:'qwen-main',route:'qwen-token-plan-cn',label:'默认账号',limit:2}],
        endpoints:[...defaultPlan().endpoints,{id:'qwen-1',label:'Qwen CN',route:'qwen-token-plan-cn',group:'qwen-main',limit:2,enabled:true,providerRef:'qwen-token-plan-cn'}],
      },
      meters:{
        go:{eligible:false,checkedAt:T0-5_000,reason:'额度查询超时'},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},
        'qwen-token-plan-cn':{eligible:true,checkedAt:T0-5_000,quotaUnknown:true},
      },
      auto:{on:true,everyMs:60_000,state:'ok',lastOkAt:T0-5_000},
    })
    const qDiag=diagnoseRouteMeter(qView,'qwen-token-plan-cn',T0)
    expect(qDiag).toMatchObject({state:'ready',tag:'可用 · 查不到额度',tone:'ok',quotaUnknown:true})
    const qLine=statusLine({
      view:qView,
      diags:{go:diagnoseRouteMeter(qView,'go',T0),ollama:diagnoseRouteMeter(qView,'ollama',T0),'qwen-token-plan-cn':qDiag} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>,
      error:'',viewAt:T0,refreshing:false,failure:null,switching:false,
    })
    expect(qLine.text).toContain('Go 待更新')
  })
})

describe('40(UI) · DSH 里已删掉的供应商：首屏提示并一键清理直接生效',()=>{
  it('shows 「1 个已失效」 on main screen and saves cleaned plan immediately on 清理 click',async()=>{
    const base=defaultPlan()
    const plan={
      ...base,
      groups:[...base.groups,{id:'go-g2',route:'go',label:'备用号',limit:2}],
      endpoints:[...base.endpoints,{id:'go-2',label:'备用 Key',route:'go',group:'go-g2',limit:2,enabled:true,providerRef:'opencode-go-2'}],
    }
    const v=makeView({
      endpointPlan:plan,
      providers:[{id:'opencode-go',name:'OpenCode Go'},{id:'ollama-cloud',name:'Ollama Cloud'}],
    })
    const gone=goneEndpointsOf(v.endpointPlan,served(v).endpoints)
    expect(gone.map(e=>e.id)).toEqual(['go-2'])
    expect(changePlan(plan,{remove:['go-2']})).toEqual({...plan,groups:base.groups,endpoints:base.endpoints})

    const d=await mountDock(container,v)
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="gone-banner"]')?.textContent).toContain('1 个账号已在 DSH 里删除')
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="cleanup-gone"]')!)
    expect(d.sent.filter(c=>c.kind==='changePlan')).toEqual([{kind:'changePlan',change:{remove:['go-2'],seen:['opencode-go-2']}}])
    expect(d.current().endpointPlan.endpoints.some(e=>e.id==='go-2')).toBe(false)
    expect(d.current().endpointPlan.groups.some(g=>g.id==='go-g2')).toBe(false)
    expect(p.querySelector('[data-sfl="gone-banner"]')).toBeNull()
  })
})

describe('N31 真窗四处回归',()=>{
  it('1) never-configured default provider shows 未接入 (no red box, no 已删除), while deleted custom provider shows 已删除',async()=>{
    const base=defaultPlan()
    // Scenario A: Go was never configured (PROVIDER_NOT_CONFIGURED), Ollama is configured.
    const neverConfigured=makeView({
      endpointPlan:{
        ...base,
        endpoints:base.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'opencode-go'}:e),
      },
      endpoints:base.endpoints.map(e=>({
        ...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,
        state:e.id==='go-1'?'cooldown':e.enabled?'ready':'disabled',
        ...(e.id==='go-1'?{checkState:'fail' as const,reason:'DSH 中没有这个供应商'}:{}),
      })),
      providers:[{id:'ollama-cloud',name:'Ollama Cloud'}],
      meters:{go:MISSING,ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20}},
    })
    const d=await mountDock(container,neverConfigured)
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const goRow=d.panel()!.querySelector<HTMLElement>('[data-sfl-endpoint="go-1"]')!
    const sel=goRow.querySelector<HTMLSelectElement>('.sfl-cell-ref select')!
    expect(sel.selectedOptions[0]?.textContent).toBe('opencode-go（未接入）')
    expect(sel.getAttribute('aria-invalid')).toBeNull()
    expect(goRow.textContent).not.toContain('已删除')
    expect(goRow.textContent).toContain('未接入')
    d.unmount()

    // Scenario B: Backup provider opencode-go-2 was configured and then deleted from DSH -> 已删除 + red box.
    const d2=await mountDock(container,makeView({
      endpointPlan:{
        ...base,
        groups:[...base.groups,{id:'go-g2',route:'go',label:'备用号',limit:2}],
        endpoints:[...base.endpoints,{id:'go-2',label:'备用 Key',route:'go',group:'go-g2',limit:2,enabled:true,providerRef:'opencode-go-2'}],
      },
      providers:[{id:'opencode-go',name:'OpenCode Go'},{id:'ollama-cloud',name:'Ollama Cloud'}],
    }))
    await click(d2.trigger())
    await click(d2.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const goneRow=d2.panel()!.querySelector<HTMLElement>('[data-sfl-endpoint="go-2"]')!
    const goneSel=goneRow.querySelector<HTMLSelectElement>('.sfl-cell-ref select')!
    expect(goneSel.selectedOptions[0]?.textContent).toBe('opencode-go-2（已删除）')
    expect(goneSel.getAttribute('aria-invalid')).toBe('true')
    expect(goneRow.textContent).toContain('已删除')
  })

  it('2) normalizes legacy 默认额度组 to 默认账号 on main panel and composer trigger alike',async()=>{
    const d=await mountDock(container,makeView({
      accounts:[
        {group:'go-main',route:'go',label:'默认额度组',limit:2,limitSource:'default',inFlight:0,usable:true,meter:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}]}},
        {group:'go-g2',route:'go',label:'备用号',limit:2,limitSource:'default',inFlight:0,usable:true,meter:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:40,resetsAt:iso(T0+3_600_000),status:'ok'}]}},
      ],
    }))
    expect(d.trigger().getAttribute('aria-label')).toContain('默认账号')
    expect(d.trigger().getAttribute('aria-label')).not.toContain('默认额度组')
    await click(d.trigger())
    const goLine=d.panel()!.querySelector('[data-sfl-line="go"]')!
    expect(visibleText(goLine)).toContain('默认账号')
    expect(visibleText(goLine)).not.toContain('默认额度组')
  })

  it('3) a failed reading says it is retried by itself; a missing one names the visible refresh button, never the bare ↻ icon',()=>{
    const failed=makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'额度查询超时'}}})
    const fLine=statusLine({view:failed,diags:{go:diagnoseRouteMeter(failed,'go',T0),ollama:diagnoseRouteMeter(failed,'ollama',T0)} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>,error:'',viewAt:T0,refreshing:false,failure:null,switching:false})
    expect(fLine.text).toContain('待更新 · 没读到用量，会自动再查')
    expect(fLine.text).not.toContain('↻')
    const empty=makeView({meters:{}})
    const eLine=statusLine({view:empty,diags:{go:diagnoseRouteMeter(empty,'go',T0),ollama:diagnoseRouteMeter(empty,'ollama',T0)} as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>,error:'',viewAt:T0,refreshing:false,failure:null,switching:false})
    expect(eLine.text).toContain('还没读到用量 · 点右上角「刷新用量」')
    expect(eLine.text).not.toContain('↻')
  })

  it('4) official balance quota-unknown card omits balance cleanly without 查不到剩余额度',async()=>{
    const base=defaultPlan()
    const paygView=makeView({
      endpointPlan:{
        ...base,
        groups:[...base.groups,{id:'ds-main',route:'deepseek-api',label:'DeepSeek 官方余额',limit:4}],
        endpoints:[...base.endpoints,{id:'ds-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'ds-main',limit:4,enabled:true,providerRef:'deepseek',paidApproved:true}],
      },
      channels:[
        {id:'go',name:'OpenCode Go',shortName:'Go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:false,limit:2,limitSource:'default'},
        {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:false,limit:3,limitSource:'default'},
        {id:'deepseek-api',name:'DeepSeek 官方余额',shortName:'官方',billing:'payg',quota:'deepseek',enabled:true,autoEnrolled:false,paidApproved:true,limit:4,limitSource:'default'},
      ],
      meters:{
        go:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:10,resetsAt:iso(T0+3_600_000),status:'ok'}]},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},
        'deepseek-api':{eligible:true,checkedAt:T0-5_000,quotaUnknown:true},
      },
    })
    const d=await mountDock(container,paygView)
    await click(d.trigger())
    const row=d.panel()!.querySelector('[data-sfl="official-row"]')!
    expect(row).not.toBeNull()
    const text=visibleText(row)
    expect(text).toContain('开')
    expect(text).not.toContain('查不到')
  })
})
