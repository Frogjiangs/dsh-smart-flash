// @vitest-environment jsdom
/** 0.4.36 · the first Go or Ollama Cloud account through the form: only a key is asked for, what is written is what DSH's
 * own Models page would write, and a refused key can be pasted again on the spot. */
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {AccountDialogHost,openAddAccount,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {FLASH,GO_CHAT,subscriptionProfile,type Profile} from '../../../subscription/native.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const KEY='sk-' + 'test-FIRST-key-0001'
const tick=()=>new Promise(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}

function fakeApi(providers:Record<string,unknown>={},host:(c:{kind:string})=>unknown=()=>({endpointId:'x',verified:true})) {
  const calls:{what:string;args:unknown[]}[]=[]
  let revision=1
  const api:AccountsApi={
    remotes:{
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision,value:{providers:{...providers}}}]}}),
        mutate:async(ns,ops,rev)=>{calls.push({what:'mutate',args:[ns,ops,rev]})
          for(const op of ops as {path:string[];value?:unknown}[])providers[op.path[1]!]=op.value
          revision++;return {ok:true,value:{}}},
      },
      credentials:{set:async(ref,value)=>{calls.push({what:'set',args:[ref,value]});return {ok:true,value:null}}},
      // DSH's own directory: OpenCode Go is built in, Ollama Cloud is not (0.3.0-rc.3).
      llm:{listConfigurableProviders:async()=>({ok:true,value:[{provider:'opencode-go',displayName:'opencode-go',settingsNs:'llm-pi-ai'},
        ...Object.keys(providers).filter(p=>p!=='opencode-go').map(p=>({provider:p,displayName:'Ollama Cloud',settingsNs:'llm-pi-ai',declared:true}))]})},
    },
    host:async command=>{const c=command as {kind:string}
      calls.push({what:'host',args:[command]})
      return c.kind==='accountCatalog'?{models:null}:host(c)},
  }
  return {api,calls,providers}
}

let root:Root,at:HTMLDivElement
beforeEach(()=>{at=document.createElement('div');document.body.append(at);root=createRoot(at)})
afterEach(()=>{act(()=>root.unmount());document.body.replaceChildren()})
const dialog=()=>document.querySelector('[role=dialog]') as HTMLElement
const button=(text:string)=>[...dialog().querySelectorAll('button')].find(b=>b.textContent===text) as HTMLButtonElement
const keyBox=()=>dialog().querySelector('input[type=password]') as HTMLInputElement
async function open(api:AccountsApi,route?:string) {
  await act(async()=>{root.render(<AccountDialogHost api={api}/>)})
  await act(async()=>{expect(openAddAccount(route)).toBe(true)})
  await settle()
}
async function choose(route:string) {
  await act(async()=>{const s=dialog().querySelector('select')!;s.value=route;s.dispatchEvent(new Event('change',{bubbles:true}))})
  await settle()
}
async function add(key=KEY,label='添加') {
  await act(async()=>{keyBox().value=key})
  await act(async()=>{button(label).click()})
  await settle()
}

describe('第一个订阅账号，只贴一个 Key',()=>{
  it('什么都没接入时，能选的就是这两家，除了 Key 没有别的要填',async()=>{
    await open(fakeApi().api)
    expect(dialog().querySelector('h2')!.textContent).toBe('加账号')
    expect([...dialog().querySelectorAll('option')].map(o=>o.textContent)).toEqual(['OpenCode Go','Ollama Cloud'])
    expect([...dialog().querySelectorAll('input')].map(i=>i.type)).toEqual(['password'])
    expect(dialog().textContent).toContain('密钥在 opencode.ai/console 创建。新账号还要到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，才能用 Flash 1214。')
    await choose('ollama-cloud')
    expect(dialog().textContent).toContain('密钥在 ollama.com/settings/keys 创建。')
    expect(dialog().textContent).not.toContain('Global')
  })

  it('Ollama Cloud：那四样由插件填好，Key 只进 DSH 的凭据，Smart Flash 认这份配置',async()=>{
    const {api,calls}=fakeApi()
    await open(api);await choose('ollama-cloud');await add()
    expect(calls.map(c=>c.what)).toEqual(['mutate','set','host'])
    const [ns,ops,rev]=calls[0]!.args as [string,{op:string;path:string[];value:Profile}[],number]
    expect([ns,rev]).toEqual(['llm-pi-ai',1])
    expect(ops).toEqual([{op:'set',path:['providers','ollama-cloud'],value:{displayName:'Ollama Cloud',api:'openai-completions',
      baseURL:'https://ollama.com/v1',apiKeyEnv:'OLLAMA_CLOUD_API_KEY',models:[{id:'deepseek-v4.1-flash:1214'}]}}])
    expect(subscriptionProfile('ollama','ollama-cloud',ops[0]!.value)).toMatchObject({model:'deepseek-v4.1-flash:1214'})
    expect(calls[1]!.args).toEqual(['OLLAMA_CLOUD_API_KEY',KEY])
    expect(JSON.stringify([calls[0],calls[2]])+document.documentElement.outerHTML+keyBox().value).not.toContain(KEY)
    expect(dialog().textContent).toContain('已加上「Ollama Cloud」。密钥已通过检查，可以用了。')
  })

  it('OpenCode Go：和 DSH 自己的「模型」页一样只写 Key 的名字，地址和全部模型仍由 DSH 管',async()=>{
    const {api,calls}=fakeApi()
    await open(api);await add()
    const ops=calls[0]!.args[1] as {path:string[];value:Profile}[]
    expect(ops).toEqual([{op:'set',path:['providers','opencode-go'],value:{apiKeyEnv:'OPENCODE_GO_API_KEY'}}])
    expect(subscriptionProfile('go','opencode-go',ops[0]!.value)).toMatchObject({model:FLASH,baseURL:GO_CHAT})
    expect(calls[1]!.args).toEqual(['OPENCODE_GO_API_KEY',KEY])
    expect(dialog().textContent).toContain('已加上「OpenCode Go」。')
  })

  it('DSH 里早有同名的供应商（哪怕地址是错的）：原来那份不动，另加一个能用的',async()=>{
    const mine={displayName:'Ollama Cloud',api:'openai-completions',baseURL:'https://ollama.com/api',apiKeyEnv:'MY_KEY',models:[{id:'other'}]}
    const {api,calls,providers}=fakeApi({'ollama-cloud':mine})
    await open(api)
    // The configured one is offered first: adding Go stays one choice away.
    expect(dialog().querySelector('select')!.value).toBe('ollama-cloud')
    await add()
    const ops=calls.find(c=>c.what==='mutate')!.args[1] as {path:string[];value:Profile}[]
    expect(ops[0]!.path).toEqual(['providers','ollama-cloud-2'])
    expect(subscriptionProfile('ollama','ollama-cloud-2',ops[0]!.value)).toMatchObject({baseURL:'https://ollama.com/v1'})
    expect(providers['ollama-cloud']).toBe(mine)
  })

  it('刚打开表单，别处就加好了同一个：不覆盖',async()=>{
    const {api,calls,providers}=fakeApi()
    await open(api)
    providers['opencode-go']={apiKeyEnv:'SOMEONE_ELSE'}
    await add()
    expect(calls.filter(c=>c.what!=='host')).toEqual([])
    expect(dialog().textContent).toContain('没有保存')
  })

  it('Key 被拒绝：当场说清，光标回到 Key，重贴只换 Key，不会再加一个账号',async()=>{
    const answers=[{verified:false,reason:'SERVICE_HTTP_401'},{verified:true}]
    const {api,calls}=fakeApi({},()=>answers.shift())
    await open(api);await choose('ollama-cloud');await add('sk-test-wrong')
    expect(dialog().textContent).toContain('「Ollama Cloud」已加上，但密钥没通过检查。')
    expect(document.activeElement).toBe(keyBox())
    expect(keyBox().value).toBe('')
    // Smart Flash already uses it: taking it back is DSH's own delete.
    expect(button('删除这个账号')).toBeUndefined()
    // Closing does not take it back, so the button does not say 取消.
    expect(dialog().querySelector('[data-sfl="acc-cancel"]')!.textContent).toBe('关闭')
    await add(KEY,'只重试密钥')
    expect(calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(calls.filter(c=>c.what==='set').map(c=>c.args[1])).toEqual(['sk-test-wrong',KEY])
    expect(dialog().textContent).toContain('密钥已通过检查')
  })

  it('一个对话都没打开时也加得上：线路自己会用它，只是现在验不了 Key',async()=>{
    const {api}=fakeApi({},()=>{throw Error('NO_OPEN_SESSION')})
    await open(api);await add()
    expect(dialog().textContent).toContain('已加上「OpenCode Go」。核对过密钥和额度后才会用它。')
  })
})
