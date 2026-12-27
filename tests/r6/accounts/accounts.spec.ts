/** K01 · a second account for a provider DSH already has: planning, Smart Flash binding, Host command. */
import {describe,expect,it,vi} from 'vitest'
import {
  SUBSCRIPTIONS,bindEndpoint,chooseProtocol,isAccountCommand,keyProblem,keyRefOf,listSources,planAccount,
  runAccountCommand,settingsOps,suggestName,type AccountPlan,type AccountSource,type DirectoryRow,
} from '../../../subscription/accounts.ts'
import {FLASH,GO_CHAT,subscriptionProfile,type Profile} from '../../../subscription/native.mjs'
import {defaultEndpoints,validateEndpoints} from '../../../src/endpoints.ts'

/** planAccount gives every model entry an id; native.mjs types an entry as {id}. */
const asProfile=(p:AccountPlan['profile']):Profile=>({...p,models:p.models.map(m=>({...m,id:String(m.id)}))})

const row=(provider:string,displayName:string,extra:Partial<DirectoryRow>={}):DirectoryRow=>
  ({provider,displayName,settingsNs:'llm-pi-ai',...extra})
const ROWS=[row('anthropic','Anthropic'),row('opencode-go','OpenCode Go'),row('ollama-cloud','Ollama Cloud'),
  row('github-copilot','GitHub Copilot',{nativeAuth:{env:[],oauth:true}}),row('groq','Groq'),
  {provider:'deepseek',displayName:'DeepSeek',settingsNs:'llm-deepseek'}]
const PROFILES={'opencode-go':{apiKeyEnv:'OPENCODE_GO_API_KEY'},'ollama-cloud':{apiKeyEnv:'OLLAMA_CLOUD_API_KEY'},
  anthropic:{apiKeyEnv:'ANTHROPIC_API_KEY'},'github-copilot':{}}
const GO_CATALOG=[
  {id:'deepseek-v4.1-flash',name:'DeepSeek V4.1 Flash',api:'openai-completions',baseURL:GO_CHAT,contextWindow:1_000_000,maxTokens:64_000},
  {id:'kimi-k3',name:'Kimi K3',api:'openai-completions',baseURL:GO_CHAT},
  {id:'minimax-m3',name:'MiniMax M3',api:'anthropic-messages',baseURL:'https://opencode.ai/inference/go'},
]

describe('listing providers',()=>{
  it('lists configured pi-ai providers, Go and Ollama first, and says why a sign-in-only one is missing',()=>{
    const {sources,unavailable}=listSources(ROWS,PROFILES)
    expect(sources.map(s=>s.route)).toEqual(['opencode-go','ollama-cloud','anthropic'])
    expect(sources.map(s=>s.subscription)).toEqual(['go','ollama',undefined])
    expect(unavailable).toEqual([{route:'github-copilot',displayName:'GitHub Copilot',reason:'只支持登录，没有密钥'}])
  })
  it('a provider kept in its own settings section is named with the reason, not silently left out',()=>{
    const {sources,unavailable}=listSources(ROWS,PROFILES,new Set(['deepseek']))
    expect(sources.map(s=>s.route)).not.toContain('deepseek')
    expect(unavailable).toContainEqual({route:'deepseek',displayName:'DeepSeek',reason:'要到它自己的设置里加'})
    expect(listSources(ROWS,PROFILES).unavailable.map(u=>u.route)).toEqual(['github-copilot'])
  })
  it('an alias on the Go address counts as Go, so a third account can be added from the second',()=>{
    const {sources}=listSources([...ROWS,row('opencode-go-2','OpenCode Go 2',{declared:true})],
      {...PROFILES,'opencode-go-2':{displayName:'OpenCode Go 2',api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY',models:[{id:FLASH}]}})
    expect(sources.slice(0,2).map(s=>s.route)).toEqual(['opencode-go','opencode-go-2'])
    expect(sources[1]!.subscription).toBe('go')
  })
})

describe('names',()=>{
  const go:AccountSource={route:'opencode-go',displayName:'OpenCode Go',subscription:'go',profile:{}}
  it('suggests the first free number and the Models page key reference',()=>{
    expect(suggestName(go,['opencode-go'],['OpenCode Go'])).toEqual({name:'OpenCode Go 2',route:'opencode-go-2'})
    expect(suggestName(go,['opencode-go','opencode-go-2'],['OpenCode Go 2'])).toEqual({name:'OpenCode Go 3',route:'opencode-go-3'})
    expect(suggestName({...go,route:'opencode-go-2',displayName:'OpenCode Go 2'},['opencode-go','opencode-go-2'],[])).toEqual({name:'OpenCode Go 3',route:'opencode-go-3'})
    expect(keyRefOf('opencode-go-2')).toBe('OPENCODE_GO_2_API_KEY')
    expect(keyRefOf('302ai-2')).toBe('302AI_2_API_KEY')
  })
})

describe('planning the new route',()=>{
  it('Go: fixed address and protocol, Flash 1214 included, other-protocol models named; the Host binding check accepts it',()=>{
    const source=listSources(ROWS,PROFILES).sources[0]!
    const plan=planAccount(source,{name:'OpenCode Go 2',route:'opencode-go-2'},GO_CATALOG)
    expect(plan.profile).toEqual({displayName:'OpenCode Go 2',api:'openai-completions',baseURL:GO_CHAT,apiKeyEnv:'OPENCODE_GO_2_API_KEY',
      models:[{id:'deepseek-v4.1-flash',name:'DeepSeek V4.1 Flash',contextWindow:1_000_000,maxTokens:64_000},{id:'kimi-k3',name:'Kimi K3'}]})
    expect(plan.dropped).toEqual(['MiniMax M3'])
    expect(subscriptionProfile('go',plan.route,asProfile(plan.profile))).toMatchObject({route:'go',ref:'opencode-go-2',model:FLASH})
    expect(settingsOps(plan)).toEqual([{op:'set',path:['providers','opencode-go-2'],value:plan.profile}])
  })
  it('Ollama: the Flash 1214 tag is added even when the catalog is unreadable; the Host binding check accepts it',()=>{
    const source=listSources(ROWS,PROFILES).sources[1]!
    const plan=planAccount(source,{name:'Ollama Cloud 2',route:'ollama-cloud-2'},undefined)
    expect(plan.profile.models).toEqual([{id:SUBSCRIPTIONS.ollama.model}])
    expect(subscriptionProfile('ollama',plan.route,asProfile(plan.profile))).toMatchObject({route:'ollama',model:FLASH+':1214',baseURL:'https://ollama.com/v1'})
  })
  it('other providers: the protocol most models speak, its shared address, and the models left behind',()=>{
    const source=listSources(ROWS,PROFILES).sources[2]!
    const plan=planAccount(source,{name:'Anthropic 2',route:'anthropic-2'},[
      {id:'a',api:'anthropic-messages',baseURL:'https://api.anthropic.com'},{id:'b',api:'anthropic-messages',baseURL:'https://api.anthropic.com'},
      {id:'c',name:'C Model',api:'openai-responses',baseURL:'https://x.example/v1'}])
    expect(plan).toMatchObject({api:'anthropic-messages',baseURL:'https://api.anthropic.com',dropped:['C Model']})
    expect(plan.profile.models.map(m=>m.id)).toEqual(['a','b'])
  })
  it('a hand-declared source is copied as it is',()=>{
    const profile={displayName:'Team',api:'openai-completions',baseURL:'https://gw.example/v1',apiKeyEnv:'TEAM_KEY',models:[{id:'m1',reasoning:true}]}
    const plan=planAccount({route:'team',displayName:'Team',profile},{name:'Team 2',route:'team-2'},undefined)
    expect(plan.profile).toEqual({displayName:'Team 2',api:'openai-completions',baseURL:'https://gw.example/v1',apiKeyEnv:'TEAM_2_API_KEY',models:[{id:'m1',reasoning:true}]})
  })
  it('refuses a source with no known address or models, and a blank name',()=>{
    const groq={route:'groq',displayName:'Groq',profile:{}}
    expect(()=>planAccount(groq,{name:'Groq 2',route:'groq-2'},undefined)).toThrow('SOURCE_INCOMPLETE')
    expect(()=>planAccount(groq,{name:'Groq 2',route:'groq-2'},[{id:'x',api:'openai-completions'}])).toThrow('SOURCE_INCOMPLETE')
    expect(planAccount(groq,{name:'Groq 2',route:'groq-2'},[{id:'x',api:'openai-completions'}],{defaultBaseURL:'https://api.groq.com/openai/v1'}).baseURL)
      .toBe('https://api.groq.com/openai/v1')
    expect(()=>planAccount(groq,{name:'  ',route:'groq-2'},[{id:'x',api:'openai-completions',baseURL:'https://g/v1'}])).toThrow('BAD_NAME')
  })
  it('chooseProtocol breaks ties toward the common protocol',()=>{
    expect(chooseProtocol([{id:'a',api:'anthropic-messages'},{id:'b',api:'openai-completions'}]).api).toBe('openai-completions')
    expect(chooseProtocol([]).api).toBeUndefined()
  })
  it('key check matches the Models page rules',()=>{
    expect(keyProblem('')).toBe('请填写 API 密钥')
    expect(keyProblem('"sk-abc"')).toBeDefined()
    expect(keyProblem('OPENAI_API_KEY=sk')).toBeDefined()
    expect(keyProblem('sk 1')).toBeDefined()
    expect(keyProblem(' sk-good_1 ')).toBeUndefined()
  })
})

describe('Smart Flash binding',()=>{
  const cmd=(share:boolean,ref='opencode-go-2')=>({kind:'bindAccount' as const,route:'go' as const,ref,label:'OpenCode Go 2',source:'opencode-go',share})
  it('a separate account gets its own quota group sized like the source',()=>{
    const plan=validateEndpoints(bindEndpoint(defaultEndpoints(),cmd(false)))
    const ep=plan.endpoints.at(-1)!
    expect(ep).toMatchObject({route:'go',providerRef:'opencode-go-2',enabled:true,label:'OpenCode Go 2'})
    const group=plan.groups.find(g=>g.id===ep.group)!
    expect(group).toMatchObject({route:'go',limit:2})
    expect(group.id).not.toBe('go-main')
  })
  it('another key of the same account joins the source group and shares its limit',()=>{
    const plan=validateEndpoints(bindEndpoint(defaultEndpoints(),cmd(true)))
    expect(plan.endpoints.at(-1)!.group).toBe('go-main')
    expect(plan.groups).toHaveLength(defaultEndpoints().groups.length)
  })
  it('refuses to bind an account twice, including the default route by name',()=>{
    const once=bindEndpoint(defaultEndpoints(),cmd(false))
    expect(()=>bindEndpoint(once,cmd(false))).toThrow('ACCOUNT_ALREADY_BOUND')
    expect(()=>bindEndpoint(defaultEndpoints(),cmd(false,'opencode-go'))).toThrow('ACCOUNT_ALREADY_BOUND')
  })
  it('the Host command checks the new endpoint against DSH before saving, and saves nothing when the check fails',async()=>{
    const save=vi.fn(),check=vi.fn()
    const out=await runAccountCommand(cmd(false),{read:defaultEndpoints,check,save})
    expect(check).toHaveBeenCalledWith(expect.objectContaining({providerRef:'opencode-go-2'}))
    expect(save).toHaveBeenCalledOnce()
    expect(out).toEqual({endpointId:save.mock.calls[0]![0].endpoints.at(-1).id})
    const save2=vi.fn()
    await expect(runAccountCommand(cmd(false),{read:defaultEndpoints,check:()=>{throw Error('PROVIDER_NOT_CONFIGURED')},save:save2}))
      .rejects.toThrow('PROVIDER_NOT_CONFIGURED')
    expect(save2).not.toHaveBeenCalled()
  })
  it('an account Smart Flash already uses is only read again; one switched off is switched on, and nothing else changes',async()=>{
    const first={...cmd(false,'opencode-go'),label:'OpenCode Go'},save=vi.fn(),verify=vi.fn(async()=>({eligible:true}))
    expect(await runAccountCommand(first,{read:defaultEndpoints,check:vi.fn(),save,verify})).toEqual({endpointId:'go-1',verified:true})
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({id:'go-1'}))
    expect(save).not.toHaveBeenCalled()
    const off=defaultEndpoints();off.endpoints.find(e=>e.id==='go-1')!.enabled=false
    await runAccountCommand(first,{read:()=>off,check:vi.fn(),save,verify})
    expect(save.mock.calls).toEqual([[defaultEndpoints()]])
  })
  it('only well-formed account commands are taken before the session check',()=>{
    expect(isAccountCommand(cmd(false))).toBe(true)
    expect(isAccountCommand({kind:'accountCatalog',provider:'opencode-go'})).toBe(true)
    expect(isAccountCommand({kind:'bindAccount',route:'official',ref:'x',label:'x',source:'x',share:false})).toBe(false)
    expect(isAccountCommand({kind:'saveEndpoints'})).toBe(false)
    expect(isAccountCommand({kind:'accountCatalog',provider:'../x'})).toBe(false)
  })
})
