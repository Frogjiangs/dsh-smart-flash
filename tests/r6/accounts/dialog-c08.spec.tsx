// @vitest-environment jsdom
/** C08 · 「不能再加」 names only providers in the owner's own list. DSH's separate sections (DeepSeek API /
 * Account) keep default settings even when never set up, so naming them listed providers nobody configured. */
import {afterEach,beforeEach,expect,it} from 'vitest'
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {AccountDialogHost,openAddAccount,type AccountsApi} from '../../../subscription/client-accounts.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const tick=()=>new Promise(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}

const api:AccountsApi={
  remotes:{
    settings:{
      describe:async()=>({ok:true,value:{namespaces:[
        {ns:'llm-pi-ai',revision:1,value:{providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'},'github-copilot':{}}}},
        // Never set up by the owner, but the section carries defaults.
        {ns:'llm-deepseek',revision:1,value:{baseURL:'https://api.deepseek.com'}},
      ]}}),
      mutate:async()=>({ok:true,value:{}}),
    },
    credentials:{set:async()=>({ok:true,value:null})},
    llm:{listConfigurableProviders:async()=>({ok:true,value:[
      {provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
      {provider:'github-copilot',displayName:'GitHub Copilot',settingsNs:'llm-pi-ai',nativeAuth:{env:[],oauth:true}},
      {provider:'deepseek',displayName:'DeepSeek API',settingsNs:'llm-deepseek'},
    ]})},
  },
  host:async()=>({models:[]}),
}

let root:Root,host:HTMLDivElement
beforeEach(()=>{host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(()=>{act(()=>root.unmount());document.body.replaceChildren()})

it('names only the owner\'s own providers under 不能再加',async()=>{
  await act(async()=>{root.render(<AccountDialogHost api={api}/>)})
  await act(async()=>{expect(openAddAccount()).toBe(true)})
  await settle()
  const text=document.querySelector('[role=dialog]')!.textContent!
  expect(text).toContain('不能再加：GitHub Copilot（只支持登录，没有密钥）')
  expect(text).not.toContain('DeepSeek API')
})
