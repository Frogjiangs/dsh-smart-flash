// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'
import {rememberCleanup} from '../../../subscription/client-account-cleanup.tsx'
import {FLASH,GO_CHAT} from '../../../subscription/native.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const close:(()=>void)[]=[]
afterEach(()=>{for(const stop of close.splice(0))stop();resetLocaleForTests()})
const source={displayName:'Go',apiKeyEnv:'ORIGINAL_KEY',api:'openai-completions',baseURL:GO_CHAT,models:[{id:FLASH}]}
const profile='opencode-go',fixture='account-fixture'
type Fault='profile'|'key'|'before-key'|'before-profile'|'unknown'|'bind'|'undo-key'|'undo-profile'|'undo-done'
async function form(second:boolean,fault:Fault) {
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  close.push(()=>{act(()=>root.unmount());el.remove()})
  const route=second?profile+'-2':profile
  const providers:Record<string,unknown>=second?{[profile]:structuredClone(source)}:{}
  const refs=new Set(second?[source.apiKeyEnv]:[])
  let cut=true,changed='',linked=false,reads=0
  const lost=()=>{cut=false;throw new TypeError('dropped reply '+fixture)}
  const mutate=vi.fn(async(_ns:string,ops:unknown[])=>{
    if(cut&&fault==='before-profile')lost()
    for(const raw of ops){
      const op=raw as {op:string;path:string[];value:unknown}
      if(op.op==='set')providers[op.path[1]!]=op.value
      else{delete providers[op.path[1]!];if(cut&&fault==='undo-profile')lost()}
    }
    if(cut&&(fault==='profile'||fault==='unknown'))lost()
    return {ok:true as const,value:{}}
  })
  const put=vi.fn(async(ref:string,_key:string)=>{
    if(cut&&fault==='before-key')lost()
    refs.add(ref)
    if(cut&&fault==='key')lost()
    return {ok:true as const,value:null}
  })
  const unset=vi.fn(async(ref:string)=>{
    if(cut&&fault==='undo-key')lost()
    refs.delete(ref)
    if(cut&&fault==='undo-done')lost()
    return {ok:true as const,value:null}
  })
  const receipt={id:second?'go-2':'go-1',generation:1,observed:'first',keyStamp:'key-1'}
  const host=vi.fn(async(raw:unknown)=>{
    const c=raw as {kind:string;inspectAddition?:boolean;prepareKey?:boolean}
    if(fault==='bind'){
      if(c.prepareKey)return {prepared:receipt.keyStamp,retained:{id:receipt.id,generation:receipt.generation}}
      if(c.kind==='bindAccount'){
        linked=true
        if(cut)lost()
        return {endpointId:receipt.id,created:false,addition:receipt,verified:false,reason:'SERVICE_HTTP_401'}
      }
    }
    if(fault.startsWith('undo-')){
      if(c.kind==='bindAccount'){linked=true;return {endpointId:receipt.id,created:true,addition:receipt,verified:false,reason:'SERVICE_HTTP_401'}}
      if(c.kind==='changePlan'){linked=false;return {}}
    }
    if(c.kind==='accountCatalog'&&c.inspectAddition){
      if(changed==='lookup'||changed==='no-stamp'||(fault==='undo-done'&&!cut))return {}
      if(linked&&changed!=='absent')return {original:fault==='bind',addition:{...receipt,...changed==='line'?{observed:'replaced',generation:2}:{},...changed==='key'?{keyStamp:'key-2'}:{}}}
      if(changed==='unknown')throw Error('unreadable')
      if(changed==='line')return {addition:{id:'go-2',generation:1,observed:'new',keyStamp:'key-1'}}
      return {absent:true,keyStamp:changed==='key'?'key-2':'key-1'}
    }
    if(c.kind==='accountCatalog')return {models:[{id:FLASH,api:'openai-completions',baseURL:GO_CHAT}]}
    return {endpointId:second?'go-2':'go-1',verified:true}
  })
  const api:AccountsApi={host,remotes:{
    llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:provider,settingsNs:'llm-pi-ai'}))})},
    settings:{mutate,describe:async()=>{
      if(changed==='late-change'&&++reads===2)changed='key'
      if(fault==='unknown'&&!cut||changed==='unreadable')throw Error('unavailable')
      return {ok:true,value:{namespaces:[{ns:'llm-pi-ai',value:{providers:structuredClone(providers)},revision:4+mutate.mock.calls.length}]}}
    }},
    credentials:{describe:async names=>({ok:true,value:Object.fromEntries(names.map(name=>[name,{configured:refs.has(name)}]))}),set:put,unset},
  }}
  const box=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')
  const click=(key:string)=>act(async()=>{box(key)!.click()})
  let opened=0
  const open=(using=api,remount=true)=>act(async()=>root.render(<AddAccountDialog key={remount?++opened:opened} subscriptions route={profile} api={using} onClose={()=>{}}/>))
  const status=()=>box('status')?.textContent??''
  await open()
  box('key')!.value=fixture
  await click('submit')
  const change=(what:string)=>{
    changed=what
    if(what==='profile')(providers[route] as {baseURL:string}).baseURL='https://other.invalid'
  }
  return {api,route,providers,mutate,put,unset,host,refs,open,box,click,status,el,change}
}

for(const second of [false,true])for(const lang of ['zh','en'] as const){
  it.each([true,false])('lost profile reply · '+lang+' · second='+second+' · reopen=%s',async reopen=>{
    setLocale(lang)
    const f=await form(second,'profile')
    expect(f.status()).toMatch(lang==='zh'?/已在 DSH|DSH 已有/:/already in DSH/)
    expect(f.mutate).toHaveBeenCalledTimes(1)
    expect(f.put).not.toHaveBeenCalled()
    if(reopen)await f.open()
    expect(f.box('discard')).toBeNull()
    expect(f.box('retry-key')).toBeTruthy()
    f.box('key')!.value=fixture
    await f.click('retry-key')
    expect(f.box('done')).toBeTruthy()
    expect(f.mutate).toHaveBeenCalledTimes(1)
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.unset).not.toHaveBeenCalled()
    expect(Object.keys(f.providers)).toEqual(second?[profile,f.route]:[profile])
    expect(f.el.innerHTML).not.toContain(fixture)
  })
}
it.each(['another-key','changed-target'])('never replaces a competing edit after an unacknowledged profile write (%s)',async change=>{
  const f=await form(true,'profile')
  const row=f.providers[f.route] as {apiKeyEnv:string;baseURL:string}
  if(change==='another-key')f.refs.add(row.apiKeyEnv)
  else row.baseURL='https://changed.invalid'
  f.box('key')!.value=fixture
  await f.click('retry-key')
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.put).not.toHaveBeenCalled()
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.host.mock.calls.some(([c])=>(c as {kind:string}).kind==='bindAccount')).toBe(false)
  expect(f.box('discard')).toBeNull()
  expect(f.box('done')).toBeTruthy()
})
it('does not promise that nothing was saved while DSH cannot read the result back',async()=>{
  const f=await form(false,'unknown')
  expect(f.status()).toMatch(/无法确认|没收到/)
  expect(f.status()).not.toContain('没有保存')
  expect(f.box('discard')).toBeNull()
  expect(f.box('done')).toBeTruthy()
  expect(f.put).not.toHaveBeenCalled()
})
for(const lang of ['zh','en'] as const)for(const second of [false,true]){
  it.each([false,true])('lost key reply · '+lang+' · second='+second+' · reopen=%s',async reopen=>{
    setLocale(lang)
    const f=await form(second,'key')
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.host.mock.calls.some(([c])=>(c as {kind:string}).kind==='bindAccount')).toBe(false)
    if(reopen)await f.open()
    expect(f.status()).toMatch(lang==='zh'?/已有密钥/:/already has a key/)
    expect(f.box('key')?.value).toBe('')
    expect(f.box('discard')).toBeNull()
    expect(f.box('retry-key')).toBeNull()
    expect(f.box('retry-flash')).toBeTruthy()
    await f.click('retry-flash')
    expect(f.mutate).toHaveBeenCalledTimes(1)
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.unset).not.toHaveBeenCalled()
    const calls=f.host.mock.calls.map(([c])=>c as {kind:string;trackAddition?:boolean}).filter(c=>c.kind==='bindAccount')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.trackAddition).toBeUndefined()
    expect(f.box('done')).toBeTruthy()
    expect(f.el.innerHTML).not.toContain(fixture)
  })
}
it.each(['key','line','profile','unknown'])('does not connect using a different saved credential or account after a lost reply (%s)',async change=>{
  const f=await form(true,'key')
  await f.open()
  f.change(change)
  await f.click('retry-flash')
  expect(f.host.mock.calls.some(([c])=>(c as {kind:string}).kind==='bindAccount')).toBe(false)
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.put).toHaveBeenCalledTimes(1)
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.box('done')).toBeTruthy()
  expect(f.status()).toMatch(/核对/)
})
it('starts a fresh dialog when its DSH context changes in place',async()=>{
  const f=await form(false,'before-key')
  expect(f.box('retry-key')).toBeTruthy()
  f.box('key')!.value=fixture
  await f.open({...f.api,remotes:{...f.api.remotes}},false)
  expect(f.box('key')?.value).toBe('')
  expect(f.box('retry-key')).toBeNull()
  expect(f.box('submit')).toBeTruthy()
  expect(f.put).toHaveBeenCalledTimes(1)
  await f.open(f.api,false)
  expect(f.box('retry-key')).toBeTruthy()
  expect(f.box('key')?.value).toBe('')
})

it('resumes an interrupted account only in the DSH context that started it',async()=>{
  const f=await form(false,'before-key')
  expect(f.box('retry-key')).toBeTruthy()
  const other={...f.api,remotes:{...f.api.remotes}}
  await f.open(other)
  expect(f.box('retry-key')).toBeNull()
  expect(f.box('submit')).toBeTruthy()
  expect(f.put).toHaveBeenCalledTimes(1)
  await f.open()
  expect(f.box('retry-key')).toBeTruthy()
  f.box('key')!.value=fixture
  await f.click('retry-key')
  expect(f.box('done')).toBeTruthy()
  expect(f.mutate).toHaveBeenCalledTimes(1)
  expect(f.put).toHaveBeenCalledTimes(2)
})

it.each(['before-key','before-profile'] as const)('retains retry when the original write never arrived (%s)',async fault=>{
  const f=await form(false,fault)
  const key=fault==='before-key'?'retry-key':'submit'
  expect(f.box(key)).toBeTruthy()
  f.box('key')!.value=fixture
  await f.click(key)
  expect(f.mutate).toHaveBeenCalledTimes(fault==='before-key'?1:2)
  expect(f.put).toHaveBeenCalledTimes(fault==='before-key'?2:1)
  expect(f.box('done')).toBeTruthy()
})

for(const lang of ['zh','en'] as const)for(const stage of ['undo-profile','undo-key','undo-done'] as const){
  it('checks the original key only on request after reopening · '+stage+' · '+lang,async()=>{
    setLocale(lang)
    const f=await form(true,stage)
    await f.click('discard')
    const count=f.unset.mock.calls.length
    expect(f.box('cleanup')).toBeNull()
    await f.open()
    expect(f.mutate).toHaveBeenCalledTimes(2)
    expect(f.unset).toHaveBeenCalledTimes(count)
    expect(f.box('cleanup')?.textContent).toMatch(lang==='zh'?/清理原密钥/:/original key/i)
    expect(f.box('key')?.value).toBe('')
    await f.click('cleanup')
    expect(f.unset).toHaveBeenCalledTimes(count+(stage==='undo-done'?0:1))
    expect(f.refs).toEqual(new Set([source.apiKeyEnv]))
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.mutate).toHaveBeenCalledTimes(2)
    expect(f.box('cleanup-status')?.textContent).toMatch(lang==='zh'?/已清除|已不在/:/cleared|already gone/i)
    await f.open()
    expect(f.box('cleanup')).toBeNull()
    expect(f.el.textContent).not.toContain(fixture)
  })
}

it.each(['key','line','profile','other-use','unknown','unreadable','late-change'])('reopened cleanup leaves %s alone',async change=>{
  const f=await form(true,'undo-profile')
  const ref=f.put.mock.calls[0]![0]
  await f.click('discard')
  await f.open()
  if(change==='profile')f.providers[f.route]={...source,apiKeyEnv:ref}
  else if(change==='other-use')f.providers['work']={...source,apiKeyEnv:ref.toLowerCase()}
  else f.change(change)
  expect(f.box('cleanup')).toBeTruthy()
  await f.click('cleanup')
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.refs.has(ref)).toBe(true)
  expect(f.mutate).toHaveBeenCalledTimes(2)
  expect(f.host.mock.calls.filter(([c])=>(c as {kind:string}).kind==='changePlan')).toHaveLength(1)
  if(change==='unknown'||change==='unreadable'){
    f.change('')
    await f.click('cleanup')
    expect(f.unset).toHaveBeenCalledTimes(1)
  }
})

it('keeps the undo available when a retry cannot yet reach the host',async()=>{
  const f=await form(true,'undo-profile')
  await f.click('discard')
  f.change('unknown')
  await f.click('retry-remove')
  expect(f.box('retry-remove')).toBeTruthy()
  expect(f.unset).not.toHaveBeenCalled()
  f.change('')
  await f.click('retry-remove')
  expect(f.unset).toHaveBeenCalledTimes(1)
  await f.open()
  expect(f.box('cleanup')).toBeNull()
})

it('keeps a second click or a newly mounted dialog from running another cleanup',async()=>{
  const f=await form(true,'undo-key')
  await f.click('discard')
  await f.open()
  const retry=f.box('cleanup')!
  await act(async()=>{retry.click();retry.click()})
  expect(f.unset).toHaveBeenCalledTimes(2) // The original attempt and one explicit retry
  expect(f.refs).toEqual(new Set([source.apiKeyEnv]))
  await f.open()
  expect(f.box('cleanup')).toBeNull()
})

it('retains the original mark when both the settings read and the link lookup are offline',async()=>{
  const f=await form(true,'undo-profile')
  await f.click('discard')
  f.change('unreadable')
  await f.click('retry-remove')
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.box('retry-remove')).toBeTruthy()
  f.change('')
  await f.open()
  await f.click('cleanup')
  expect(f.unset).toHaveBeenCalledTimes(1)
  expect(f.mutate).toHaveBeenCalledTimes(2)
})

for(const stage of ['undo-profile','undo-key','undo-done'] as const)for(const reopen of [true,false]){
  it('keeps the built-in line while completing '+stage+' · reopen='+reopen,async()=>{
    const f=await form(false,stage)
    await f.click('discard')
    if(reopen)await f.open()
    const action=reopen?'cleanup':stage==='undo-profile'?'retry-remove':'retry-unset'
    expect(f.box(action)).toBeTruthy()
    await f.click(action)
    expect(f.refs.size).toBe(0)
    expect(f.unset).toHaveBeenCalledTimes(stage==='undo-key'?2:1)
    expect(f.mutate).toHaveBeenCalledTimes(2)
    expect(f.host.mock.calls.some(([c])=>(c as {kind:string}).kind==='changePlan')).toBe(false)
    expect(reopen?f.box('cleanup-status')?.textContent:f.status()).toMatch(/已清除|已不在|已撤销|已删除|已移除/)
    await f.open()
    expect(f.box('cleanup')).toBeNull()
  })
}

it.each(['key','line','absent','no-stamp','lookup'])('will not clear a built-in key after %s',async change=>{
  const f=await form(false,'undo-profile')
  await f.click('discard')
  await f.open()
  f.change(change)
  expect(f.box('cleanup')).toBeTruthy()
  await f.click('cleanup')
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.mutate).toHaveBeenCalledTimes(2)
  if(change==='lookup'){
    f.change('')
    await f.click('cleanup')
    expect(f.unset).toHaveBeenCalledTimes(1)
  }
})

it('keeps cleanup available when the line store cannot confirm absence',async()=>{
  const f=await form(true,'undo-profile')
  await f.click('discard')
  await f.open()
  f.change('lookup')
  await f.click('cleanup')
  expect(f.unset).not.toHaveBeenCalled()
  expect(f.box('cleanup')).toBeTruthy()
  f.change('')
  await f.click('cleanup')
  expect(f.unset).toHaveBeenCalledTimes(1)
})

it('drops an old cleanup reminder when the same profile is added again',async()=>{
  const f=await form(true,'undo-done')
  await f.click('discard')
  await f.open()
  expect(f.box('cleanup')).toBeTruthy()
  f.box('key')!.value='new-fixture'
  await f.click('submit')
  expect(f.put).toHaveBeenCalledTimes(2)
  await f.open()
  expect(f.box('cleanup')).toBeNull()
  expect(f.unset).toHaveBeenCalledTimes(1)
})

it('can clean up a second account while the first one cannot be confirmed',async()=>{
  const f=await form(true,'undo-key')
  await f.click('discard')
  const ref='ANOTHER_GO_KEY'
  f.refs.add(ref)
  const p={...source,profile:{...source,apiKeyEnv:ref},displayName:'Other',ref,route:'other',dropped:[]}
  rememberCleanup(f.api,p,{unlinked:true,stored:true,unboundStamp:'key-1',removed:true},{kind:'fail',retry:'unset',text:()=>''})
  await f.open()
  const buttons=f.el.querySelectorAll<HTMLButtonElement>('[data-sfl="acc-cleanup"]')
  expect(buttons).toHaveLength(2)
  f.change('lookup')
  await act(async()=>buttons[0]!.click())
  expect(f.refs.has(f.put.mock.calls[0]![0])).toBe(true)
  f.change('')
  await act(async()=>buttons[1]!.click())
  expect(f.refs.has(ref)).toBe(false)
  expect(f.refs.has(f.put.mock.calls[0]![0])).toBe(true)
  expect(f.el.querySelectorAll('[data-sfl="acc-cleanup"]')).toHaveLength(1)
})

for(const reopen of [true,false])for(const action of ['undo','reject','changed','reassigned']){
  it('bind interrupted on first Go account · '+action+' reopen='+reopen,async()=>{
    const f=await form(false,'bind')
    expect(f.box('retry-flash')).toBeTruthy()
    if(reopen)await f.open()
    if(action==='changed')f.change('key')
    if(action==='reassigned')f.change('line')
    if(action==='reject'){
      await f.click('retry-flash')
      expect(f.box('retry-key')).toBeTruthy()
    }
    await f.click('discard')
    const remove=action==='undo'||action==='reject'
    expect(f.unset).toHaveBeenCalledTimes(remove?1:0)
    expect(Object.hasOwn(f.providers,profile)).toBe(!remove)
    expect(f.put).toHaveBeenCalledTimes(1)
    expect(f.host.mock.calls.some(([c])=>(c as {kind:string}).kind==='changePlan')).toBe(false)
  })
}
