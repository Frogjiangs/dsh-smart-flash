// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import type {DiscoveredChannel} from '../../../subscription/quota-dto.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
beforeEach(()=>{el=document.createElement('div');document.body.append(el);root=createRoot(el);setLocale('zh')})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests()})
const get=(id:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+id+'"]')!
async function click(id:string){await act(async()=>get(id).click())}
async function fill(id:string,v:string){
  const input=get(id)
  await act(async()=>{
    const select=input instanceof HTMLSelectElement
    Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value')!.set!.call(input,v)
    input.dispatchEvent(new Event(select?'change':'input',{bubbles:true}))
  })
}
const row:DiscoveredChannel={providerId:'my-step',name:'Work CN',route:'stepfun-step-plan-cn',model:'deepseek-v4.1-flash-1214',billing:'subscription',
  quota:'stepfun',status:'opt-in-required',bound:false,limit:1,limitSource:'default'}
const profile={displayName:'Work CN',apiKeyEnv:'WORK_KEY',baseURL:'https://api.stepfun.com/step_plan/v1',
  api:'openai-completions',models:[{id:'deepseek-v4.1-flash-1214'}]}
async function form(items:DiscoveredChannel[]=[],missing=false,stored=profile){
  const providers:Record<string,unknown>=Object.fromEntries(items.map(item=>[item.providerId,structuredClone(stored)]))
  const credentials=new Set(missing?[]:['WORK_KEY'])
  const mutations=vi.fn(async(_ns:string,ops:unknown[])=>{
    for(const op of ops as {op:string;path:string[];value:unknown}[]){
      if(op.op==='set')providers[op.path[1]!]=op.value
      else delete providers[op.path[1]!]
    }
    return {ok:true as const,value:{}}
  })
  const set=vi.fn(async(ref:string,_value:string)=>{credentials.add(ref);return {ok:true as const,value:null}})
  const unset=vi.fn(async()=>({ok:true as const,value:null}))
  const bind=vi.fn(async():Promise<unknown>=>({verified:true}))
  const host=vi.fn(async(c:unknown)=>{
    const cmd=c as {kind:string;change?:{addProvider?:string}}
    if(cmd.kind==='changePlan')return {linkedAccount:{id:'step-2',generation:7},editEpochs:{'step-2':7},
      endpointPlan:{revision:2,endpoints:cmd.change?.addProvider?[{id:'step-2',providerRef:'my-step',group:'step-g2',enabled:true,route:row.route}]:[]}}
    if(cmd.kind==='bindAccount')return bind()
    return {}
  })
  const api:AccountsApi={host,remotes:{
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:3,value:{providers:structuredClone(providers)}}]}}),mutate:mutations},
    credentials:{describe:async refs=>({ok:true,value:Object.fromEntries(refs.map(id=>[id,{configured:credentials.has(id),masked:'PRIVATE_PREVIEW'}]))}),set,unset},
    llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:'Work CN',settingsNs:'llm-pi-ai'}))})},
  }}
  await act(async()=>root.render(<AddAccountDialog api={api} view={{discovered:items}} onClose={()=>{}} subscriptions/>))
  let openings=0
  const reopen=async()=>{await act(async()=>root.render(<AddAccountDialog key={++openings} api={api} view={{discovered:items}} onClose={()=>{}} subscriptions/>))}
  return {host,bind,mutations,set,unset,providers,reopen,credentials}
}

describe('First use and existing DSH accounts',()=>{
 it.each(['config','key'])('keeps an orphan key and the chosen new account when the %s acknowledgement is lost',async lost=>{
   const f=await form()
   f.credentials.add('CUSTOM_1_API_KEY')
   if(lost==='config'){
     const save=f.mutations.getMockImplementation()!
     f.mutations.mockImplementationOnce(async(...args)=>{await save(...args);throw Error('missing reply')})
   }else{
     const save=f.set.getMockImplementation()!
     f.set.mockImplementationOnce(async(...args)=>{await save(...args);throw Error('missing reply')})
   }
   await click('mode-custom')
   await fill('name','Private project')
   await fill('custom-url','https://local.example/v1')
   await fill('custom-model','private-model')
   await fill('key','fixture-key')
   await click('submit')
   expect(f.providers['custom-2']).toMatchObject({apiKeyEnv:'CUSTOM_2_API_KEY',baseURL:'https://local.example/v1'})
   if(lost==='config'){
     expect(f.set).not.toHaveBeenCalled()
     await click('cancel')
     await f.reopen()
     expect(get('key').value).toBe('')
     expect(get('custom-url').value).toBe('https://local.example/v1')
     expect(get('custom-error')).toBeNull()
     await fill('key','fixture-key')
     await click('retry-key')
   }else{
     expect(get('status').textContent).toContain('没有重复提交')
     await click('done')
     await f.reopen()
     expect(get('retry-key')).toBeNull()
   }
   expect(f.mutations).toHaveBeenCalledTimes(1)
   expect(f.set).toHaveBeenCalledExactlyOnceWith('CUSTOM_2_API_KEY','fixture-key')
   expect(f.credentials.has('CUSTOM_1_API_KEY')).toBe(true)
   expect(Object.keys(f.providers)).toEqual(['custom-2'])
   expect(f.host).not.toHaveBeenCalled()
   expect(f.unset).not.toHaveBeenCalled()
 })
 it.each([
   ['zh','qwen-token-plan-individual-cn','https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1','sk-sp-local-fixture'],
   ['en','synthetic','https://api.synthetic.new/openai/v1','syn-local-fixture'],
 ] as const)('keeps a pasted alternate endpoint through selection, a second search and save (%s)',async(lang,route,baseURL,key)=>{
   setLocale(lang)
   const f=await form()
   await fill('key','old-draft')
   await fill('search',baseURL+'/')
   expect(get('provider').value).toBe('')
   expect(get('choose')).not.toBeNull()
   expect(get('key').disabled).toBe(true)
   expect(get('key').value).toBe('')
   expect(f.host).not.toHaveBeenCalled()
   await fill('provider',route)
   expect(get('details').querySelector('dd')?.textContent).toBe(baseURL)
   if(lang==='zh')expect(get('edition').textContent).toContain('团队版')
   await fill('search','')
   await fill('key','discard-on-change')
   await fill('search','not-in-catalog')
   await fill('search','')
   expect(get('provider').value).toBe(route)
   expect(get('details').querySelector('dd')?.textContent).toBe(baseURL)
   expect(get('key').value).toBe('')
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
   await fill('key',key)
   await click('submit')
   expect(f.providers[route]).toMatchObject({baseURL,api:'openai-completions'})
   expect(f.set).toHaveBeenCalledTimes(1)
 })
 it('clears the key when switching between two addresses for the same plan',async()=>{
   const f=await form()
   for(const url of ['https://api.synthetic.new/openai/v1','https://api.synthetic.new/v1']){
     await fill('search',url)
     expect(get('key').value).toBe('')
     expect(get('key').disabled).toBe(true)
     await fill('provider','synthetic')
     expect(get('details').querySelector('dd')?.textContent).toBe(url)
     await fill('key','draft')
   }
   await fill('search','https://api.stepfun.ai/v1')
   expect(get('key').disabled).toBe(true)
   expect(get('key').value).toBe('')
   expect(get('search-empty').textContent).toContain('按量')
   expect(f.host).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
   expect(f.mutations).not.toHaveBeenCalled()
 })
 it.each([
   ['zh','阿里云','qwen-token-plan-individual-cn','qwen-token-plan-individual'],
   ['zh','百炼','qwen-token-plan-individual','qwen-token-plan-individual-cn'],
   ['en','MiniMax','minimax-m-plan-cn','minimax-m-plan-global'],
   ['en','StepFun','stepfun-step-plan-global','stepfun-step-plan-cn'],
   ['en','Xiaomi','xiaomi-token-plan-sgp','xiaomi-token-plan-ams'],
 ] as const)('asks which destination before accepting a key for %s %s (%s)',async(lang,query,selected,other)=>{
   setLocale(lang)
   const f=await form()
   await fill('provider',selected)
   await fill('key','draft')
   await fill('search',query)
   const choices=()=>get('provider') as unknown as HTMLSelectElement
   expect(choices().value).toBe('')
   expect(choices().size).toBeGreaterThan(1)
   expect(Array.from(choices().options).map(o=>o.value)).toEqual(expect.arrayContaining([selected,other]))
   expect(get('choose').textContent).toMatch(lang==='zh'?/套餐.*地区/:/plan.*region/i)
   expect(get('key').value).toBe('')
   expect(get('key').disabled).toBe(true)
   expect(get('submit').disabled).toBe(true)
   expect(get('key-page')).toBeNull()
   expect(get('details')).toBeNull()
   await click('submit')
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
   await fill('provider',selected)
   expect(choices().value).toBe(selected)
   expect(get('key').disabled).toBe(false)
   const address=get('details').querySelector('dd')!.textContent
   await fill('key','another-draft')
   await fill('provider',other)
   expect(get('key').value).toBe('')
   expect(get('details').querySelector('dd')!.textContent).not.toBe(address)
   await fill('search','zenmux')
   expect(choices().value).not.toBe('')
   expect(get('key').disabled).toBe(false)
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
 })
 it('requires a fresh choice when widening a precise query and keeps a deliberate selection on clear',async()=>{
   await form()
   await fill('search','minimax-m-plan-global')
   expect(get('provider').value).toBe('minimax-m-plan-global')
   await fill('key','draft')
   await fill('search','minimax')
   expect(get('provider').value).toBe('')
   expect(get('key').value).toBe('')
   await fill('provider','minimax-m-plan-global')
   await fill('search','')
   expect(get('provider').value).toBe('minimax-m-plan-global')
   expect(get('key').value).toBe('')
 })
 it.each([false,true])('remembers the difference between an unlinked account and a disabled one (bound=%s)',async bound=>{
   const items:DiscoveredChannel[]=[],f=await form(items)
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}))
   await fill('provider','opencode-go');await fill('key','typo-fixture');await click('submit')
   expect(get('retry-key')).toBeTruthy()
   items.push({...row,providerId:'opencode-go',route:'go',model:'deepseek-v4.1-flash',bound,enabled:false})
   await click('cancel');await f.reopen()
   expect(!!get('correction')).toBe(bound)
   expect(f.set).toHaveBeenCalledTimes(1)
 })
 it.each([true,false])('stops a correction when the link disappeared or its receipt is missing (receipt=%s)',async receipt=>{
   const f=await form()
   const addition={id:'go-1',generation:1,keyStamp:'first-key',observed:'original-line'}
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401',...receipt?{addition}:{}}))
   await fill('provider','opencode-go');await fill('key','error-fixture');await click('submit')
   f.host.mockImplementationOnce(async()=>({absent:true,keyStamp:addition.keyStamp}))
   await fill('key','fixed-fixture');await click('retry-key')
   if(receipt)expect(f.host).toHaveBeenCalledWith({kind:'accountCatalog',provider:'opencode-go',inspectAddition:true})
   expect(get('status').textContent).toContain('无法确认')
   await f.reopen()
   expect(get('correction')).toBeNull()
   expect(f.set).toHaveBeenCalledTimes(1)
   expect(f.mutations).toHaveBeenCalledTimes(1)
 })
 it.each(['retry','discard'])('recognizes a deletion in DSH during %s without recreating the profile',async action=>{
   const f=await form()
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}))
   await fill('provider','opencode-go');await fill('key','error-fixture');await click('submit')
   delete f.providers['opencode-go']
   if(action==='retry'){await fill('key','fixed-fixture');await click('retry-key')}
   else await click('discard')
   expect(get('status').textContent).toMatch(/删除|撤销/)
   expect(get('status').textContent).not.toMatch(/已加上|还在|没能/)
   expect(get('done')).toBeTruthy()
   expect(f.mutations).toHaveBeenCalledTimes(1)
   expect(f.set).toHaveBeenCalledTimes(1)
   await f.reopen()
   expect(get('correction')).toBeNull()
 })
 it.each([true,false])('shows an unfinished second account’s original choice when retrying the key (share=%s)',async share=>{
   const old={...row,providerId:'opencode-go',route:'go',name:'OpenCode Go',model:'deepseek-v4.1-flash',bound:true}
   const f=await form([old],false,{...profile,displayName:'OpenCode Go',baseURL:'https://opencode.ai/inference/go/openai/v1',models:[{id:old.model}]})
   await fill('provider','opencode-go')
   const radio=()=>el.querySelectorAll<HTMLInputElement>('.sfl-acc-radios input')[1]
   if(share)await act(async()=>radio()!.click())
   else await click('use-flash')
   f.set.mockRejectedValueOnce(Error('fixture'))
   await fill('name','Teammate');await fill('key','fixture-second-go');await click('submit')
   await click('cancel');await f.reopen()
   const shown=[get('use-flash')?.checked,radio()?.checked,get('name').value]
   await fill('key','fixture-second-go');await click('retry-key')
   expect(shown).toEqual([share,share||undefined,'Teammate'])
   expect(f.mutations).toHaveBeenCalledTimes(1)
   expect(f.set).toHaveBeenCalledTimes(2)
 })

 it.each(['refused','fixed','unreadable','replaced','disabled'])('only corrects the rejected key on the original account after reopening (%s)',async state=>{
   const f=await form()
   let first=true
   f.host.mockImplementation(async(c:unknown)=>{
     const cmd=c as {kind:string;expectedEndpoint?:string;inspectAddition?:boolean}
     const addition={id:'go-1',generation:1,keyStamp:'issued',observed:'seen'}
     if(cmd.kind!=='bindAccount')return cmd.inspectAddition?{addition}:{}
     if(first){first=false;return {endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401',addition}}
     expect(cmd.expectedEndpoint).toBe('go-1')
     if(state==='disabled')throw Error('ACCOUNT_LINK_CHANGED')
     if(state==='unreadable')return {endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_503'}
     if(state==='fixed'||f.set.mock.calls.length>1)return {endpointId:'go-1',verified:true}
     return {endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}
   })
   await fill('provider','opencode-go');await fill('key','mistyped-fixture');await click('submit')
   expect(get('retry-key')).toBeTruthy()
   await click('cancel');await f.reopen()
   expect(get('provider').value).toBe('opencode-go')
   expect(get('submit').textContent).toContain('更正密钥')
   expect(get('key').value).toBe('')
   expect(get('add-separate')).toBeTruthy()
   if(state==='replaced')f.providers['opencode-go']={...profile,baseURL:'https://other.example/v1'}
   await fill('key','correct-fixture');await click('submit')
   expect(f.mutations).toHaveBeenCalledTimes(1)
   expect(f.set).toHaveBeenCalledTimes(state==='refused'?2:1)
   expect(f.unset).not.toHaveBeenCalled()
   expect(Object.keys(f.providers)).toEqual(['opencode-go'])
   expect(el.textContent).not.toMatch(/mistyped-fixture|correct-fixture/)
   if(state==='refused'){
     expect(f.set.mock.calls[1]![0]).toBe(f.set.mock.calls[0]![0])
     expect(get('done')).toBeTruthy()
   }else expect(get('status').textContent).toContain('没有更改')
 })
 it('does not discard a pending correction when adding separately was cancelled',async()=>{
   const f=await form()
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}))
   await fill('provider','opencode-go');await fill('key','mistyped-fixture');await click('submit')
   await f.reopen();await click('add-separate');await click('cancel');await f.reopen()
   expect(get('add-separate')).toBeTruthy()
   expect(get('key').value).toBe('')
   expect(f.set).toHaveBeenCalledTimes(1)
 })
 it('forgets the correction when an incompatible edit made it inapplicable',async()=>{
   const f=await form()
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}))
   await fill('provider','opencode-go');await fill('key','mistyped-fixture');await click('submit')
   await f.reopen()
   f.providers['opencode-go']={...profile,baseURL:'https://other.example/v1'}
   await fill('key','replacement-fixture');await click('submit')
   expect(get('status').textContent).toContain('没有更改')
   await f.reopen()
   expect(get('add-separate')).toBeNull()
   expect(f.set).toHaveBeenCalledTimes(1)
 })
 it('keeps both corrections and uses the matching one when switching providers',async()=>{
   const f=await form()
   f.host.mockImplementation(async(c:unknown)=>{
     const cmd=c as {kind:string;ref?:string}
     if(cmd.kind!=='bindAccount')return {}
     return {endpointId:cmd.ref+'-1',verified:false,reason:'SERVICE_HTTP_401'}
   })
   for(const id of ['opencode-go','ollama-cloud']){
     await fill('provider',id);await fill('key','bad-'+id);await click('submit')
     expect(get('retry-key')).toBeTruthy()
     await f.reopen()
   }
   expect(get('provider').value).toBe('ollama-cloud')
   await fill('key','draft');await fill('provider','opencode-go')
   expect(get('key').value).toBe('')
   expect(get('add-separate')).toBeTruthy()
   expect(get('correction').textContent).toContain('OpenCode Go')
   expect(get('correction').textContent).not.toContain('Ollama')
   expect(f.set).toHaveBeenCalledTimes(2)
 })
 it('allows a separate new account instead of replacing the key; changing intent clears the draft',async()=>{
   const f=await form()
   f.bind.mockImplementationOnce(async()=>({endpointId:'go-1',verified:false,reason:'SERVICE_HTTP_401'}))
   await fill('provider','opencode-go');await fill('key','mistyped-fixture');await click('submit')
   await click('cancel');await f.reopen()
   await fill('key','correction');await click('add-separate')
   expect(get('key').value).toBe('')
   expect(get('add-separate')).toBeNull()
   expect(get('submit').textContent).toBe('添加')
   await fill('key','second-fixture');await click('submit')
   expect(f.set).toHaveBeenCalledTimes(2)
   expect(f.set.mock.calls[1]![0]).not.toBe(f.set.mock.calls[0]![0])
   expect(Object.keys(f.providers)).toHaveLength(2)
 })
 it.each(['key','link'])('does not solicit another key or allow removal during %s in another chat',async phase=>{
   const f=await form()
   const wait=Promise.withResolvers<void>()
   if(phase==='key')f.set.mockImplementationOnce(async()=>{await wait.promise;return {ok:true,value:null}})
   else f.bind.mockImplementationOnce(async()=>{await wait.promise;return {endpointId:'go-1',verified:true}})
   await fill('provider','opencode-go');await fill('key','first-fixture');await click('submit')
   expect(f.set).toHaveBeenCalledTimes(1)
   await f.reopen()
   try{
     expect(el.textContent).toContain('还在保存')
     expect(get('key')).toBeNull()
     expect(get('retry-flash')).toBeNull()
     expect(get('discard')).toBeNull()
     expect(get('submit').disabled).toBe(true)
   }finally{await act(async()=>wait.resolve())}
   expect(el.textContent).not.toMatch(/还没加完|还在保存/)
   expect(f.set).toHaveBeenCalledTimes(1)
   expect(f.mutations).toHaveBeenCalledTimes(1)
 })
 it.each(['excluded','shared'])('preserves a second Go account’s %s choice across tabs and searches',async choice=>{
   const old={...row,providerId:'opencode-go',route:'go',name:'OpenCode Go',model:'deepseek-v4.1-flash',bound:true}
   const f=await form([old],false,{...profile,displayName:'OpenCode Go',baseURL:'https://opencode.ai/inference/go/openai/v1',models:[{id:old.model}]})
   await fill('provider','opencode-go')
   const shared=()=>el.querySelectorAll<HTMLInputElement>('.sfl-acc-radios input')[1]
   if(choice==='excluded')await click('use-flash')
   else await act(async()=>shared()!.click())
   await click('mode-custom');await click('mode-new')
   expect(get('use-flash').checked).toBe(choice==='shared')
   if(choice==='shared')expect(shared()?.checked).toBe(true)
   await fill('search','zenmux');await fill('search','');await fill('provider','opencode-go')
   expect(get('use-flash').checked).toBe(choice==='shared')
   await fill('key','fixture-second-go');await click('submit')
   expect(f.set).toHaveBeenCalledTimes(1)
   const links=f.host.mock.calls.map(([cmd])=>cmd).filter(c=>(c as {kind?:string}).kind==='bindAccount')
   expect(links).toEqual(choice==='excluded'?[]:[expect.objectContaining({route:'go',share:true})])
 })
 it('keeps the selected saved account across tabs and submits that exact identity',async()=>{
   const f=await form([row,{...row,providerId:'other-step',name:'Other CN'}])
   await fill('saved','other-step')
   await click('mode-new');await click('mode-saved')
   expect(get('saved').value).toBe('other-step')
   await click('reuse')
   expect(f.host).toHaveBeenCalledWith(expect.objectContaining({change:expect.objectContaining({addProvider:'other-step'})}))
 })
 it('clearing a fruitless search recovers the chosen plan without bringing back its key',async()=>{
   await form()
   await fill('provider','stepfun-step-plan-cn');await fill('key','draft')
   for(const q of ['z','zz','zzz'])await fill('search',q)
   expect(get('provider').value).toBe('')
   expect(get('key').disabled).toBe(true)
   expect(get('submit').disabled).toBe(true)
   await fill('search','')
   expect(get('provider').value).toBe('stepfun-step-plan-cn')
   expect(get('key').value).toBe('')
 })
 it('keeps the key when only a model ID is corrected for the same custom destination',async()=>{
   await form()
   await click('mode-custom');await fill('name','My service')
   await fill('custom-url','https://lab.example/v1');await fill('custom-model','typo')
   await fill('key','fixture');await fill('custom-model','correct')
   expect(get('key').value).toBe('fixture')
   await fill('custom-url','https://other.example/v1')
   expect(get('key').value).toBe('')
 })
 it('links an existing account and removes only that link, without copying an address or saving a key',async()=>{
   const f=await form([row])
   expect(get('saved')?.value).toBe('my-step')
   expect(get('key')).toBeNull()
   expect(el.textContent).not.toContain('PRIVATE_PREVIEW')
   await click('reuse')
   expect(f.host).toHaveBeenCalledWith({kind:'changePlan',change:{addProvider:'my-step',expected:{route:row.route,billing:'subscription',model:row.model}}})
   await click('unlink')
   expect(f.host).toHaveBeenLastCalledWith({kind:'changePlan',change:{remove:['step-2'],seen:['my-step']},
     observed:JSON.stringify([['step-2',row.route,'step-g2','my-step',7,true,false]])})
   expect(f.providers).toEqual({'my-step':profile})
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
   expect(f.unset).not.toHaveBeenCalled()
 })
 it('never offers an unknown pay-as-you-go account for reuse',async()=>{
   await form([{...row,billing:'payg',route:'unlisted'}])
   expect(get('mode-saved')).toBeNull()
   expect(get('mode-custom')).toBeTruthy()
 })
 it('will not reuse an account with no key or one changed in another window',async()=>{
   const f=await form([row],true)
   expect(get('reuse').disabled).toBe(true)
   expect(f.host).not.toHaveBeenCalled()
 })
 it('checks the original profile again before linking it',async()=>{
   const f=await form([row])
   f.providers['my-step']={...profile,baseURL:'https://changed.example/v1'}
   await click('reuse')
   expect(f.host).not.toHaveBeenCalled()
   expect(get('status').textContent).toContain('已更改')
 })
 it('shows the plan destination and creates a first account with one key',async()=>{
   const f=await form()
   await fill('provider','stepfun-step-plan-cn')
   expect(get('details').textContent).toContain('https://api.stepfun.com/step_plan/v1')
   expect(get('details').querySelector('dd:last-child')?.textContent).toBe('deepseek-v4.1-flash')
   expect(get('key-page').querySelector('a')?.href).toBe('https://platform.stepfun.com/interface-key')
   await fill('key','synthetic-fixture')
   await click('submit')
   expect(f.set).toHaveBeenCalledTimes(1)
   expect(f.mutations).toHaveBeenCalledTimes(1)
   expect(get('chat-status').textContent).toContain('未发送')
 })
 it('clears an unsaved key whenever a provider, a search result, an address or a protocol changes',async()=>{
   const f=await form()
   await fill('key','fixture');await fill('provider','stepfun-step-plan-cn')
   expect(get('key').value).toBe('')
   await fill('key','fixture');await fill('search','zenmux')
   expect(get('key').value).toBe('')
   await fill('key','fixture');await click('mode-custom')
   expect(get('key').value).toBe('')
   await fill('name','Private Lab')
   await fill('custom-url','https://lab.example:9443/deploy/v1')
   await fill('custom-model','tenant/model')
   await fill('key','fixture');await fill('custom-url','https://lab.example:9443/new/v1')
   expect(get('key').value).toBe('')
   await fill('key','fixture');await fill('custom-api','anthropic-messages')
   expect(get('key').value).toBe('')
   await fill('key','fixture');await click('mode-new')
   expect(get('key').value).toBe('')
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
 })
 it('keeps custom ports, paths and model IDs and saves only in DSH',async()=>{
   const f=await form()
   await click('mode-custom')
   await fill('name','Lab account')
   await fill('custom-url','https://lab.example:8443/Project/v1')
   await fill('custom-api','openai-responses')
   await fill('custom-model','vendor/My-Model:pro')
   await fill('key','sk-mg-v1-local-only')
   await click('submit')
   expect(get('status').textContent).toContain('管理密钥')
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
   await fill('key','fixture-opaque')
   await click('submit')
   expect(f.providers['custom-1']).toMatchObject({displayName:'Lab account',api:'openai-responses',baseURL:'https://lab.example:8443/Project/v1',
     models:[{id:'vendor/My-Model:pro'}]})
   expect(f.set).toHaveBeenCalledExactlyOnceWith('CUSTOM_1_API_KEY','fixture-opaque')
   expect(f.host).not.toHaveBeenCalled()
   expect(get('status').textContent).toContain('DSH')
   expect(el.innerHTML).not.toContain('fixture-opaque')
 })
 it.each([
   ['https://opencode.ai/inference/go/openai/v1','opencode-go'],
   ['https://ollama.com/v1/','ollama-cloud'],
   ['https://token-plan-sgp.xiaomimimo.com/v1','xiaomi-token-plan-sgp'],
 ])('offers the matching preset for %s and never carries over a draft key',async(url,id)=>{
   const f=await form()
   await click('mode-custom')
   await fill('name','Vendor')
   await fill('custom-url',url)
   await fill('custom-model','my-model')
   await fill('key','fixture')
   expect(get('use-preset')).toBeTruthy()
   await click('use-preset')
   expect(get('provider').value).toBe(id)
   expect(get('key').value).toBe('')
   expect(f.host).not.toHaveBeenCalled()
   expect(f.mutations).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
 })
 it('requires a choice on Tencent’s shared URL before accepting a key or saving an account',async()=>{
   const f=await form()
   await click('mode-custom')
   await fill('name','TokenHub')
   await fill('custom-url','https://tokenhub.tencentmaas.com/plan/v3')
   await fill('custom-model','deepseek-v4.1-flash-1214')
   expect(get('detected').textContent).toContain('企业版')
   expect(get('key').disabled).toBe(true)
   expect(get('submit').disabled).toBe(true)
   await click('custom-keep')
   await fill('key','sk-tp-offline')
   await click('submit')
   expect(f.host).not.toHaveBeenCalled()
   expect(f.providers['custom-1']).toMatchObject({baseURL:'https://tokenhub.tencentmaas.com/plan/v3'})
 })
 it.each([
   ['https://tokenhub.tencentmaas.com/v1','tencent-tokenhub-personal'],
   ['https://api.stepfun.com/v1','stepfun-step-plan-cn'],
   ['https://qianfan.baidubce.com/v2','baidu-qianfan-token-personal'],
 ])('warns about %s without changing a draft or writing anything',async(url,id)=>{
   const f=await form()
   await click('mode-custom')
   await fill('custom-url',url)
   expect(get('detected')?.textContent).toContain('按量')
   expect(get('custom-url').value).toBe(url)
   await click('use-preset')
   expect(get('provider').value).toBe(id)
   expect(f.set).not.toHaveBeenCalled()
   expect(f.mutations).not.toHaveBeenCalled()
 })
 it('keeps Ark plans separate and never offers a preset for a suffix host, a private relay or an invalid URL',async()=>{
   const f=await form()
   await click('mode-custom')
   for(const url of ['https://api.stepfun.com.example/v1','https://api.stepfun.com:8443/v1',
     'https://api.stepfun.com/v1?test','https://api.stepfun.com/../v1','https://api.stepfun.com@lab.example/v1']){
     await fill('custom-url',url)
     expect(get('detected')).toBeNull()
   }
   await fill('custom-url','https://ark.cn-beijing.volces.com/api/v3')
   expect(get('detected')?.textContent).toContain('按量')
   const choices=Array.from(el.querySelectorAll<HTMLButtonElement>('[data-sfl="acc-use-preset"]'))
   expect(choices.map(b=>b.textContent?.includes('参考'))).toEqual([true,true])
   await act(async()=>choices[1]!.click())
   expect(get('provider').value).toBe('volcengine-ark-agent')
   expect(get('details').textContent).toContain('/api/plan/v3')
   expect(f.mutations).not.toHaveBeenCalled()
 })
 it.each([
   ['qwen-token-plan-individual-cn','https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1','团队版'],
   ['tencent-tokenhub-personal','https://tokenhub.tencentmaas.com/plan/v3','企业版'],
 ])('treats saved %s as a possible match, not a verified personal plan',async(route,baseURL,other)=>{
   const f=await form([{...row,route}],false,{...profile,baseURL})
   expect(get('edition')?.textContent).toContain(other)
   expect(get('edition')?.textContent).toContain('无法')
   expect(el.textContent).toContain('仅支持')
   expect(f.host).not.toHaveBeenCalled()
   expect(f.set).not.toHaveBeenCalled()
 })
 it('asks about a shared Qwen address and keeps the user input on the DSH-only path',async()=>{
   const f=await form()
   await click('mode-custom')
   await fill('name','Lab team')
   await fill('custom-url','https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
   await fill('custom-model','PersonalModel')
   expect(get('submit').disabled).toBe(true)
   await click('custom-keep')
   await fill('key','wrong')
   await click('submit')
   expect(f.set).not.toHaveBeenCalled()
   await fill('key','sk-sp-local-fixture')
   await click('submit')
   expect(f.providers['custom-1']).toMatchObject({models:[{id:'PersonalModel'}]})
   expect(f.host).not.toHaveBeenCalled()
 })
})
