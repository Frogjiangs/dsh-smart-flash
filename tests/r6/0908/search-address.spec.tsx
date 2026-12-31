// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AddAccountDialog, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const STEP='https://api.stepfun.com/step_plan/v1'
const CUSTOM='https://lab.example:9443/Project/v1'
let box:HTMLDivElement,root:Root

afterEach(()=>{
  act(()=>root.unmount());box.remove();resetLocaleForTests();vi.unstubAllGlobals()
})

const get=<E extends HTMLElement=HTMLInputElement>(id:string)=>box.querySelector<E>(`[data-sfl="acc-${id}"]`)!
async function click(id:string){await act(async()=>get(id).click())}
async function fill(id:string,value:string){
  const field=get(id)
  await act(async()=>{
    const select=field instanceof HTMLSelectElement
    Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value')!.set!.call(field,value)
    field.dispatchEvent(new Event(select?'change':'input',{bubbles:true}))
  })
}

async function start(){
  setLocale('zh')
  box=document.createElement('div');document.body.append(box);root=createRoot(box)
  const providers:Record<string,unknown>={}
  const host=vi.fn(async()=>{throw Error('Unexpected host action')})
  const fetch=vi.fn(async()=>{throw Error('Unexpected network action')})
  vi.stubGlobal('fetch',fetch)
  const set=vi.fn(async(_ref:string,_value:string)=>({ok:true as const,value:null}))
  const mutate=vi.fn<AccountsApi['remotes']['settings']['mutate']>(async(_ns,ops)=>{
    for(const op of ops as {path:string[];value:unknown}[])providers[op.path[1]!]=op.value
    return {ok:true,value:{}}
  })
  const api:AccountsApi={host,remotes:{
    llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:2,value:{providers:structuredClone(providers)}}]}}),mutate},
    credentials:{set},
  }}
  await act(async()=>root.render(<AddAccountDialog api={api} subscriptions onClose={()=>{}}/>))
  return {providers,host,set,mutate,fetch}
}

async function fromSearch(value:string){
  await fill('search',value)
  expect(get('search-empty')).toBeTruthy()
  await click('search-custom')
}

it('prefills the exact StepFun URL and leaves the decision to use that preset explicit',async()=>{
  const f=await start()
  await fill('key','draft-from-go')
  await fromSearch(STEP)
  expect(get('custom-url').value).toBe(STEP)
  expect(get('name').value).toBe('')
  expect(get('key').value).toBe('')
  expect(get('submit').disabled).toBe(true)
  expect(get('detected').textContent).toContain('使用推荐配置')
  expect(get('provider')).toBeNull()
  await click('use-preset')
  expect(get('provider').value).toBe('stepfun-step-plan-cn')
  expect(get('details').querySelector('dd')?.textContent).toBe(STEP)
  expect(get('key').value).toBe('')
  expect(f.host).not.toHaveBeenCalled();expect(f.set).not.toHaveBeenCalled();expect(f.mutate).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled()
})

it('carries an unlisted HTTPS port and path into a DSH-only save',async()=>{
  const f=await start()
  await fromSearch(CUSTOM)
  expect(get('custom-url').value).toBe(CUSTOM)
  expect(get('detected')).toBeNull()
  await fill('name','Lab account');await fill('custom-api','openai-responses');await fill('custom-model','vendor/My-Model:pro')
  await fill('key','lab-fixture');await click('submit')
  expect(f.providers['custom-1']).toMatchObject({baseURL:CUSTOM,api:'openai-responses',models:[{id:'vendor/My-Model:pro'}]})
  expect(f.set).toHaveBeenCalledExactlyOnceWith('CUSTOM_1_API_KEY','lab-fixture')
  expect(get('status').textContent).toMatch(/未发送对话.*未加入 Smart Flash 选路/)
  expect(f.host).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled()
})

it('never copies malformed, private, query-bearing or credential-bearing input',async()=>{
  const f=await start()
  for(const value of ['http://lab.example/v1','https:/lab.example/v1','https://127.0.0.1/v1',
    'https://lab.example/v1?foo=1','https://lab.example/v1#route',
    'https://demo:fixture@lab.example/v1','https://lab.example/v1%3Fkey=fixture',
    'https://lab.example/api-key/fixture','sk-sp-fixture-only',
    ...['token/','key/','secret/','auth/','api-token/','token//','token/./'].map(prefix=>
      'https://lab.example/'+prefix+'0123456789abcdef'.repeat(2)+'/v1'),
    'https://lab.example/%74oken%2F'+'b'.repeat(32)+'/v1']){
    await fromSearch(value)
    expect(get('custom-url').value,value).toBe('')
    expect(get('name').value,value).toBe('')
    expect(get('key').value,value).toBe('')
    await click('mode-new')
  }
  expect(f.host).not.toHaveBeenCalled();expect(f.set).not.toHaveBeenCalled();expect(f.mutate).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled()
})

it('copies normal names and keeps a hand-edited draft without the previous key',async()=>{
  const f=await start()
  await fromSearch('Lab service')
  expect(get('name').value).toBe('Lab service')
  expect(get('custom-url').value).toBe('')
  await fill('custom-url',CUSTOM);await fill('custom-api','anthropic-messages');await fill('custom-model','My-Model')
  await fill('key','old-fixture');await click('mode-new');await fromSearch(STEP)
  expect(get('name').value).toBe('Lab service')
  expect(get('custom-url').value).toBe(CUSTOM)
  expect(get('custom-api').value).toBe('anthropic-messages')
  expect(get('custom-model').value).toBe('My-Model')
  expect(get('key').value).toBe('')
  expect(f.host).not.toHaveBeenCalled();expect(f.set).not.toHaveBeenCalled();expect(f.mutate).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled()
})
