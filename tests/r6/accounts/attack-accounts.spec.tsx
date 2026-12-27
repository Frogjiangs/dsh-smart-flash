// @vitest-environment jsdom
/** 0.4.36 attack (accounts):贴 Key 加账号 / 选用 / 换 Key / 删账号, walked through the dialog against a fake
 * DSH that follows DSH's own rules (settings revision + per-route ops, credential reference grammar, result shapes).
 * Tests marked [缺陷] are expected red until fixed. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {AccountDialogHost,openAddAccount,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {GO_CHAT} from '../../../subscription/native.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const KEY='sk-' + 'attack-FIRST-key-0001'
const OTHER='sk-' + 'attack-OTHER-key-0002'
const REF=/^[A-Za-z_][A-Za-z0-9_]*$/
const FLASH='deepseek-v4.1-flash'
const tick=()=>new Promise(r=>setTimeout(r,0))
const settle=async()=>{for(let i=0;i<6;i++)await act(async()=>{await tick()})}
type Op={op:string;path:string[];value?:unknown}
type Row={provider:string;displayName:string;settingsNs:string;nativeAuth?:{env:string[];oauth:boolean}}
type Res={ok:true;value:unknown}|{ok:false;error:{code?:string;message?:string}}
type Bind={kind:string;route?:string;ref?:string;label?:string;source?:string;share?:boolean;provider?:string}

function fakeDsh(over:{
  providers?:Record<string,unknown>
  rows?:Row[]
  mutate?:(ns:string,ops:Op[],rev:number|undefined)=>Res|undefined
  describeError?:unknown
  listError?:unknown
  catalog?:(provider:string)=>unknown
  bind?:(cmd:Bind,index:number)=>unknown
  set?:(ref:string,value:string)=>Res|undefined
  unset?:(ref:string)=>Res|undefined
  hasUnset?:boolean
}={}) {
  const state={revision:3,providers:structuredClone(over.providers??{}) as Record<string,unknown>,credentials:new Map<string,string>()}
  const calls:{what:string;args:unknown[]}[]=[]
  const FRIENDLY:Record<string,string>={'opencode-go':'OpenCode Go','ollama-cloud':'Ollama Cloud'}
  const rows=():Row[]=>over.rows??Object.keys(state.providers).map(provider=>({
    provider,displayName:FRIENDLY[provider]??String((state.providers[provider] as {displayName?:string}).displayName??provider),settingsNs:'llm-pi-ai',
  }))
  let bindIndex=0
  const api:AccountsApi={
    remotes:{
      settings:{
        describe:async()=>{
          if(over.describeError!==undefined)throw over.describeError
          return {ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:state.revision,value:{providers:structuredClone(state.providers)}}]}}
        },
        mutate:async(ns,ops,rev)=>{
          const list=structuredClone(ops) as Op[]
          calls.push({what:'mutate',args:[ns,list,rev]})
          const forced=over.mutate?.(ns,list,rev)
          if(forced!==undefined)return forced
          if(ns!=='llm-pi-ai')return {ok:false,error:{code:'gateway/bad-request',message:'no such namespace'}}
          if(rev!==state.revision)return {ok:false,error:{code:'settings/conflict',message:'revision moved'}}
          for(const op of list){
            if(op.path[0]!=='providers'||op.path.length!==2)return {ok:false,error:{code:'gateway/bad-request',message:'unexpected op'}}
            if(op.op==='set')state.providers[op.path[1]!]=structuredClone(op.value)
            else if(op.op==='unset')delete state.providers[op.path[1]!]
          }
          state.revision++
          return {ok:true,value:{}}
        },
      },
      credentials:{
        set:async(ref,value)=>{
          calls.push({what:'set',args:[ref,value]})
          const forced=over.set?.(ref,value)
          if(forced!==undefined)return forced
          if(!REF.test(ref))return {ok:false,error:{code:'gateway/bad-request',message:'invalid payload for credentials.set'}}
          state.credentials.set(ref,value)
          return {ok:true,value:null}
        },
        ...over.hasUnset===false?{}:{
          unset:async(ref)=>{
            calls.push({what:'unset',args:[ref]})
            const forced=over.unset?.(ref)
            if(forced!==undefined)return forced
            state.credentials.delete(ref)
            return {ok:true,value:null}
          },
        },
      },
      llm:{listConfigurableProviders:async()=>{
        if(over.listError!==undefined)throw over.listError
        return {ok:true,value:rows()}
      }},
    },
    host:async command=>{
      const cmd=command as Bind
      calls.push({what:'host',args:[structuredClone(cmd)]})
      if(cmd.kind==='accountCatalog')return over.catalog?.(cmd.provider!)??{models:[
        {id:FLASH,name:'DeepSeek V4.1 Flash',api:'openai-completions',baseURL:GO_CHAT},
        {id:'minimax-m3',name:'MiniMax M3',api:'anthropic-messages',baseURL:'https://opencode.ai/inference/go/anthropic'},
      ]}
      return over.bind?.(cmd,bindIndex++)??{endpointId:cmd.ref??'x',verified:true}
    },
  }
  return {api,state,calls}
}

let root:Root,host:HTMLDivElement
beforeEach(()=>{host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(async()=>{
  await act(async()=>root.unmount())
  host.remove()
  // A finished test must not leave an unfinished route in the module's resume map for the next test.
  const clear=document.createElement('div');document.body.append(clear)
  const r=createRoot(clear)
  const empty=fakeDsh().api
  await act(async()=>r.render(<AccountDialogHost api={empty}/>))
  await act(async()=>{openAddAccount()})
  await settle()
  await act(async()=>r.unmount())
  clear.remove()
  document.body.replaceChildren()
})
const dialog=()=>document.querySelector('[role=dialog]') as HTMLElement
const dialogText=()=>dialog()?.textContent??''
const button=(text:string)=>[...dialog().querySelectorAll('button')].find(b=>b.textContent===text) as HTMLButtonElement|undefined
const buttonTexts=()=>[...dialog().querySelectorAll('button')].map(b=>b.textContent)
const keyBox=()=>dialog().querySelector('input[type=password]') as HTMLInputElement
const selectBox=()=>dialog().querySelector('select') as HTMLSelectElement
async function open(api:AccountsApi,route?:string) {
  await act(async()=>{root.render(<AccountDialogHost api={api}/>)})
  await act(async()=>{expect(openAddAccount(route)).toBe(true)})
  await settle()
}
async function typeKey(value:string){await act(async()=>{keyBox().value=value})}
async function press(text:string){const b=button(text);expect(b,`button ${text} in ${buttonTexts().join('/')}`).toBeTruthy();await act(async()=>b!.click());await settle()}
async function choose(value:string){await act(async()=>{selectBox().value=value;selectBox().dispatchEvent(new Event('change',{bubbles:true}))});await settle()}
async function escape(){await act(async()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))});await settle()}

describe('1 · 别的供应商一个字不变',()=>{
  it('[缺陷] 已有别的供应商（付费/自定义）时点「加账号」：默认还是要加 Go/Ollama，不能默认开成给别家「再加一个账号」',async()=>{
    const others={
      anthropic:{apiKeyEnv:'ANTHROPIC_API_KEY',models:[{id:'claude-x'}]},
      custom:{displayName:'My Gateway',api:'openai-completions',baseURL:'https://gw.example/v1',apiKeyEnv:'MY_KEY',models:[{id:'my-model'}]},
    }
    const dsh=fakeDsh({providers:others})
    await open(dsh.api)
    expect(dialogText()).not.toContain('再加一个账号')
    expect(selectBox().value,'第一个要加的是 OpenCode Go，不是给 Anthropic 再加一个').toBe('opencode-go')
    await typeKey(KEY);await press('添加')
    expect(JSON.stringify(dsh.state.providers)).not.toContain('anthropic-2')
    expect(dsh.state.providers['opencode-go']).toEqual({apiKeyEnv:'OPENCODE_GO_API_KEY'})
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
  })

  it('第一份 Go（从 Go 的入口进去）：自定义/付费供应商连插件不认识的字段都原样保留，只写 opencode-go 一样',async()=>{
    const others={
      custom:{displayName:'My Gateway',api:'openai-completions',baseURL:'https://gw.example/v1',apiKeyEnv:'MY_KEY',
        headers:{'X-Mine':'1'},unknownBlock:{deep:[1,2,{z:true}]},models:[{id:'my-model',xTrail:'keep-me'}]},
      anthropic:{apiKeyEnv:'ANTHROPIC_API_KEY',api:'anthropic-messages',baseURL:'https://api.anthropic.com',weirdField:'保留'},
    }
    const before=structuredClone(others)
    const dsh=fakeDsh({providers:others})
    await open(dsh.api,'opencode-go')
    await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('已加上「OpenCode Go」')
    expect(dsh.state.providers).toEqual({...before,'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'}})
    const ops=dsh.calls.find(c=>c.what==='mutate')!.args[1] as Op[]
    expect(ops).toEqual([{op:'set',path:['providers','opencode-go'],value:{apiKeyEnv:'OPENCODE_GO_API_KEY'}}])
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
  })

  it('同名的付费 opencode-go / ollama-cloud 再加一个号：原来的一个字不动，新号另起 -2 用订阅地址',async()=>{
    const paidGo={displayName:'OpenCode Go',api:'openai-completions',baseURL:'https://paid.example/go/v1',apiKeyEnv:'OPENCODE_GO_API_KEY',
      xPaid:{tier:'pro'},models:[{id:'paid-model',api:'openai-completions',baseURL:'https://paid.example/go/v1',xModel:'u'}]}
    const paidOllama={displayName:'Ollama Cloud',api:'openai-completions',baseURL:'https://paid.example/ollama/v1',apiKeyEnv:'OLLAMA_CLOUD_API_KEY',xNote:'keep'}
    const before=structuredClone({'opencode-go':paidGo,'ollama-cloud':paidOllama})
    const rows:Row[]=[{provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'},
      {provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'}]
    const dsh=fakeDsh({providers:{'opencode-go':paidGo,'ollama-cloud':paidOllama},rows})
    await open(dsh.api,'opencode-go')
    expect(selectBox().value).toBe('opencode-go')
    await typeKey(KEY);await press('添加')
    expect(dsh.state.providers['opencode-go']).toEqual(before['opencode-go'])
    expect(dsh.state.providers['ollama-cloud']).toEqual(before['ollama-cloud'])
    expect(dsh.state.providers['opencode-go-2']).toMatchObject({displayName:'OpenCode Go 2',api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY'})
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(KEY)
    expect(dsh.state.credentials.has('OPENCODE_GO_API_KEY')).toBe(false)
    const bind=dsh.calls.find(c=>c.what==='host'&&(c.args[0] as Bind).kind==='bindAccount')!.args[0] as Bind
    expect(bind).toMatchObject({route:'go',ref:'opencode-go-2',label:'OpenCode Go 2',source:'opencode-go',share:false})
  })
})

describe('2 · 贴错、带空格换行、别家 Key、连点、中途关闭、断网',()=>{
  it('贴错 Key 被拒后重贴（带首尾空格和换行）：一个账号、一个 Key 换成新值，不多加账号、不留半截',async()=>{
    let verify=0
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>cmd.kind==='bindAccount'?(verify++===0?{endpointId:'go-2',verified:false,reason:'SERVICE_HTTP_401'}:{endpointId:'go-2',verified:true}):undefined,
    })
    await open(dsh.api,'opencode-go')
    await typeKey(OTHER);await press('添加')
    expect(dialogText()).toContain('「OpenCode Go 2」已加上，但密钥没通过检查')
    expect(button('只重试密钥')).toBeTruthy()
    expect(button('删除这个账号')).toBeUndefined()
    expect(document.activeElement).toBe(keyBox())
    expect(keyBox().value).toBe('')
    await typeKey(`  ${KEY}\n`);await press('只重试密钥')
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
    expect(Object.keys(dsh.state.providers).filter(k=>k==='opencode-go-2')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='set').map(c=>c.args)).toEqual([
      ['OPENCODE_GO_2_API_KEY',OTHER],['OPENCODE_GO_2_API_KEY',KEY],
    ])
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(KEY)
    expect(dsh.state.credentials.size).toBe(1)
  })

  it('贴了别家的 Key（验证 401/403 不是订阅）：留在本家账号上，重贴本家 Key 后同一个账号一个 Key',async()=>{
    let verify=0
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>cmd.kind==='bindAccount'?{endpointId:'go-2',verified:verify++>0,reason:'SERVICE_HTTP_401'}:undefined,
    })
    await open(dsh.api,'opencode-go')
    await typeKey('sk-' + 'ollama-cloud-key-9999');await press('添加')
    const status=()=>dialog().querySelector('[data-sfl="acc-status"]')!.textContent??''
    expect(status()).not.toContain('Ollama')
    expect(status()).toContain('密钥没通过检查')
    expect(dsh.state.providers['opencode-go-2']).toBeTruthy()
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe('sk-' + 'ollama-cloud-key-9999')
    await typeKey(KEY);await press('只重试密钥')
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(KEY)
    expect(Object.keys(dsh.state.providers)).toEqual(['opencode-go','opencode-go-2'])
    expect(dsh.calls.filter(c=>c.what==='mutate')).toHaveLength(1)
  })

  it('Key 带首尾空格/换行：存进去的是去掉首尾空白的那一份，配置和主机命令都不带 Key',async()=>{
    const dsh=fakeDsh()
    await open(dsh.api)
    await typeKey(`\t ${KEY} \r\n`);await press('添加')
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
    const setArg=dsh.calls.find(c=>c.what==='set')!.args
    expect(setArg).toEqual(['OPENCODE_GO_API_KEY',KEY])
    expect(JSON.stringify(dsh.calls.filter(c=>c.what!=='set'))).not.toContain(KEY)
    expect(document.documentElement.outerHTML).not.toContain(KEY)
  })

  it('点「添加」连点两下：只写一次配置、存一次 Key、接一次',async()=>{
    const dsh=fakeDsh({providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},rows:[{provider:'opencode-go',displayName:'OpenCode Go',settingsNs:'llm-pi-ai'}]})
    await open(dsh.api,'opencode-go');await typeKey(KEY)
    const add=button('添加')!
    await act(async()=>{add.click();add.click()});await settle()
    expect(dsh.calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='set')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='host'&&(c.args[0] as Bind).kind==='bindAccount')).toHaveLength(1)
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
  })

  it('加的时候正忙按 Esc 或点关闭都不会关掉也不会留下半截；停下后 Esc 才关',async()=>{
    let finish!:(v:unknown)=>void
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>cmd.kind==='bindAccount'?new Promise(r=>{finish=r}):undefined,
    })
    await open(dsh.api,'opencode-go');await typeKey(KEY)
    await press('添加')
    expect(dialogText()).toContain('正在接入 Smart Flash')
    const x=dialog().querySelector<HTMLButtonElement>('[data-sfl="acc-close"]')!
    expect(x.disabled).toBe(true)
    expect(button('取消')!.disabled).toBe(true)
    await escape()
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
    await act(async()=>{finish({endpointId:'go-2',verified:true})});await settle()
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
    await escape()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(dsh.calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='set')).toHaveLength(1)
  })

  it('接入失败后关掉重开：认出「还没加完」，点「只重试接入」不再重复写配置/Key，最后干净完成',async()=>{
    let fail=true
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>{
        if(cmd.kind!=='bindAccount')return undefined
        if(fail)throw Error('SERVICE_HTTP_503')
        return {endpointId:'go-2',verified:true}
      },
    })
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('Smart Flash 没接上')
    expect(dialogText()).toContain('「OpenCode Go 2」已加上，Smart Flash 没接上')
    fail=false
    await press('取消')
    expect(document.querySelector('[role=dialog]')).toBeNull()
    await open(dsh.api)
    expect(dialogText()).toContain('「OpenCode Go 2」还没加完')
    expect(button('只重试接入')).toBeTruthy()
    await press('只重试接入')
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
    expect(dsh.calls.filter(c=>c.what==='mutate')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='set')).toHaveLength(1)
    expect(dsh.calls.filter(c=>c.what==='host'&&(c.args[0] as Bind).kind==='bindAccount')).toHaveLength(2)
    expect(Object.keys(dsh.state.providers)).toEqual(['opencode-go','opencode-go-2'])
    expect(dsh.state.credentials.size).toBe(1)
  })

  it('加的时候查不到额度（断网）：说查不到、不怪 Key，账号和 Key 都在且不算半截',async()=>{
    const dsh=fakeDsh({bind:cmd=>cmd.kind==='bindAccount'?{endpointId:'go-2',verified:false,reason:'fetch failed'}:undefined})
    await open(dsh.api);await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('「OpenCode Go」已加上。没查到额度，还不知道密钥能不能用')
    expect(dialogText()).not.toContain('没通过检查')
    expect(dialogText()).not.toContain('fetch failed')
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
    await press('完成')
    await open(dsh.api)
    expect(dialogText()).not.toContain('还没加完')
    expect(selectBox().value).toBe('opencode-go')
  })

  it('断网时设置也没写成：说没保存，DSH 原设置一项没动，不留半截、不存 Key',async()=>{
    const existing={'anthropic':{apiKeyEnv:'ANTHROPIC_API_KEY'}}
    const dsh=fakeDsh({providers:existing,mutate:()=>({ok:false,error:{code:'gateway/internal',message:'No connection to the Host'}})})
    await open(dsh.api);await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('没有保存')
    expect(dsh.state.providers).toEqual(existing)
    expect(dsh.state.credentials.size).toBe(0)
    expect(button('重试')).toBeTruthy()
    await press('取消')
    await open(dsh.api)
    expect(dialogText()).not.toContain('还没加完')
  })
})

describe('3 · 第一份加完再加第二份',()=>{
  it('先加 Go 再加 Ollama Cloud：两份配置、两个不同的 Key 名，各自的地址/模型，互不覆盖',async()=>{
    const dsh=fakeDsh()
    await open(dsh.api);await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('已加上「OpenCode Go」')
    await press('完成')
    await open(dsh.api,'ollama-cloud')
    expect(selectBox().value).toBe('ollama-cloud')
    expect(dialogText()).toContain('ollama.com/settings/keys')
    expect(dialogText()).not.toContain('opencode.ai/console')
    await typeKey(OTHER);await press('添加')
    expect(dialogText()).toContain('已加上「Ollama Cloud」')
    expect(dsh.state.providers['opencode-go']).toEqual({apiKeyEnv:'OPENCODE_GO_API_KEY'})
    expect(dsh.state.providers['ollama-cloud']).toEqual({displayName:'Ollama Cloud',api:'openai-completions',
      baseURL:'https://ollama.com/v1',apiKeyEnv:'OLLAMA_CLOUD_API_KEY',models:[{id:'deepseek-v4.1-flash:1214'}]})
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
    expect(dsh.state.credentials.get('OLLAMA_CLOUD_API_KEY')).toBe(OTHER)
    const binds=dsh.calls.filter(c=>c.what==='host'&&(c.args[0] as Bind).kind==='bindAccount').map(c=>c.args[0] as Bind)
    expect(binds.map(b=>[b.route,b.ref])).toEqual([['go','opencode-go'],['ollama','ollama-cloud']])
  })

  it('第一份 Go 加完再加第二个 Go：新号叫 OpenCode Go 2 / opencode-go-2，原号配置和 Key 不变',async()=>{
    const dsh=fakeDsh()
    await open(dsh.api);await typeKey(KEY);await press('添加');await press('完成')
    await open(dsh.api)
    // First Go is now an existing provider; the default form is "再加一个账号" for it, name OpenCode Go 2.
    expect(selectBox().value).toBe('opencode-go')
    expect(dialogText()).toContain('再加一个账号')
    expect((dialog().querySelector('input:not([type=password])') as HTMLInputElement|undefined)?.value??'OpenCode Go 2').toContain('OpenCode Go 2')
    await typeKey(OTHER);await press('添加')
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
    expect(dsh.state.providers['opencode-go']).toEqual({apiKeyEnv:'OPENCODE_GO_API_KEY'})
    expect(dsh.state.providers['opencode-go-2']).toMatchObject({displayName:'OpenCode Go 2',api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY'})
    expect(dsh.state.credentials.get('OPENCODE_GO_API_KEY')).toBe(KEY)
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(OTHER)
  })

  it('已有同名的自定义/付费供应商再加号：表单默认按这个供应商打开，名称不重名',async()=>{
    const paid={displayName:'My Ollama',api:'openai-completions',baseURL:'https://paid.example/v1',apiKeyEnv:'MY_OLLAMA_KEY',models:[{id:'m1',api:'openai-completions',baseURL:'https://paid.example/v1'}]}
    const dsh=fakeDsh({providers:{'ollama-cloud':paid},rows:[{provider:'ollama-cloud',displayName:'Ollama Cloud',settingsNs:'llm-pi-ai'}]})
    await open(dsh.api,'ollama-cloud');await typeKey(KEY);await press('添加')
    expect(dsh.state.providers['ollama-cloud']).toEqual(paid)
    expect(dsh.state.providers['ollama-cloud-2']).toMatchObject({baseURL:'https://ollama.com/v1',apiKeyEnv:'OLLAMA_CLOUD_2_API_KEY'})
    expect(dsh.state.credentials.get('OLLAMA_CLOUD_2_API_KEY')).toBe(KEY)
  })
})

describe('4 · Key 只在 DSH 凭据里',()=>{
  it('加完、贴错、Key 没存进去（宿主报错原文带 Key）：面板/页面/状态字/报错都不出现 Key',async()=>{
    let fail=true
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>cmd.kind==='bindAccount'?{endpointId:'go-2',verified:true}:undefined,
      set:ref=>fail?{ok:false,error:{code:'credential/rejected',message:`could not store ${KEY} under ${ref}`}}:undefined,
    })
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('「OpenCode Go 2」已加上，但密钥没存上')
    expect(dialogText()).not.toContain(KEY)
    expect(document.documentElement.outerHTML).not.toContain(KEY)
    expect(button('只重试密钥')).toBeTruthy()
    fail=false
    await press('只重试密钥')
    expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(KEY)
    // The key was only ever sent as the value of credentials.set; nowhere else.
    for(const c of dsh.calls){
      const json=JSON.stringify(c)
      if(c.what==='set')expect(c.args[0]).toBe('OPENCODE_GO_2_API_KEY')
      else expect(json).not.toContain(KEY)
    }
    expect(document.documentElement.outerHTML).not.toContain(KEY)
    expect(dialogText()).toContain('已加上「OpenCode Go 2」')
    expect(dialogText()).not.toContain(KEY)
  })
})

describe('6 · 设置写不进去 / 没接口',()=>{
  it('[缺陷] 设置写失败（只读/被占用，DSH 原文带英文路径）：不该把内部错误原文贴给用户，原来的设置要还在',async()=>{
    const existing={'anthropic':{apiKeyEnv:'ANTHROPIC_API_KEY',models:[{id:'claude-x'}]}}
    const raw="EACCES: permission denied, open 'C:\\Users\\lemon\\AppData\\Roaming\\DSH\\profiles\\work\\settings.yml'"
    const dsh=fakeDsh({providers:existing,mutate:()=>({ok:false,error:{code:'settings/rejected',message:raw}})})
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dsh.state.providers).toEqual(existing)
    expect(dsh.state.credentials.size).toBe(0)
    expect(dialogText()).toContain('没有保存')
    expect(dialogText(),'用户看到的应该是人话，不该带本机路径和系统英文').not.toMatch(/EACCES|permission denied|Users|settings\.yml|AppData/i)
  })

  it('[缺陷] 读设置失败（DSH 原文带英文路径）：不该原样显示内部错误',async()=>{
    const raw="EACCES: permission denied, open 'C:\\Users\\lemon\\AppData\\Roaming\\DSH\\profiles\\work\\settings.yml'"
    const dsh=fakeDsh({describeError:Error(raw)})
    await open(dsh.api)
    expect(dialogText()).toContain('读不到')
    expect(dialogText()).not.toMatch(/EACCES|permission denied|Users|settings\.yml|AppData/i)
  })

  it('[缺陷] 接入时宿主报英文内部错：不该把内部词原样贴给用户',async()=>{
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>{if(cmd.kind==='bindAccount')throw Error('Smart Flash simulation requires a local DSH connection');return undefined},
    })
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('「OpenCode Go 2」已加上')
    expect(dialogText()).not.toMatch(/simulation|local DSH|requires/i)
  })

  it('别处改过设置（版本冲突）：说清楚没保存，原设置没动，可重试',async()=>{
    const existing={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}}
    const dsh=fakeDsh({providers:existing,mutate:()=>({ok:false,error:{code:'settings/conflict',message:'revision moved'}})})
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('设置刚被别处改过，没有保存。请重试。')
    expect(dsh.state.providers).toEqual(existing)
    expect(dsh.state.credentials.size).toBe(0)
    expect(button('重试')).toBeTruthy()
  })
})

describe('删掉半截账号',()=>{
  it('[缺陷] 删掉半截账号时凭据删除被拒绝：不能还说「已删掉」把 Key 留在凭据里',async()=>{
    let unsetOk=false
    const dsh=fakeDsh({
      providers:{'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY',models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}},
      bind:cmd=>{if(cmd.kind==='bindAccount')throw Error('SERVICE_HTTP_503');return undefined},
      unset:()=>unsetOk?undefined:{ok:false,error:{code:'credential/rejected',message:'credential store is read-only'}},
    })
    await open(dsh.api,'opencode-go');await typeKey(KEY);await press('添加')
    expect(dialogText()).toContain('「OpenCode Go 2」已加上，Smart Flash 没接上')
    await press('取消')
    await open(dsh.api)
    expect(dialogText()).toContain('「OpenCode Go 2」还没加完')
    await press('删除这个账号')
    expect(dsh.state.credentials.has('OPENCODE_GO_2_API_KEY'),'实际 Key 还在 DSH 凭据里').toBe(true)
    expect(dialogText(),'删 Key 没成功，不能说全部删干净了').toMatch(/但密钥还在 DSH 里/)
    expect(dialogText(),'要告诉用户 Key 还留着').toContain('只重试删密钥')
    expect(dialogText()).not.toBe('已删除「OpenCode Go 2」。')
    // retrying after the store recovers finishes the job
    unsetOk=true
    const retry=button('只重试删密钥')??button('重试删 Key')??button('删除 Key')??button('重试')
    expect(retry,'应当能只重试删掉没删成的 Key').toBeTruthy()
    await press(retry!.textContent!)
    expect(dsh.state.credentials.has('OPENCODE_GO_2_API_KEY')).toBe(false)
    expect(dialogText()).toMatch(/已删除「OpenCode Go 2」/)
  })
})

describe('[缺陷] 数字开头的自定义供应商再加号',()=>{
  it('[缺陷] 302ai 这类名字以数字开头的自定义供应商：DSH 存不下数字开头的 Key 名，不能写完配置再卡在「Key 没存进去」',async()=>{
    const source={displayName:'302AI',api:'openai-completions',baseURL:'https://api.302.ai/v1',apiKeyEnv:'API302_KEY',
      models:[{id:'claude-x',api:'openai-completions',baseURL:'https://api.302.ai/v1'}]}
    const dsh=fakeDsh({providers:{'302ai':source},rows:[{provider:'302ai',displayName:'302AI',settingsNs:'llm-pi-ai'}]})
    await open(dsh.api,'302ai');await typeKey(KEY);await press('添加')
    const added=Object.keys(dsh.state.providers).filter(k=>k!=='302ai')
    expect(dsh.state.providers['302ai']).toEqual(source)
    if(added.length){
      expect(added,'新路由名要以字母或下划线开头，DSH 的凭据名才收').toHaveLength(1)
      expect(added[0],'新路由名要以字母或下划线开头，DSH 的凭据名才收').toMatch(/^[A-Za-z_]/)
      expect(dsh.state.credentials.size,'写了账号就必须能把 Key 存下').toBeGreaterThan(0)
    }
    expect(dialogText(),'不能让用户卡在永远失败的「Key 没存进去」').not.toContain('Key 没存进去')
  })
})
