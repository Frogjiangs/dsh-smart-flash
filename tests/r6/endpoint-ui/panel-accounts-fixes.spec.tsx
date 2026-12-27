// @vitest-environment jsdom
/** Real-world panel-accounts regression tests (red -> green):
 * 1. Deleted provider status tag matches header (橙「已失效」, never「读取失败」; red reserved for auth/billing/permission/model faults); dynamic custom providers never falsely flagged as deleted.
 * 2. Single-key accounts collapse duplicate 「账号名称」/「名称」 into one synced input; multi-key distinguishes 「账号名称」 vs 「Key 名称」; switch aligns with row inputs.
 * 3. PAYG/unknown routes allow setting fixed concurrency limits (never auto) & Enter applies; AddAccountDialog submits on Enter and never silently switches an unconfigured requested provider.
 */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointPlan,type EndpointStatus} from '../../../src/endpoints.ts'
import {goneEndpointsOf} from '../../../subscription/client-endpoints.tsx'
import {useSaves} from '../../../subscription/client-cells.tsx'
import type {Providers,RouteMeta} from '../../../subscription/client-providers.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {EndpointEditor,served,servedStatuses} from '../subscription-ui/served.ts'
import {ConcurrencyControl} from '../../../subscription/client-channels.tsx'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {bindEndpoint} from '../../../subscription/accounts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {click,errorOf,leave,mountEditor,type} from './editor-rig.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

let host:HTMLDivElement
let root:Root
beforeEach(()=>{
  host=document.createElement('div')
  document.body.append(host)
  root=createRoot(host)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  act(()=>root.unmount())
  host.remove()
  document.body.replaceChildren()
})

const tick=()=>new Promise<void>(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}
function setVal(el:HTMLInputElement,value:string):void {
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
  act(()=>{setter.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))})
}

/** 只看画出来的样子，不改东西。 */
function EditorHarness({plan,statuses,providers=undefined,routeMeta}:{plan:EndpointPlan;statuses:EndpointStatus[];providers?:Providers;routeMeta?:RouteMeta}) {
  const saves=useSaves(async()=>({ok:false,error:'TEST_ONLY'}))
  return <EndpointEditor plan={plan} statuses={statuses} saves={saves} providers={providers} routeMeta={routeMeta}/>
}

describe('1 · 已失效状态一致性与自定义供应商不误判',()=>{
  it('shows red 已失效 (not 读取失败) on a deleted provider row matching header 1 个已失效 and vocabulary rules',()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:2,
      groups:[...base.groups,{id:'go-gone',route:'go',label:'已删测试号',limit:2}],
      endpoints:[
        ...base.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'opencode-go'}:e),
        {id:'go-3',label:'已删测试号',route:'go',group:'go-gone',limit:2,enabled:true,providerRef:'opencode-go-deleted'},
      ],
    }
    const statuses:EndpointStatus[]=plan.endpoints.map(e=>({
      ...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,
      state:e.id==='go-3'?'cooldown':e.enabled?'ready':'disabled',
      ...(e.id==='go-3'?{checkState:'fail',reason:'供应商已被删除。到设置里重新添加，或换一个接入点。'}:{}),
    } as EndpointStatus))
    act(()=>{
      root.render(<EditorHarness plan={plan} statuses={statuses}
        providers={[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]}/>)
    })
    const goParent=host.querySelector('[data-sfl-parent="go"]')!
    expect(goParent.querySelector('[data-sfl="parent-summary"]')!.textContent).toContain('1 个已删除')
    const goneRow=host.querySelector('[data-sfl-endpoint="go-3"]')!
    const tag=goneRow.querySelector('[data-sfl="endpoint-status"] .sfl-tag')!
    expect(tag.textContent).toBe('已删除')
    expect(tag.getAttribute('data-tone')).toBe('bad')
    expect(tag.textContent).not.toBe('读取失败')
  })

  it('recognizes dynamically opted-in custom providers even when view.providers omits route on them',()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:3,
      groups:[...base.groups,{id:'custom-mystery-main',route:'custom-mystery',label:'默认账号',limit:2}],
      endpoints:[
        ...base.endpoints,
        {id:'custom-mystery-1',label:'自建中转 Flash',route:'custom-mystery',group:'custom-mystery-main',limit:2,enabled:true,paidApproved:true,providerRef:'custom-mystery'},
      ],
    }
    // Exactly what Host configuredProviders() emits when DEFAULT_REGISTRY doesn't know custom-mystery:
    const providers:NonNullable<Providers>=[
      {id:'opencode-go',name:'OpenCode Go',route:'go'},
      {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
      {id:'custom-mystery',name:'自建中转 Flash'},
    ]
    const routeMeta={
      go:{name:'OpenCode Go',defaultProvider:'opencode-go',subscription:true},
      ollama:{name:'Ollama Cloud',defaultProvider:'ollama-cloud',subscription:true},
      'custom-mystery':{name:'自建中转 Flash',defaultProvider:'custom-mystery',subscription:false},
    }
    const statuses:EndpointStatus[]=plan.endpoints.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,state:e.enabled?'ready':'disabled'}))
    expect(goneEndpointsOf(plan,servedStatuses(plan,statuses,undefined,undefined,providers))).toEqual([])

    // Live PAYG routes are managed in DiscoveredChannels rather than duplicated in top EndpointEditor.
    act(()=>{root.render(<EditorHarness plan={plan} statuses={statuses} providers={providers} routeMeta={routeMeta}/>)})
    expect(host.querySelector('[data-sfl-parent="custom-mystery"]')).toBeNull()

    // A custom subscription provider whose view.providers entry omits route still renders cleanly without false 已失效.
    const subMeta={...routeMeta,'custom-mystery':{...routeMeta['custom-mystery'],subscription:true}}
    act(()=>{root.render(<EditorHarness plan={plan} statuses={statuses} providers={providers} routeMeta={subMeta}/>)})
    const customParent=host.querySelector('[data-sfl-parent="custom-mystery"]')!
    expect(customParent.querySelector('[data-sfl="parent-summary"]')!.textContent).toContain('1 个账号 · 全部可用')
    expect(customParent.querySelector('[data-sfl="parent-summary"]')!.textContent).not.toContain('已删除')
    const sel=customParent.querySelector<HTMLSelectElement>('.sfl-cell-ref select')!
    expect(sel.getAttribute('aria-invalid')).toBeNull()
    expect(sel.selectedOptions[0]!.textContent).not.toContain('已删除')
  })
})

describe('2 · 单 key 账号合并名称框与开关对齐',()=>{
  it('renders a single 账号名称 input for a 1-key account and stores it on both the account and its key',async()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:4,
      groups:base.groups.map(g=>g.id==='go-main'?{...g,label:'Go 主号'}:g),
      endpoints:base.endpoints.map(e=>e.id==='go-1'?{...e,label:'Go 主号',providerRef:'opencode-go'}:e),
    }
    const page=mountEditor(plan,{
      providers:[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'opencode-go-2',name:'Go 备用',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]})
    const names=()=>[...page.host.querySelectorAll<HTMLInputElement>('[data-sfl-group-edit="go-main"] input[data-sfl-field$=":label"]')]
    expect(names().map(i=>i.labels?.[0]?.textContent)).toEqual(['账号名称'])
    expect(names()[0]!.value).toBe('Go 主号')

    // Cleared: said once, beside the one input.
    type(names()[0]!,'')
    await leave(names()[0]!)
    expect(errorOf(names()[0]!)).toBe('请填写名称。')
    expect(page.host.querySelectorAll('.sfl-field-error')).toHaveLength(1)
    expect(page.sent).toEqual([])

    // Renaming updates BOTH group.label and endpoint.label in one shot.
    type(names()[0]!,'Go 公司号')
    await leave(names()[0]!)
    expect(page.sent).toHaveLength(1)
    const next=validateEndpoints(page.plan())
    expect(next.groups.find(g=>g.id==='go-main')!.label).toBe('Go 公司号')
    expect(next.endpoints.find(e=>e.id==='go-1')!.label).toBe('Go 公司号')

    // Adding a 2nd key to the same account splits cleanly into 账号名称 + 密钥名称.
    await click(page.host.querySelector<HTMLButtonElement>('[data-sfl-group-edit="go-main"] [data-sfl="add-endpoint"]')!)
    expect(names().map(i=>i.labels?.[0]?.textContent)).toEqual(['账号名称','密钥名称','密钥名称'])
  })

  it('puts the account switch directly in .sfl-acct-line and has no .sfl-switch-state in the editor',()=>{
    const plan={...defaultEndpoints(),revision:4}
    const statuses:EndpointStatus[]=plan.endpoints.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,state:e.enabled?'ready':'disabled'}))
    act(()=>{root.render(<EditorHarness plan={plan} statuses={statuses}/>)})
    const line=host.querySelector<HTMLElement>('.sfl-acct-line')!
    const sw=line.querySelector<HTMLElement>('.sfl-switch')!
    expect(sw.parentElement).toBe(line)
    expect(host.querySelector('[data-sfl="endpoint-editor"]')?.querySelector('.sfl-switch-state')).toBeNull()
  })
})

describe('3 · 按量并发可调固定上限与加账号防误选/回车提交',()=>{
  it('allows setting a fixed concurrency limit on PAYG routes (without auto) and applies on Enter',()=>{
    const calls:[string,string,number|undefined][]=[]
    const view={
      endpointPlan:defaultEndpoints(),
      endpoints:[],
      pick:'auto',
      meters:{},
      receipts:[],
      channels:[{id:'deepseek',name:'DeepSeek API',shortName:'DeepSeek',billing:'payg',quota:'none',enabled:true,autoEnrolled:false,limit:2,limitSource:'default'}],
    } as unknown as LiveViewExt
    act(()=>{
      root.render(<ConcurrencyControl view={view}
        groups={[{id:'ds-main',route:'deepseek',label:'默认账号',limit:2,limitSource:'default',limitMode:'fixed',inFlight:0}]}
        channels={view.channels} busy={false}
        onSetLimitMode={(gid,mode,lim)=>{calls.push([gid,mode,lim])}}/>)
    })
    const det=host.querySelector<HTMLDetailsElement>('[data-sfl-group-limit="ds-main"]')!
    det.open=true
    expect(det.querySelector('[data-sfl="mode-auto"]')).toBeNull()
    expect(det.querySelector('[data-sfl="payg-no-auto"]')).not.toBeNull()
    const input=det.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    expect(input).not.toBeNull()
    setVal(input,'5')
    act(()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))})
    expect(calls).toEqual([['ds-main','fixed',5]])
  })

  it('AddAccountDialog submits on Enter in key input and offers the requested route itself when it is not configured yet',async()=>{
    let rev=1
    const providers:Record<string,unknown>={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:'deepseek-v4.1-flash'}]}}
    const mutated:string[]=[]
    const api:AccountsApi={
      remotes:{
        settings:{
          describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:rev,value:{providers:{...providers}}}]}}),
          mutate:async(_ns,ops)=>{
            for(const op of ops as {path:string[];value:unknown}[]){providers[op.path[1]!]=op.value;mutated.push(op.path[1]!)}
            rev++
            return {ok:true,value:{}}
          },
        },
        credentials:{set:async()=>({ok:true,value:{}})},
        llm:{listConfigurableProviders:async()=>({ok:true,value:[
          {provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
          {provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'},
        ]})},
      },
      host:async cmd=>(cmd as {kind:string}).kind==='accountCatalog'?{models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:'https://opencode.ai/inference/go/openai/v1'}]}:{endpointId:'go-2',verified:true},
    }

    // Part A: Requesting unconfigured 'ollama-cloud' MUST NOT silently select 'opencode-go': it is the first Ollama account.
    act(()=>{root.render(<AddAccountDialog api={api} route="ollama-cloud" onClose={()=>{}}/>)})
    await settle()
    expect(host.querySelector<HTMLSelectElement>('[data-sfl="acc-provider"]')!.value).toBe('ollama-cloud')
    expect(host.textContent).toContain('密钥在 ollama.com/settings/keys 创建。')
    expect(host.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!.disabled).toBe(false)

    // Part B: Requesting configured 'opencode-go', pasting key and pressing Enter submits directly!
    act(()=>{root.render(<AddAccountDialog api={api} route="opencode-go" onClose={()=>{}}/>)})
    await settle()
    const keyInput=host.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
    act(()=>{keyInput.value='sk-' + 'enter-submit-test-0001'})
    act(()=>{keyInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))})
    await settle()
    expect(mutated).toEqual(['opencode-go-2'])
    expect(host.querySelector('[data-sfl="acc-done"]')).not.toBeNull()
  })

  it('bindEndpoint strips @ from Smart Flash labels so email-style account names never break EndpointEditor validation',()=>{
    const next=bindEndpoint(defaultEndpoints(),{kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'work@team',source:'opencode-go',share:false})
    expect(next.groups.at(-1)!.label).not.toContain('@')
    expect(next.endpoints.at(-1)!.label).not.toContain('@')
  })
})

describe('4 · 跨边界协同修复（panel-live × panel-accounts）',()=>{
  it('AddAccountDialog fires onChanged immediately on success so the accounts page refreshes without waiting 5s',async()=>{
    let rev=1
    const providers:Record<string,unknown>={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:'deepseek-v4.1-flash'}]}}
    const onChanged=vi.fn()
    const api:AccountsApi={
      remotes:{
        settings:{
          describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:rev,value:{providers:{...providers}}}]}}),
          mutate:async(_ns,ops)=>{
            for(const op of ops as {path:string[];value:unknown}[])providers[op.path[1]!]=op.value
            rev++
            return {ok:true,value:{}}
          },
        },
        credentials:{set:async()=>({ok:true,value:{}})},
        llm:{listConfigurableProviders:async()=>({ok:true,value:[{provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'}]})},
      },
      host:async cmd=>(cmd as {kind:string}).kind==='accountCatalog'?{models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:'https://opencode.ai/inference/go/openai/v1'}]}:{endpointId:'go-2',verified:true},
    }
    act(()=>{root.render(<AddAccountDialog api={api} route="opencode-go" onClose={()=>{}} onChanged={onChanged}/>)})
    await settle()
    const keyInput=host.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
    act(()=>{keyInput.value='sk-' + 'instant-refresh-0001'})
    act(()=>{host.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!.click()})
    await settle()
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('ConcurrencyControl renders inline limitNote',()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:5,
      groups:[...base.groups,{id:'go-off',route:'go',label:'停用号',limit:2},{id:'go-gone',route:'go',label:'失效号',limit:2}],
      endpoints:[
        ...base.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'opencode-go'}:e),
        {id:'go-2',label:'停用号',route:'go',group:'go-off',limit:2,enabled:false,providerRef:'opencode-go-2'},
        {id:'go-3',label:'失效号',route:'go',group:'go-gone',limit:2,enabled:true,providerRef:'opencode-go-deleted'},
      ],
    }
    const now=Date.now()
    const view:LiveViewExt={
      endpointPlan:plan,
      endpoints:plan.endpoints.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,state:e.enabled?'ready':'disabled'})),
      pick:'auto',
      providers:[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'opencode-go-2',name:'Go 2',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}],
      meters:{
        go:{eligible:true,checkedAt:now-5_000,windows:[{key:'rolling',percent:20,resetsAt:new Date(now+3_600_000).toISOString(),status:'ok'}]},
        ollama:{eligible:true,checkedAt:now-5_000,includedUsd:16,allowanceUsd:20},
      },
      receipts:[],
    }
    act(()=>{
      root.render(<ConcurrencyControl view={served(view)}
        groups={[{id:'go-main',route:'go',label:'Go 主号',limit:2,limitSource:'default',limitMode:'fixed',inFlight:1}]}
        busy={false} note={{tone:'error',text:'还有 1 个请求在途，结束后才能调整。'}} onSetLimitMode={()=>{}}/>)
    })
    expect(host.querySelector('[data-sfl="limit-note"]')!.textContent).toContain('还有 1 个请求在途')
  })

  it('lets the last key of a subscription beyond the core two be deleted, in DSH or gone from it',()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:4,
      groups:[...base.groups,{id:'qwen-main',route:'qwen-token-plan-cn',label:'默认账号',limit:2}],
      endpoints:[
        ...base.endpoints,
        {id:'qwen-1',label:'Qwen CN',route:'qwen-token-plan-cn',group:'qwen-main',limit:2,enabled:true,providerRef:'qwen-team'},
      ],
    }
    const statuses:EndpointStatus[]=plan.endpoints.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:e.limit,state:e.enabled?'ready':'disabled'}))
    const routeMeta={
      go:{name:'OpenCode Go',defaultProvider:'opencode-go',subscription:true},
      ollama:{name:'Ollama Cloud',defaultProvider:'ollama-cloud',subscription:true},
      'qwen-token-plan-cn':{name:'Qwen CN',defaultProvider:'qwen-token-plan-cn',subscription:true},
    }
    act(()=>{
      root.render(<EditorHarness plan={plan} statuses={statuses}
        providers={[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},{id:'qwen-team',name:'Qwen 团队',route:'qwen-token-plan-cn'}]}
        routeMeta={routeMeta}/>)
    })
    const qwenRow=host.querySelector('[data-sfl-endpoint="qwen-1"]')!
    expect(qwenRow.querySelector<HTMLButtonElement>('[data-sfl="remove-endpoint"]')!.disabled).toBe(false)

    // The same once it is deleted from DSH (gone).
    act(()=>{
      root.render(<EditorHarness plan={plan} statuses={statuses}
        providers={[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]}
        routeMeta={routeMeta}/>)
    })
    expect(host.querySelector('[data-sfl-endpoint="qwen-1"]')!.querySelector<HTMLButtonElement>('[data-sfl="remove-endpoint"]')!.disabled).toBe(false)
  })
})
