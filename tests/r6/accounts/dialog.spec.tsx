// @vitest-environment jsdom
/** K01 · the add-account form against fake DSH remotes: what it writes, in what order, and what the
 * user reads when a step fails. The key must reach credentials.set and nothing else. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {mkdirSync,writeFileSync} from 'node:fs'
import {AccountCardButton,AccountDialogHost,AccountsFooter,openAddAccount,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {GO_CHAT} from '../../../subscription/native.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const KEY='sk-' + 'test-SECOND-key-0001'
const tick=()=>new Promise(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}

function fakeApi(over:{mutate?:()=>unknown;set?:()=>unknown;host?:(c:{kind:string})=>unknown}={}) {
  const calls:{what:string;args:unknown[]}[]=[]
  let revision=7
  const providers:Record<string,unknown>={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'},'ollama-cloud':{apiKeyEnv:'OLLAMA_CLOUD_API_KEY'},
    anthropic:{apiKeyEnv:'ANTHROPIC_API_KEY'},'github-copilot':{}}
  const api:AccountsApi={
    remotes:{
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision,value:{providers:{...providers}}}]}}),
        mutate:async(ns,ops,rev)=>{calls.push({what:'mutate',args:[ns,ops,rev]})
          const forced=over.mutate?.();if(forced)return forced as never
          for(const op of ops as {op:string;path:string[];value?:unknown}[]){
            if(op.op==='set')providers[op.path[1]!]=op.value
            else delete providers[op.path[1]!]
          }
          revision++;return {ok:true,value:{}}},
      },
      credentials:{set:async(ref,value)=>{calls.push({what:'set',args:[ref,value]});return (over.set?.()??{ok:true,value:null}) as never}},
      llm:{listConfigurableProviders:async()=>({ok:true,value:[
        {provider:'anthropic',displayName:'Anthropic',settingsNs:'llm-pi-ai'},
        {provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
        {provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'},
        {provider:'github-copilot',displayName:'GitHub Copilot',settingsNs:'llm-pi-ai',nativeAuth:{env:[],oauth:true}},
      ]})},
    },
    host:async command=>{calls.push({what:'host',args:[command]})
      const c=command as {kind:string}
      if(over.host)return over.host(c)
      if(c.kind==='accountCatalog')return {models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT},{id:'minimax-m3',name:'MiniMax M3',api:'anthropic-messages'}]}
      return {endpointId:'go-2'}
    },
  }
  return {api,calls}
}

let root:Root,host:HTMLDivElement
beforeEach(()=>{host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(()=>{act(()=>root.unmount());document.body.replaceChildren()})

async function openWith(api:AccountsApi,route?:string) {
  await act(async()=>{root.render(<><AccountDialogHost api={api}/><AccountCardButton provider={{provider:route??'opencode-go'}} configured/></>)})
  await act(async()=>{expect(openAddAccount(route)).toBe(true)})
  await settle()
}
const dialog=()=>document.querySelector('[role=dialog]') as HTMLElement
const button=(text:string)=>[...dialog().querySelectorAll('button')].find(b=>b.textContent===text) as HTMLButtonElement
const keyBox=()=>dialog().querySelector('input[type=password]') as HTMLInputElement
async function typeKey(value:string){await act(async()=>{keyBox().value=value})}
async function press(text:string){await act(async()=>{button(text).click()});await settle()}

// Optional inputs for the legacy 0.2.16 example composer. Ordinary tests never write the DOM.
function captureExample(name:'go'|'done'|'keyfail'){
  if(process.env.SF_ACCOUNT_DIALOG_EXAMPLES!=='1')return
  const output='../tmp/0216/K01'
  mkdirSync(output,{recursive:true})
  writeFileSync(`${output}/dialog-${name}.html`,document.body.innerHTML)
}

describe('add another account',()=>{
  it('opens with Go first, a suggested name, Smart Flash on and a separate quota by default',async()=>{
    const {api}=fakeApi()
    await openWith(api)
    const select=dialog().querySelector('select')!
    expect([...select.options].map(o=>o.textContent)).toEqual(['OpenCode Go','Ollama Cloud','Anthropic'])
    expect((dialog().querySelector('input:not([type])') as HTMLInputElement).value).toBe('OpenCode Go 2')
    expect(dialog().textContent).toContain('不能再加：GitHub Copilot（只支持登录，没有密钥）')
    expect(dialog().textContent).not.toMatch(/没复制过来|MiniMax M3/)
    const boxes=[...dialog().querySelectorAll('input')] as HTMLInputElement[]
    expect(boxes.find(b=>b.type==='checkbox')!.checked).toBe(true)
    expect(boxes.filter(b=>b.type==='radio').map(b=>b.checked)).toEqual([true,false])
    captureExample('go')
  })

  it('writes the route with the read revision, then the key, then binds Smart Flash; the key appears nowhere else',async()=>{
    const {api,calls}=fakeApi()
    await openWith(api)
    await typeKey(KEY)
    await press('添加')
    expect(calls.map(c=>c.what)).toEqual(['host','mutate','set','host'])
    const [ns,ops,rev]=calls[1]!.args as [string,{path:string[];value:{apiKeyEnv:string;api:string;baseURL:string}}[],number]
    expect([ns,rev,ops[0]!.path]).toEqual(['llm-pi-ai',7,['providers','opencode-go-2']])
    expect(ops[0]!.value).toMatchObject({api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY'})
    expect(JSON.stringify(ops)).not.toContain(KEY)
    expect(calls[2]!.args).toEqual(['OPENCODE_GO_2_API_KEY',KEY])
    expect(calls[3]!.args[0]).toEqual({kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'OpenCode Go 2',source:'opencode-go',share:false})
    expect(dialog().textContent).toContain('已加上「OpenCode Go 2」。核对过密钥和额度后才会用它。')
    expect(document.documentElement.outerHTML).not.toContain(KEY)
    expect(keyBox().value).toBe('')
    captureExample('done')
  })

  it('same account, another key: joins the source quota group',async()=>{
    const {api,calls}=fakeApi()
    await openWith(api)
    await act(async()=>{(dialog().querySelectorAll('input[type=radio]')[1] as HTMLInputElement).click()})
    await typeKey(KEY)
    await press('添加')
    expect((calls.at(-1)!.args[0] as {share:boolean}).share).toBe(true)
  })

  it.each([['fetch failed'],['The operation was aborted due to timeout'],['SERVICE_HTTP_503']])('a quota read that could not happen (%s) is not blamed on the key',async reason=>{
    const {api}=fakeApi({host:c=>c.kind==='accountCatalog'?{models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT}]}:{endpointId:'go-2',verified:false,reason}})
    await openWith(api);await typeKey(KEY);await press('添加')
    expect(dialog().textContent).toContain('「OpenCode Go 2」已加上。没查到额度，还不知道密钥能不能用。')
    expect(dialog().textContent).not.toContain('没通过检查')
    expect(dialog().textContent).not.toContain(reason)
  })

  it.each([['SERVICE_HTTP_401'],['SERVICE_HTTP_403'],['INVALID_CREDENTIAL']])('a key the service refuses (%s) is said to be the key',async reason=>{
    const {api}=fakeApi({host:c=>c.kind==='accountCatalog'?{models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT}]}:{endpointId:'go-2',verified:false,reason}})
    await openWith(api);await typeKey(KEY);await press('添加')
    expect(dialog().textContent).toContain('「OpenCode Go 2」已加上，但'+(reason==='SERVICE_HTTP_403'?'现在用不了：可能没开通订阅，或余额不足。':'密钥没通过检查。'))
  })

  it('never reuses the id of a deleted account Smart Flash still lists',async()=>{
    const {api,calls}=fakeApi({host:c=>c.kind==='accountCatalog'?{models:[{id:'deepseek-v4.1-flash',api:'openai-completions',baseURL:GO_CHAT}],taken:['opencode-go','opencode-go-2']}:{endpointId:'go-3'}})
    await openWith(api);await typeKey(KEY);await press('添加')
    const ops=calls.find(c=>c.what==='mutate')!.args[1] as {path:string[]}[]
    expect(ops[0]!.path).toEqual(['providers','opencode-go-3'])
    expect(calls.at(-1)!.args[0]).toMatchObject({kind:'bindAccount',ref:'opencode-go-3'})
  })

  it('two clicks in the same tick add one account',async()=>{
    const {api,calls}=fakeApi()
    await openWith(api);await typeKey(KEY)
    const add=button('添加')
    await act(async()=>{add.click();add.click()});await settle()
    expect(calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(calls.filter(c=>c.what==='set')).toHaveLength(1)
    expect(dialog().textContent).toContain('已加上「OpenCode Go 2」')
  })

  it('the card of an account added this way does not repeat the button',async()=>{
    await act(async()=>{root.render(<><AccountCardButton provider={{provider:'opencode-go'}} configured/><AccountCardButton provider={{provider:'opencode-go-2'}} configured/></>)})
    expect(document.querySelectorAll('.sfl-acc-card')).toHaveLength(1)
  })

  it('a concurrent edit is reported and nothing else is written',async()=>{
    const {api,calls}=fakeApi({mutate:()=>({ok:false,error:{code:'settings/conflict',message:'revision moved'}})})
    await openWith(api)
    await typeKey(KEY)
    await press('添加')
    expect(calls.filter(c=>c.what!=='host').map(c=>c.what)).toEqual(['mutate'])
    expect(dialog().textContent).toContain('设置刚被别处改过，没有保存。请重试。')
    expect(button('重试')).toBeTruthy()
  })

  it('a failed key write says so without the Host text, and retrying repeats only the key',async()=>{
    let fail=true
    const {api,calls}=fakeApi({set:()=>fail?{ok:false,error:{message:'refused value '+KEY}}:{ok:true,value:null}})
    await openWith(api)
    await typeKey(KEY)
    await press('添加')
    expect(dialog().textContent).toContain('「OpenCode Go 2」已加上，但密钥没存上。')
    expect(document.documentElement.outerHTML).not.toContain(KEY)
    captureExample('keyfail')
    fail=false
    await press('只重试密钥')
    expect(calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(calls.filter(c=>c.what==='set')).toHaveLength(2)
    expect(dialog().textContent).toContain('已加上「OpenCode Go 2」')
  })

  it('a refused Smart Flash binding keeps the account and offers to retry only the binding',async()=>{
    let refuse=true
    const {api,calls}=fakeApi({host:c=>{
      if(c.kind==='accountCatalog')return {models:null}
      if(refuse)throw Error('NO_OPEN_SESSION')
      return {endpointId:'go-2'}
    }})
    await openWith(api)
    await typeKey(KEY)
    await press('添加')
    expect(dialog().textContent).toContain('「OpenCode Go 2」已加上，Smart Flash 没接上：请先打开一个对话，再点「只重试接入」。')
    refuse=false
    await press('只重试接入')
    expect(calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(calls.filter(c=>c.what==='set')).toHaveLength(1)
    expect(dialog().textContent).toContain('已加上「OpenCode Go 2」')
  })

  it('the card button opens the form on that provider; a non-subscription provider has no Smart Flash choice',async()=>{
    const {api,calls}=fakeApi({host:c=>c.kind==='accountCatalog'?{models:[{id:'claude-x',name:'Claude X',api:'anthropic-messages',baseURL:'https://api.anthropic.com'}]}:{}})
    await openWith(api,'anthropic')
    expect(dialog().querySelector('select')!.value).toBe('anthropic')
    expect(dialog().textContent).not.toContain('Smart Flash')
    await typeKey(KEY)
    await press('添加')
    expect(calls.filter(c=>c.what==='host').map(c=>(c.args[0] as {kind:string}).kind)).toEqual(['accountCatalog'])
    expect(dialog().textContent).toContain('已加上「Anthropic 2」。')
  })

  it('a half-added account is resumed on reopen and can be taken back with a fenced delete',async()=>{
    const {api,calls}=fakeApi({host:c=>{if(c.kind==='accountCatalog')return {models:null};throw Error('NO_OPEN_SESSION')}})
    ;(api.remotes.credentials as {unset?:(r:string)=>Promise<unknown>}).unset=async r=>{calls.push({what:'unset',args:[r]});return {ok:true,value:null}}
    await openWith(api)
    await typeKey(KEY)
    await press('添加')
    await press('取消')
    await openWith(api)
    expect((dialog().querySelector('input:not([type])') as HTMLInputElement).value).toBe('OpenCode Go 2')
    expect(dialog().textContent).toContain('「OpenCode Go 2」还没加完。')
    await press('删除这个账号')
    const unset=calls.filter(c=>c.what==='mutate').at(-1)!.args
    expect([unset[0],unset[1],unset[2]]).toEqual(['llm-pi-ai',[{op:'unset',path:['providers','opencode-go-2']}],8])
    expect(calls.at(-1)).toEqual({what:'unset',args:['OPENCODE_GO_2_API_KEY']})
    expect(dialog().textContent).toContain('已删除「OpenCode Go 2」。')
  })

  it('the footer entry is a plain link that opens the form',async()=>{
    await act(async()=>{root.render(<AccountsFooter/>)})
    const link=document.querySelector('.sfl-acc-link') as HTMLButtonElement
    expect(link.textContent).toBe('加账号，只贴密钥')
  })

  it('an empty key is refused before anything is written',async()=>{
    const {api,calls}=fakeApi()
    await openWith(api)
    await press('添加')
    expect(calls.filter(c=>c.what!=='host')).toEqual([])
    expect(dialog().textContent).toContain('请填写 API 密钥')
  })
})
