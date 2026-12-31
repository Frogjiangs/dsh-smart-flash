// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {discoverChannels,GO_CHAT_URL,GO_FLASH_MODEL,type StoredProviderProfile} from '../../../subscription/channels.ts'
import type {LiveCompaction} from '../../../subscription/contracts.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
beforeEach(()=>{el=document.createElement('div');document.body.append(el);root=createRoot(el)})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests()})
const get=(id:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+id+'"]')
const press=async(id:string)=>act(async()=>get(id)!.click())
const before=()=>get('window-impact')?.textContent??''
const after=()=>get('window-changed')?.textContent??''
const setValue=async(id:string,value:string)=>act(async()=>{
  const input=get(id)!,select=input instanceof HTMLSelectElement
  Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value')!.set!.call(input,value)
  input.dispatchEvent(new Event(select?'change':'input',{bubbles:true}))
})
const room=(declaredWindow:number,preset:LiveCompaction['preset']='full'):LiveCompaction=>({
  preset,lineWindow:1_000_000,declaredWindow,triggerTokens:Math.min(Math.floor(declaredWindow*.9),declaredWindow-32_768),
})
async function open({size=200_000,existing=true,model,old=room(1_000_000),reported=room(200_000),different=false}:{
  size?:unknown;existing?:boolean;model?:string;old?:LiveCompaction;reported?:LiveCompaction|null;different?:boolean
}={}){
  const id='work-go',ref='WORK_FIXTURE',name='Work'
  const profile={displayName:name,apiKeyEnv:ref,baseURL:GO_CHAT_URL,api:'openai-completions',
    models:[{id:GO_FLASH_MODEL,...size!==null?{contextWindow:size}:{}},{id:'glm-5.3',contextWindow:300_000}]}
  const providers:Record<string,StoredProviderProfile>=existing?{[id]:profile}:{},discovered=discoverChannels(providers)
  const view={discovered,compaction:old,...model?{model:{id:model,name:model}}:{}}
  const request=vi.fn(async(command:unknown)=>{
    const c=command as {kind:string;change?:{addProvider?:string}}
    if(c.kind!=='changePlan')return {}
    return {linkedAccount:{id:'go-2',generation:3},editEpochs:{'go-2':3},compaction:reported??undefined,
      model:different?{id:'other',name:'other'}:view.model,
      endpointPlan:{revision:2,endpoints:c.change?.addProvider?[{id:'go-2',group:'go-2',providerRef:id,enabled:true,route:'go'}]:[]}}
  })
  const api:AccountsApi={host:request,remotes:{
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),mutate:vi.fn()},
    credentials:{describe:async()=>({ok:true,value:{[ref]:{configured:true}}}),set:vi.fn(),unset:vi.fn()},
    llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:name,settingsNs:'llm-pi-ai'}))})},
  }}
  await act(async()=>root.render(<AddAccountDialog subscriptions api={api} view={view} onClose={()=>{}}/>))
  return {request,api}
}
for(const lang of ['zh','en'] as const){
  const en=lang==='en'
  it(lang+' · shows how a smaller saved profile changes existing conversations before linking and after the reply',async()=>{
    setLocale(lang)
    const {request,api}=await open()
    expect(get('reuse')?.disabled).toBe(false)
    expect(before()).toMatch(/1,000,000|100 ?万/)
    expect(before()).toMatch(/200,000|20 ?万/)
    expect(before()).toMatch(en?/same model/i:/同一型号|同型号/)
    expect(before()).toMatch(en?/earlier|sooner/i:/提前|更早/)
    expect(before()).toMatch(en?/cannot restore|won.t restore/i:/无法还原|不会还原|不能还原/)
    expect(before()).not.toContain('WORK_FIXTURE')
    expect(request).not.toHaveBeenCalled()
    await press('reuse')
    expect(after()).toMatch(/200,000|20 ?万/)
    expect(before()).toBe('')
    expect(api.remotes.settings.mutate).not.toHaveBeenCalled()
    expect(api.remotes.credentials.set).not.toHaveBeenCalled()
    await press('unlink')
    expect(after()).toBe('')
    expect(get('status')?.textContent).toMatch(en?/unlinked/i:/撤销/)
  })
  it(lang+' · a recommended Synthetic account warns before the first key is saved and switching providers clears the warning',async()=>{
    setLocale(lang)
    const {api}=await open({existing:false})
    await setValue('provider','synthetic')
    expect(before()).toMatch(/524,288|52\.4 ?万/)
    await setValue('provider','go')
    expect(before()).toBe('')
    expect(api.remotes.settings.mutate).not.toHaveBeenCalled()
    expect(api.remotes.credentials.set).not.toHaveBeenCalled()
  })
}
it.each([64_000,null,0,NaN,'200000',1_000_000,1_200_000])('does not warn for ignored or non-reducing size %s',async size=>{
  await open({size})
  expect(get('reuse')?.disabled).toBe(false)
  expect(before()).toBe('')
})
it.each(['zh','en'] as const)('explains when the chosen DSH model cannot serve a subscription chat (%s)',async lang=>{
  setLocale(lang)
  const {api}=await open({size:64_000})
  const note=get('window-minimum')!.textContent
  expect(note).toMatch(lang==='en'?/64,000.*128,000/:/6\.4 万.*12\.8 万/)
  expect(el.textContent).not.toMatch(/Smart Flash can select this account|可以在 DSH 和已连接的工具中选择/)
  await press('reuse')
  expect(get('status')?.textContent).toMatch(lang==='en'?/128,000/:/12\.8 万/)
  expect(get('status')?.dataset.tone).toBe('warn')
  expect(get('unlink')?.disabled).toBe(false)
  expect(before()).toBe('')
  expect(api.remotes.settings.mutate).not.toHaveBeenCalled()
  expect(api.remotes.credentials.set).not.toHaveBeenCalled()
})
it('does not attach an old window warning if the current model changed during setup',async()=>{
  await open({size:64_000,different:true})
  await press('reuse')
  expect(get('status')?.textContent).not.toMatch(/128,000|12\.8 万/)
})
it('applies the minimum separately to each actual model',async()=>{
  await open({size:64_000,model:'glm-5.3'})
  expect(get('window-minimum')).toBeNull()
  expect(before()).toMatch(/300,000|30 ?万/)
})
it('the active preset already caps the current window',async()=>{
  await open({size:524_288,old:room(256_000,'compact')})
  expect(before()).toBe('')
})
it('uses the current alternate model instead of Flash and reports the actual window returned by the host',async()=>{
  await open({model:'glm-5.3',reported:room(262_144)})
  expect(before()).toMatch(/300,000|30 ?万/)
  expect(before()).not.toMatch(/200,000|20 ?万/)
  await press('reuse')
  expect(after()).toMatch(/262,144|26\.2 ?万/)
  expect(after()).not.toMatch(/300,000|30 ?万/)
})
it('does not claim that a different model has shrunk',async()=>{
  await open({model:'step-5',different:true})
  expect(before()).toBe('')
  await press('reuse')
  expect(after()).toBe('')
})
it('does not report a prediction as the new size when the host omitted the reading',async()=>{
  await open({reported:null})
  await press('reuse')
  expect(after()).toBe('')
})
