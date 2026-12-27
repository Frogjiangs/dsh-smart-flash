// @vitest-environment jsdom
/** 一家都没接入时，首页和管理页的「加账号」都当场打开只填 Key 的表单，不把人送去别的页面。
 * 只有 DSH 没给写设置的接口时，首页才退回「设置 → 模型」。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {accountsPlugin} from '../../../subscription/client-accounts.tsx'
import {T0,cleanups,click,makeView,mountDock,setViewport,visibleText} from './fixture.tsx'

const tick=(ms=0)=>new Promise<void>(r=>setTimeout(r,ms))

async function waitFor(check:()=>boolean,ms=5000):Promise<boolean>{
  const end=performance.now()+ms
  do{
    await act(async()=>{await tick(20)})
    if(check())return true
  }while(performance.now()<end)
  return check()
}

function showBox(el:HTMLElement):void{
  el.getBoundingClientRect=()=>({width:120,height:32,top:10,left:10,right:130,bottom:42,x:10,y:10,toJSON:()=>({})} as DOMRect)
}

/** Fake DSH shell: 账号菜单 → 设置 → 模型 tab, which mounts DSH's 「添加模型提供商」 button. */
function fakeDshChrome(){
  const events:string[]=[]
  const launcher=document.createElement('button')
  launcher.type='button'
  launcher.setAttribute('aria-label','账号菜单')
  launcher.textContent='更多'
  showBox(launcher)
  launcher.addEventListener('click',()=>{
    events.push('launcher')
    setTimeout(()=>{
      const settings=document.createElement('button')
      settings.type='button'
      settings.setAttribute('role','menuitem')
      settings.textContent='设置Ctrl + ,'
      showBox(settings)
      settings.addEventListener('click',()=>{
        events.push('settings')
        setTimeout(()=>{
          const general=document.createElement('button')
          general.type='button'
          general.textContent='通用设置'
          showBox(general)
          const models=document.createElement('button')
          models.type='button'
          models.setAttribute('role','tab')
          models.textContent='模型'
          showBox(models)
          models.addEventListener('click',()=>{
            events.push('models')
            if(!document.querySelector('[data-test-dsh="add-provider"]')){
              const add=document.createElement('button')
              add.type='button'
              add.dataset.testDsh='add-provider'
              add.textContent='添加模型提供商'
              showBox(add)
              document.body.append(add)
              add.focus()
            }
          })
          document.body.append(general,models)
        },10)
      })
      document.body.append(settings)
    },10)
  })
  document.body.append(launcher)
  return {events}
}

function installAccounts(){
  const disposers:(()=>void)[]=[]
  const calls={mutate:0,set:0}
  const providers:Record<string,unknown>={}
  const remotes={
    settings:{
      describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),
      mutate:async(_ns:string,ops:{path:string[];value:unknown}[])=>{calls.mutate++;for(const op of ops)providers[op.path[1]!]=op.value;return {ok:true,value:{}}},
    },
    credentials:{set:async()=>{calls.set++;return {ok:true,value:null}}},
    llm:{listConfigurableProviders:async()=>({ok:true,value:[
      {provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
      {provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'},
    ]})},
  }
  const ctx={
    remote:remotes,
    sessions:{list:{getSnapshot:()=>({ids:[]})}},
    effect(fn:()=>()=>void){disposers.push(fn())},
    slots:{inject(){},register(){return ()=>{}}},
  }
  accountsPlugin.apply(ctx as never)
  return {calls,providers,reset:()=>{for(const fn of disposers.splice(0))fn()}}
}

let container:HTMLDivElement
let resetAccounts:(()=>void)|undefined
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  resetAccounts?.()
  resetAccounts=undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const accountDialog=()=>document.querySelector<HTMLElement>('[data-sfl="add-account-dialog"]')
const addProvider=()=>document.querySelector<HTMLButtonElement>('[data-test-dsh="add-provider"]')
const isReading=()=>{
  const dlg=accountDialog()
  return dlg!==null&&(dlg.textContent??'').includes('正在读取供应商')
}

const MISSING={eligible:false,lastAttemptAt:T0-4000,reason:'DSH 中没有这个供应商'}
const nothingYet=()=>makeView({meters:{go:MISSING,ollama:MISSING}})
const providerBox=()=>accountDialog()!.querySelector<HTMLSelectElement>('[data-sfl="acc-provider"]')!
const keyBox=()=>accountDialog()!.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!

async function openForm(from:'home'|'manage',typing=false) {
  const {events}=fakeDshChrome()
  const accounts=installAccounts()
  resetAccounts=accounts.reset
  const d=await mountDock(container,typing?makeView():nothingYet())
  await click(d.trigger())
  if(from==='home')await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!)
  else{
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    if(typing){
      await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl-parent="go"] [data-sfl="account-open"]')!)
      const alias=d.panel()!.querySelector<HTMLInputElement>('.sfl-acct-edit:not([hidden]) input.sfl-cell-alias')!
      await act(async()=>{
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(alias,'保留这个名字')
        alias.dispatchEvent(new Event('input',{bubbles:true}))
      })
      expect(alias.value).toBe('保留这个名字')
      // 真的点一下会先离开正在打字的格子。
      await act(async()=>{alias.focus();alias.blur()})
    }
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl-parent="go"] [data-sfl="add-account"]')!)
  }
  expect(await waitFor(()=>accountDialog()!==null&&!isReading())).toBe(true)
  return {d,events,accounts}
}

describe('一家都没接入时加账号',()=>{
  it.each(['home','manage'] as const)('%s：当场贴 Key，面板不关，不打开 DSH 设置',async from=>{
    const {d,events,accounts}=await openForm(from)
    expect(visibleText(accountDialog()!)).not.toMatch(/设置\s*→\s*模型|添加模型提供商/)
    expect(providerBox().value).toBe('opencode-go')
    expect(accounts.calls).toEqual({mutate:0,set:0})
    await act(async()=>{keyBox().value='sk-test-first-0001'})
    await click(accountDialog()!.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!)
    expect(await waitFor(()=>accountDialog()?.querySelector('[data-sfl="acc-done"]')!=null)).toBe(true)
    expect(accounts.calls).toEqual({mutate:1,set:1})
    expect(accounts.providers).toEqual({'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'}})
    await click(accountDialog()!.querySelector<HTMLButtonElement>('[data-sfl="acc-done"]')!)
    expect(d.panel()?.getAttribute('data-sfl-page')).toBe(from==='home'?'main':'endpoints')
    expect(events).toEqual([])
    expect(d.sent.filter(c=>c.kind!=='read'&&c.kind!=='refresh')).toEqual([])
  })

  it('DSH 没给写设置的接口：首页改去「设置 → 模型」，焦点落在宿主添加入口',async()=>{
    fakeDshChrome()
    const d=await mountDock(container,nothingYet())
    await click(d.trigger())
    const add=d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    expect(add).not.toBeNull()
    await click(add)
    expect(await waitFor(()=>addProvider()!==null&&d.panel()===null)).toBe(true)
    expect(document.activeElement).toBe(addProvider())
  })

  it('取消：什么都没存，回到管理页',async()=>{
    const {d,events,accounts}=await openForm('manage')
    await click(accountDialog()!.querySelector<HTMLButtonElement>('[data-sfl="acc-cancel"]')!)
    expect(accountDialog()).toBeNull()
    expect(d.panel()?.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(accounts.calls).toEqual({mutate:0,set:0})
    expect(events).toEqual([])
  })

  it('名字改到一半就去加账号：名字存住，表单照样打开',async()=>{
    const {d,events,accounts}=await openForm('manage',true)
    await click(accountDialog()!.querySelector<HTMLButtonElement>('[data-sfl="acc-cancel"]')!)
    const alias=d.panel()?.querySelector<HTMLInputElement>('.sfl-acct-edit:not([hidden]) input.sfl-cell-alias')
    expect(alias?.value).toBe('保留这个名字')
    expect(d.sent.filter(c=>c.kind==='changePlan')).toEqual([{kind:'changePlan',change:{group:'go-main',set:{label:'保留这个名字'}}}])
    expect(events).toEqual([])
    expect(accounts.calls).toEqual({mutate:0,set:0})
  })
})
