// @vitest-environment jsdom
/** 再加一个账号弹窗 · 一家都没接入时直接列出两家，402/403 明确提示核对订阅且不把 Ollama 写成 OpenCode。 */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {AccountDialogHost,openAddAccount,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {GO_CHAT} from '../../../subscription/native.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const KEY='sk-' + 'test-twins-account-key-0001'
const tick=()=>new Promise(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}

function makeApi(opts:{
  providers:Record<string,unknown>
  host?:(c:{kind:string})=>unknown
}):AccountsApi {
  let revision=3
  const providers={...opts.providers}
  return {
    remotes:{
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision,value:{providers:{...providers}}}]}}),
        mutate:async(_ns,ops)=>{
          for(const op of ops as {op:string;path:string[];value?:unknown}[]){
            if(op.op==='set')providers[op.path[1]!]=op.value
            else delete providers[op.path[1]!]
          }
          revision++
          return {ok:true,value:{}}
        },
      },
      credentials:{set:async()=>({ok:true,value:null}) as never},
      llm:{listConfigurableProviders:async()=>({ok:true,value:[
        {provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
        {provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'},
      ]})},
    },
    host:async command=>{
      const c=command as {kind:string}
      if(opts.host)return opts.host(c)
      if(c.kind==='accountCatalog')return {models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT}]}
      return {endpointId:'go-2',verified:true}
    },
  }
}

let root:Root,host:HTMLDivElement
beforeEach(()=>{host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(()=>{act(()=>root.unmount());document.body.replaceChildren()})

const dialog=()=>document.querySelector('[role=dialog]') as HTMLElement
const button=(text:string)=>[...dialog().querySelectorAll('button')].find(b=>b.textContent===text) as HTMLButtonElement
const keyBox=()=>dialog().querySelector('input[type=password]') as HTMLInputElement

describe('再加一个账号弹窗引导与校验提示',()=>{
  it('offers both subscriptions right here when no source provider is configured yet',async()=>{
    const api=makeApi({providers:{}})
    await act(async()=>{root.render(<AccountDialogHost api={api}/>)})
    await act(async()=>{expect(openAddAccount()).toBe(true)})
    await settle()
    const text=dialog().textContent??''
    expect([...dialog().querySelectorAll('option')].map(o=>o.textContent)).toEqual(['OpenCode Go','Ollama Cloud'])
    expect(keyBox().disabled).toBe(false)
    expect(text).not.toMatch(/添加模型提供商|设置 → 模型/)
  })

  it.each([['SERVICE_HTTP_403'],['SERVICE_HTTP_402']])('mentions subscription status on %s without hardcoding OpenCode for Ollama Cloud',async reason=>{
    const api=makeApi({
      providers:{'ollama-cloud':{apiKeyEnv:'OLLAMA_CLOUD_API_KEY',api:'openai-completions',baseURL:'https://ollama.com/v1',models:[{id:'deepseek-v4.1-flash:1214'}]}},
      host:c=>c.kind==='accountCatalog'?{models:null}:{endpointId:'ollama-2',verified:false,reason},
    })
    await act(async()=>{root.render(<AccountDialogHost api={api}/>)})
    await act(async()=>{expect(openAddAccount('ollama-cloud')).toBe(true)})
    await settle()
    await act(async()=>{keyBox().value=KEY})
    await act(async()=>{button('添加').click()})
    await settle()
    const text=dialog().querySelector('[data-sfl="acc-status"]')!.textContent??''
    expect(text).toContain('「Ollama Cloud 2」已加上，但现在用不了：可能没开通订阅，或余额不足。')
    expect(text).toContain('订阅')
    expect(text).not.toContain('OpenCode')
  })
})
