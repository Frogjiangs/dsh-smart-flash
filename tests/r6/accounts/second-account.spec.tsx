// @vitest-environment jsdom
/** 加第二个账号：加上就在页面上，别的窗口同时改的、自己手上正改的，都不丢，也不问人；
 * 「再加一个账号」里写「OpenCode Go」，不列一串没复制过来的模型名。真面板、真表单，账号由产品自己的 runAccountCommand 接进方案。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {accountsPlugin} from '../../../subscription/client-accounts.tsx'
import {runAccountCommand,type AccountCommand} from '../../../subscription/accounts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {GO_CHAT} from '../../../subscription/native.mjs'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {T0,cleanups,click,deferred,makeView,mountDock,poll,setViewport,statusesOf} from '../subscription-ui/fixture.tsx'

const KEY='sk-' + 'test-second-account-0001'
const settle=async()=>{for(let i=0;i<8;i++)await act(async()=>{await new Promise(r=>setTimeout(r,0))})}
const el=<T extends HTMLElement=HTMLElement>(key:string)=>document.querySelector<T>(`[data-sfl="${key}"]`)
const parent=(route:string)=>document.querySelector<HTMLElement>(`[data-sfl-parent="${route}"]`)!

let container:HTMLDivElement,sessions=0
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1282,822)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const saved=(view:LiveViewExt,plan:EndpointPlan):LiveViewExt=>
  ({...view,endpointPlan:{...plan,revision:view.endpointPlan.revision+1},endpoints:statusesOf(plan)})
const renamed=(plan:EndpointPlan,id:string,label:string):EndpointPlan=>({...plan,groups:plan.groups.map(g=>g.id===id?{...g,label}:g)})

/** The management page over a fake DSH. `afterBind`: runs once the account is stored and before the form hears back,
 * which is while the Host reads the new key's quota. */
async function manage(view=makeView(),afterBind?:()=>unknown) {
  // A session remembers its page: each test is its own.
  const d=await mountDock(container,view,{id:'second-'+ ++sessions})
  const providers:Record<string,unknown>={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'},'ollama-cloud':{apiKeyEnv:'OLLAMA_CLOUD_API_KEY',displayName:'Ollama Cloud'}}
  let revision=1
  const ok=(value:unknown)=>({ok:true,value})
  const host=async(command:unknown)=>{
    const c=command as AccountCommand
    if(c.kind==='accountCatalog')return {models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT},{id:'minimax-m3',name:'MiniMax M3',api:'anthropic-messages'},
      {id:'grok-4.7',name:'Grok 4.7',api:'openai-responses'}]}
    return runAccountCommand(c,{read:()=>d.current().endpointPlan,check(){},save:plan=>{d.setView(saved(d.current(),plan))},
      verify:async()=>{await afterBind?.()}})
  }
  accountsPlugin.apply({
    remote:{$host:{isLoopback:true},
      settings:{describe:async()=>ok({namespaces:[{ns:'llm-pi-ai',revision,value:{providers:{...providers}}}]}),
        mutate:async(_ns:string,ops:{path:string[];value:unknown}[])=>{for(const o of ops)providers[o.path[1]!]=o.value;revision++;return ok({})}},
      credentials:{set:async()=>ok(null)},
      // DSH names a built-in provider by its id (0.3.0-rc.2 and rc.4).
      llm:{listConfigurableProviders:async()=>ok(Object.keys(providers).map(provider=>({provider,settingsNs:'llm-pi-ai',
        displayName:(providers[provider] as {displayName?:string}).displayName??provider})))},
    },
    fiber:{},get:()=>({request:async(_id:string,command:unknown)=>ok(await host(command))}),
    sessions:{list:{getSnapshot:()=>({ids:['s']})}},effect:(f:()=>()=>void)=>{cleanups.push(f())},slots:{inject(){}},
  } as never)
  await click(d.trigger())
  await click(el('endpoints')!)
  return {...d,providers,
    otherWindow:(change:(plan:EndpointPlan)=>EndpointPlan)=>d.setView(saved(d.current(),change(d.current().endpointPlan)))}
}
async function openForm(route='go') {
  await click(parent(route).querySelector<HTMLElement>('[data-sfl="add-account"]')!)
  await settle()
}
async function add() {
  await act(async()=>{el<HTMLInputElement>('acc-key')!.value=KEY})
  await click(el('acc-submit')!)
  await settle()
}
const accounts=()=>parent('go').querySelector('[data-sfl="parent-summary"]')!.textContent

describe('加完第二个账号，管理页的样子',()=>{
  it('加完说已加上，页面上就是两个账号',async()=>{
    await manage()
    await openForm();await add()
    expect(el('acc-status')!.textContent).toContain('已加上「OpenCode Go 2」')
    await click(el('acc-done')!);await settle()
    expect(accounts()).toContain('2 个账号')
  })

  it('还在核对密钥，页面就先看到了新账号',async()=>{
    const read=deferred<void>()
    await manage(makeView(),()=>read.promise)
    await openForm();await add()
    await poll(T0+20_000)
    expect(el('acc-status')!.textContent).toBe('正在接入 Smart Flash…')
    expect(accounts()).toContain('2 个账号')
    read.resolve();await settle()
    await click(el('acc-done')!);await settle()
    expect(accounts()).toContain('2 个账号')
  })

  it('同一账号的另一把密钥：还是一个账号，两把密钥',async()=>{
    await manage()
    await openForm()
    await click(document.querySelectorAll<HTMLElement>('.sfl-acc-radios input')[1]!)
    await add()
    await click(el('acc-done')!);await settle()
    expect(parent('go').querySelectorAll('[data-sfl-endpoint]')).toHaveLength(2)
  })

  it('原来关着的那个账号，重新贴密钥加回来：只存一次，打开了',async()=>{
    const view=makeView(),plan={...view.endpointPlan,endpoints:view.endpointPlan.endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e)}
    const d=await manage({...view,endpointPlan:plan,endpoints:statusesOf(plan)})
    delete d.providers['opencode-go']
    await openForm();await add()
    await click(el('acc-done')!);await settle()
    const plan2=d.current().endpointPlan
    expect([plan2.revision,plan2.endpoints.find(e=>e.route==='go')!.enabled]).toEqual([plan.revision+1,true])
  })

  it('加的同时别的窗口也改了：两样都在，页面上都看得到',async()=>{
    const d=await manage(makeView(),()=>{d.otherWindow(p=>renamed(p,'ollama-main','别处改的名'))})
    await openForm();await add()
    await click(el('acc-done')!);await settle()
    expect(accounts()).toContain('2 个账号')
    expect(parent('ollama').textContent).toContain('别处改的名')
  })

  const changes:[string,(p:EndpointPlan)=>EndpointPlan,(row:HTMLElement)=>unknown,unknown][]=[
    ['改了它的上限',p=>({...p,groups:p.groups.map((g,i)=>i===p.groups.length-1?{...g,limit:1}:g),endpoints:p.endpoints.map((e,i)=>i===p.endpoints.length-1?{...e,limit:1}:e)}),
      row=>row.querySelector<HTMLInputElement>('[data-sfl-field$=":limit"]')!.value,'1'],
    ['停用了它',p=>({...p,endpoints:p.endpoints.map((e,i)=>i===p.endpoints.length-1?{...e,enabled:false}:e)}),
      row=>row.querySelector('[role="switch"]')!.getAttribute('aria-checked'),'false']]
  it.each(changes)('还在核对密钥，别的窗口%s：页面跟着变',async(_,change,shown,want)=>{
    const read=deferred<void>()
    const d=await manage(makeView(),()=>read.promise)
    await openForm();await add()
    d.otherWindow(change)
    await poll(T0+20_000)
    read.resolve();await settle()
    await click(el('acc-done')!);await settle()
    const added=d.current().endpointPlan.groups.at(-1)!
    expect(shown(document.querySelector<HTMLElement>(`[data-sfl-group-edit="${added.id}"]`)!)).toBe(want)
  })

  it('加完以后别的窗口改了这个新账号：页面跟着变',async()=>{
    const d=await manage()
    await openForm();await add()
    await click(el('acc-done')!);await settle()
    const added=d.current().endpointPlan.groups.at(-1)!
    d.otherWindow(p=>renamed(p,added.id,'别处改的名'))
    await poll(T0+60_000)
    expect(parent('go').textContent).toContain('别处改的名')
  })

  it('名字改到一半去加账号：名字存住，账号也加上，两样都在',async()=>{
    const d=await manage()
    await click(parent('ollama').querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    const name=parent('ollama').querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    act(()=>{
      name.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(name,'我改的名')
      name.dispatchEvent(new Event('input',{bubbles:true}))
    })
    act(()=>name.blur())
    await openForm();await add()
    await click(el('acc-done')!);await settle()
    const plan=d.current().endpointPlan
    expect(plan.endpoints.filter(e=>e.route==='go').map(e=>e.providerRef??'opencode-go')).toEqual(['opencode-go','opencode-go-2'])
    expect(plan.groups.find(g=>g.id==='ollama-main')!.label).toBe('我改的名')
    expect(document.body.textContent).not.toMatch(/其他窗口|未保存/)
  })
})

describe('「再加一个账号」的窗口',()=>{
  it('写「OpenCode Go」，新账号也按这个名字起；不列没复制过来的模型',async()=>{
    const d=await manage()
    await openForm()
    const form=el('add-account-dialog')!
    expect([...form.querySelectorAll('option')].map(o=>o.textContent)).toEqual(['OpenCode Go','Ollama Cloud'])
    expect(el<HTMLInputElement>('acc-name')!.value).toBe('OpenCode Go 2')
    expect(form.textContent).toContain('1 个模型从「OpenCode Go」复制。新账号还要到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global')
    expect(form.textContent).not.toMatch(/opencode-go|没复制过来|MiniMax|Grok/)
    await add()
    expect((d.providers['opencode-go-2'] as {displayName:string}).displayName).toBe('OpenCode Go 2')
  })

  it('名字和看得见的第一个账号一样，照旧拦下',async()=>{
    await manage()
    await openForm()
    const name=el<HTMLInputElement>('acc-name')!
    act(()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(name,'OpenCode Go')
      name.dispatchEvent(new Event('input',{bubbles:true}))
    })
    expect(el('add-account-dialog')!.textContent).toContain('已有同名的账号，请换个名称。')
    expect(el<HTMLButtonElement>('acc-submit')!.disabled).toBe(true)
  })
})
