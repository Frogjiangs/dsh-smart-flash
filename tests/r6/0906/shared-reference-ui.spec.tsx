// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {expect,it,vi} from 'vitest'
import {GO_CHAT_URL,GO_FLASH_MODEL,discoverChannels} from '../../../subscription/channels.ts'
import {Dock} from '../../../subscription/client.tsx'
import {asLiveView} from '../../../subscription/client-live.tsx'
import {served} from '../subscription-ui/served.ts'
import {fakeDirectory,makeView} from '../subscription-ui/fixture.tsx'
import {SavedAccounts} from '../../../subscription/client-account-saved.tsx'
import {DiscoveredChannels} from '../../../subscription/client-channels.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const name='also-go',key='DEMO_SHARED_REF'
const profile={api:'openai-completions',apiKeyEnv:key,baseURL:GO_CHAT_URL,models:[{id:GO_FLASH_MODEL}]}
const providers={[name]:profile,'opencode-go':structuredClone(profile)}
function discover(enabled:boolean){
  const boundProviders=new Map([['opencode-go',{route:'go',enabled}]])
  return discoverChannels(providers,undefined,{boundProviders}).find(d=>d.providerId===name)!
}

for(const lang of ['zh','en'] as const)it(lang+' · explains a duplicate in both account lists and restores the action when the other line is off',async()=>{
  setLocale(lang)
  const box=document.createElement('div')
  document.body.append(box)
  const root=createRoot(box),host=vi.fn(),save=vi.fn()
  const api={host,remotes:{credentials:{describe:async()=>({ok:true,value:{[key]:{configured:true}}})}}}
  const issue=lang==='zh'?/密钥.*停用|停用.*密钥/:/key.*(turn off|disable)|(?:turn off|disable).*key/i
  try{
    for(const enabled of [true,false]){
      const item=discover(enabled)
      await act(async()=>root.render(<SavedAccounts rows={[{item,source:{profile,route:name,displayName:'Demo'}}]}
        api={api as never} picked={name} onSelect={()=>{}} onBusy={()=>{}} onChanged={()=>{}} onClose={()=>{}} busy={false} readOnly={false}/>))
      const offer=box.querySelector<HTMLButtonElement>('[data-sfl="acc-reuse"]')
      expect(!!offer&&!offer.disabled).toBe(!enabled)
      if(enabled)expect(box.textContent).toMatch(issue)
      expect(box.textContent).not.toContain(key)
      await act(async()=>root.render(<DiscoveredChannels items={[item]} locked={false} unbound={undefined}
        removals={new Map()} saves={{of:()=>undefined,save} as never}/>))
      const join=box.querySelector<HTMLButtonElement>('[data-sfl="add-provider"],[data-sfl="join-provider"]')
      expect(!!join&&!join.disabled).toBe(!enabled)
      if(enabled)expect(box.textContent).toMatch(issue)
      expect(box.textContent).not.toContain(key)
      if(lang==='en')expect(box.textContent).not.toMatch(/\p{Script=Han}/u)
    }
    expect(host).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  }finally{act(()=>root.unmount());box.remove();resetLocaleForTests()}
})

for(const lang of ['zh','en'] as const)it(lang+' · Manage identifies a shared limit and keeps both switches',async()=>{
  setLocale(lang)
  vi.useFakeTimers()
  const host=document.createElement('div'),root=createRoot(host)
  document.body.append(host)
  const current=served(makeView())
  const go=current.groups.find(g=>g.route==='go')!
  const ep=current.endpointPlan.endpoints.find(e=>e.group===go.id)!
  const id='second-go',group='second-go-group'
  current.endpointPlan.groups.push({...current.endpointPlan.groups.find(g=>g.id===go.id)!,id:group,label:'Work'})
  current.endpointPlan.endpoints.push({...ep,id,group,label:'Work',providerRef:name})
  current.endpoints.push({...current.endpoints.find(e=>e.id===ep.id)!,id,group,label:'Work',providerRef:name})
  try{for(const shared of [false,true]){
    current.groups=current.groups.filter(g=>g.id!==group)
    if(shared){go.capacityGroup=go.id;go.capacityLimit=3}
    current.groups.push({...go,id:group,label:'Work'})
    const channel=async()=>asLiveView(current)
    const press=async(selector:string)=>{
      await act(async()=>{document.querySelector<HTMLElement>(selector)!.click()})
      await act(async()=>vi.advanceTimersByTimeAsync(4))
    }
    try{
      await act(async()=>root.render(<Dock id="refs" channel={channel as never} directory={fakeDirectory(true)} readOnly={false}/>))
      await act(async()=>vi.advanceTimersByTimeAsync(4))
      await press('[data-sfl="trigger"]')
      await press('[data-sfl="endpoints"]')
      const note=document.querySelector('[data-sfl="shared-key-limit"]')
      if(shared)expect(note?.textContent).toMatch(lang==='zh'?/共用.*余量.*并发.*3/:/share a key.*Quota.*limit.*3/)
      else expect(note).toBeNull()
      for(const i of [id,ep.id])expect(document.querySelector('[data-sfl-endpoint="'+i+'"] button[role="switch"]')).toBeTruthy()
    }finally{await act(async()=>root.render(null))}
  }}finally{act(()=>root.unmount());host.remove();resetLocaleForTests();vi.useRealTimers()}
})

for(const lang of ['zh','en'] as const)it(lang+' · explains an additional model and the shared quota before either link action',async()=>{
  setLocale(lang)
  const box=document.createElement('div'),root=createRoot(box)
  const api={host:vi.fn(),remotes:{credentials:{describe:async()=>({ok:true,value:{[key]:{configured:true}}})}}}
  const item={...discover(false),sharedCredential:true}
  const notice=()=>box.querySelector('[data-sfl="shared-models"]')?.textContent
  const expected=lang==='zh'?/型号.*共用.*额度.*并发/:/models.*shares.*quota.*limit/i
  try{
    await act(async()=>root.render(<SavedAccounts rows={[{item,source:{profile,route:name,displayName:'Demo'}}]}
      api={api as never} picked={name} onSelect={()=>{}} onBusy={()=>{}} onChanged={()=>{}} onClose={()=>{}} busy={false} readOnly={false}/>))
    expect(notice()).toMatch(expected)
    expect(box.textContent).not.toContain(key)
    await act(async()=>root.render(<DiscoveredChannels items={[item]} locked={false} unbound={undefined}
      removals={new Map()} saves={{of:()=>undefined,save:vi.fn()} as never}/>))
    expect(notice()).toMatch(expected)
    expect(api.host).not.toHaveBeenCalled()
  }finally{act(()=>root.unmount());resetLocaleForTests()}
})
