// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {CATALOG_SUBSCRIPTION_PLANS as plans} from '../../../subscription/profiles/builtin.ts'
import {getCatalogProfile} from '../../../subscription/profiles/catalog-0615.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-30T03:00:00Z'))
  el=document.createElement('div');document.body.append(el);root=createRoot(el)
})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests();vi.restoreAllMocks()})
const get=(id:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+id+'"]')!
const click=async(id:string)=>act(async()=>get(id).click())
async function fill(id:string,value:string){
  const field=get(id)
  await act(async()=>{
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field,value)
    field.dispatchEvent(new Event(field.tagName==='SELECT'?'change':'input',{bubbles:true}))
  })
}
async function open(lang:'zh'|'en'='zh'){
  setLocale(lang)
  const providers:Record<string,unknown>={}
  const host=vi.fn(async()=>({verified:true}))
  const set=vi.fn(async()=>({ok:true as const,value:null}))
  const api:AccountsApi={host,remotes:{
    llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
    settings:{
      describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:2,value:{providers:structuredClone(providers)}}]}}),
      mutate:async(_ns,ops)=>{
        for(const op of ops as {path:string[];value:unknown}[])providers[op.path[1]!]=op.value
        return {ok:true,value:{}}
      },
    },credentials:{set},
  }}
  await act(async()=>root.render(<AddAccountDialog api={api} subscriptions onClose={()=>{}}/>))
  return {host,set,providers}
}

for(const lang of ['zh','en'] as const){
  it.each(plans)(lang+' · brings only a chosen $provider preset to a clean custom form',async plan=>{
    const f=await open(lang)
    if(!plan.joinable)await fill('search',getCatalogProfile(plan.route)!.shortName)
    await fill('provider',plan.provider)
    await fill('key','draft')
    await click('mode-custom')
    expect(get('name').value).toBeTruthy()
    expect(get('custom-url').value).toBe(plan.baseURL)
    expect(get('custom-model').value).toBe(plan.model)
    expect(get('custom-api').value).toBe(plan.api)
    expect(get('key').value).toBe('')
    if(get('custom-keep')){
      expect(get('key').disabled).toBe(true)
      await click('custom-keep')
    }
    expect(get('key').disabled,get('custom-error')?.textContent??plan.provider).toBe(false)
    await click('mode-new')
    expect(get('provider').value).toBe(plan.provider)
    expect(get('key').value).toBe('')
    expect(f.set).not.toHaveBeenCalled()
    expect(f.host).not.toHaveBeenCalled()
  })
  it(lang+' · gives an unmatched service a way forward and never overwrites an edited draft',async()=>{
    const f=await open(lang)
    await fill('search','New provider')
    expect(get('search-empty').textContent).toMatch(lang==='zh'?/自定义/:/custom/i)
    await click('search-custom')
    expect(get('name').value).toBe('New provider')
    expect(get('custom-url').value).toBe('')
    await fill('custom-url','https://lab.example:9443/private/v1')
    await fill('custom-api','anthropic-messages')
    await fill('custom-model','vendor/My-Model')
    await fill('key','draft')
    await click('mode-new')
    await fill('search','zenmux')
    await click('mode-custom')
    expect(get('custom-url').value).toBe('https://lab.example:9443/private/v1')
    expect(get('custom-api').value).toBe('anthropic-messages')
    expect(get('custom-model').value).toBe('vendor/My-Model')
    expect(get('key').value).toBe('')
    expect(f.set).not.toHaveBeenCalled()
  })
}

it('starts blank for direct custom entry and never copies a key-like search word into a name',async()=>{
  await open()
  await click('mode-custom')
  expect(get('custom-url').value).toBe('')
  await click('mode-new')
  await fill('search','sk-EXAMPLE-00000000000')
  await click('search-custom')
  expect(get('name').value).toBe('')
  expect(get('key').value).toBe('')
})
it('a fresh selection replaces only the previous suggestion and cannot reuse a shared-plan confirmation',async()=>{
  await open()
  await fill('provider','ollama-cloud');await click('mode-custom')
  expect(get('custom-url').value).toBe('https://ollama.com/v1')
  await click('mode-new');await fill('provider','qwen-token-plan-individual-cn')
  await click('mode-custom')
  expect(get('custom-keep').getAttribute('aria-pressed')).toBe('false')
  expect(get('key').disabled).toBe(true)
})
it.each([
  ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1','qwen-token-plan-individual','sk-sp-example0001'],
  ['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1','qwen-token-plan-individual-cn','sk-sp-example0002'],
  ['https://api.synthetic.new/openai/v1','synthetic','example-synthetic'],
])('shows and saves the matched endpoint %s and forgets it when the user picks a different plan',async(url,provider,key)=>{
  const f=await open()
  await click('mode-custom');await fill('custom-url',url)
  await click('use-preset')
  expect(get('provider').value).toBe(provider)
  expect(get('details').querySelector('dd')?.textContent).toBe(url)
  expect(get('key').value).toBe('')
  await fill('provider','ollama-cloud')
  expect(get('details').querySelector('dd')?.textContent).toBe('https://ollama.com/v1')
  await fill('provider',provider)
  expect(get('details').querySelector('dd')?.textContent).toBe(plans.find(p=>p.provider===provider)!.baseURL)
  await click('mode-custom')
  expect(get('custom-url').value).toBe(url)
  await click('use-preset')
  await fill('key',key)
  await click('submit')
  expect(f.providers[provider]).toMatchObject({baseURL:url})
  expect(f.set).toHaveBeenCalledTimes(1)
})
it('shows the replacement endpoint before switching a metered URL and never turns it into a subscription URL by accident',async()=>{
  await open()
  await click('mode-custom')
  await fill('custom-url','https://api.stepfun.com/v1')
  expect(get('detected').textContent).toContain('https://api.stepfun.com/step_plan/v1')
  await click('use-preset')
  expect(get('details').querySelector('dd')?.textContent).toBe('https://api.stepfun.com/step_plan/v1')
  await click('mode-custom')
  expect(get('custom-url').value).toBe('https://api.stepfun.com/v1')
})
