// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {createChannelRegistry,discoverChannels} from '../../../subscription/channels.ts'
import {Lines} from '../../../subscription/lines.ts'
import {maxOutputCapOf} from '../../../subscription/profiles/builtin.ts'
import {choose} from '../../../subscription/choose.ts'
import {Dock} from '../../../subscription/client.tsx'
import {asLiveView} from '../../../subscription/client-live.tsx'
import {nextQuotaNote,quotaLines} from '../../../subscription/client-quota.ts'
import {fakeDirectory} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'
import {allowanceEstimate} from '../../../subscription/receipt-allowance.ts'
import {SavedAccounts} from '../../../subscription/client-account-saved.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {MemoryStore,plan,signal,useClock} from '../routing/harness.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const cc='https://api.commandcode.ai/provider/v1', cmd='deepseek/deepseek-v4.1-flash'
const syn='https://api.synthetic.new/openai/v1', synModel='hf:deepseek-ai/DeepSeek-V4.1-Flash-1214'
const at=Date.parse('2026-12-30T02:00:00Z')
const routers:Lines[]=[]
beforeEach(()=>{useClock();vi.setSystemTime(at);setLocale('en')})
afterEach(()=>{for(const router of routers.splice(0))router.dispose();resetLocaleForTests();vi.useRealTimers()})

function custom(provider:string,baseURL=cc,model=cmd){
  const profile={baseURL,api:'openai-completions',apiKeyEnv:'SAMPLE_ENV',models:[{id:model}]}
  const rows={[provider]:profile}
  const item=discoverChannels(rows,createChannelRegistry(()=>rows,()=>[]))[0]!
  const route=item.route!
  expect(route).toBeTruthy()
  const registry=createChannelRegistry(()=>rows,()=>[{route,providerRef:provider,baseURL}])
  const store=new MemoryStore(plan([{id:'sub',route,limit:2}],[{id:'custom',group:'sub',route,providerRef:provider,limit:2}]))
  const target=()=>({route,provider,baseURL,model})
  const lines=new Lines({registry,store,target,check:async()=>({...target(),eligible:true,account:'fixture',checkedAt:Date.now()})})
  routers.push(lines)
  return {lines,item,route,profile}
}
async function chat(provider:string,baseURL:string){
  const {lines,route}=custom(provider,baseURL)
  await lines.refresh(signal())
  const seat=await lines.acquire('chat',signal(),undefined,undefined,{until:Date.now()})
  expect(seat.admit()).toBe(true)
  seat.finish({state:'ok',usage:{inputTokens:125,outputTokens:25,totalTokens:150}})
  const r=lines.view('chat').receipts[0]!
  expect(r).toMatchObject({route,model:cmd,provider,state:'ok'})
  expect(JSON.stringify(r)).not.toMatch(/https:|SAMPLE_ENV/)
  return r
}
it('sets the output budget from the recognized service even when two custom names collide',()=>{
  const ccAlias=custom('synthetic',cc,cmd),synAlias=custom('command-code',syn,synModel)
  for(const {route,lines} of [ccAlias,synAlias]){
    const ch=lines.view('chat').channels.find(c=>c.id===route)!
    const expected=route==='synthetic'?undefined:65_536
    expect(maxOutputCapOf(route,ch.quota)).toBe(expected)
    expect(maxOutputCapOf(route,route==='synthetic'?cc:syn)).toBe(expected)
  }
})
it('does not infer peak times from a Synthetic account named command-code',async()=>{
  const {lines,route}=custom('command-code',syn,synModel)
  await lines.refresh(signal())
  const view=lines.view('chat'),channel=view.channels.find(c=>c.id===route)!
  expect(channel.guideId).toBe('synthetic')
  expect(channel.peakMultiplier).toBeUndefined()
  const home=quotaLines(asLiveView(served(view)),at).find(l=>l.route===route)!
  expect(home.accounts.length).toBeGreaterThan(0)
  expect(home.peak).toBeFalsy()
  expect(home.planWindow).toBeUndefined()
  expect(nextQuotaNote(home,at)).toBeUndefined()
})
it('shows the window of the verified service even if the user chose a different name',async()=>{
  const {lines,route}=custom('synthetic',cc,cmd)
  await lines.refresh(signal())
  const view=asLiveView(served(lines.view('chat')))
  const line=()=>quotaLines(view,at).find(l=>l.route===route)!
  expect(line().planWindow?.guide).toBe('command-code')
  expect(nextQuotaNote(line(),at)).toMatch(/2× plan quota/)
  view.channels.find(c=>c.id===route)!.guideId=''
  expect(line().planWindow).toBeUndefined()
  expect(nextQuotaNote(line(),at)??'').not.toContain('2×')
})
it('uses the upstream pricing policy for new background requests regardless of the account label',()=>{
  const row=(id:string,groupAt:number,quota:'synthetic'|'ollama'|'command-code')=>({
    id,group:id,route:id,quota,groupAt,paid:false,on:true,at:{provider:id,model:cmd},busy:0,limit:3,
    restUntil:0,strikes:0,reading:false,sees:false,window:128000,
  })
  const pick=(quota:'synthetic'|'command-code')=>{
    const r=choose({rank:2,aux:true,primary:false,compare:false,pay:'never',image:false,reads:false,exclude:new Set(),
      avoid:new Set(),pick:'auto',since:at,asked:at,limit:{seat:at,quota:0,undated:false}},
      [row('command-code',0,quota),row('ollama',1,'ollama')],
      {mode:'balance',order:['command-code','ollama'],counts:{},weights:{},attendedMs:0},at)
    return r.kind==='take'?r.line.id:'no seat'
  }
  expect(pick('command-code')).toBe('ollama')
  expect(pick('synthetic')).toBe('command-code')
})
it('does not quote an unlinked custom row whose name happens to be a catalog id',async()=>{
  const {lines,route}=custom('command-code')
  const view=lines.view('chat'),box=document.createElement('div'),root=createRoot(box)
  view.channels=view.channels.filter(c=>c.id!==route)
  for(const ep of view.endpointPlan.endpoints)if(ep.route===route)ep.enabled=false
  for(const ep of view.endpoints)if(ep.route===route){ep.enabled=false;ep.state='disabled'}
  const channel=async()=>asLiveView(served(view))
  document.body.append(box)
  const press=async(selector:string)=>{
    await act(async()=>{document.querySelector<HTMLElement>(selector)!.click()})
    await act(async()=>vi.advanceTimersByTimeAsync(4))
  }
  try{
    await act(async()=>root.render(<Dock id="terms" channel={channel as never} directory={fakeDirectory(true)} readOnly={false}/>))
    await act(async()=>vi.advanceTimersByTimeAsync(4))
    await press('[data-sfl="trigger"]')
    await press('[data-sfl="endpoints"]')
    const parent=document.querySelector('[data-sfl-parent="command-code"]')
    expect(parent).toBeTruthy()
    expect(parent?.querySelector('[data-sfl="plan-details"]')).toBeNull()
  }finally{act(()=>root.unmount());box.remove()}
})
it('keeps the original plan on a receipt even if its custom route has a user label',async()=>{
  const original=await chat('command-code',cc)
  const renamed=await chat('my-cmd',cc)
  expect(renamed.route).toBe('my-cmd')
  expect(allowanceEstimate(original,'en')?.summary).toContain('×2')
  expect(allowanceEstimate(renamed,'en')).toEqual(allowanceEstimate(original,'en'))
})
it('does not infer the price sheet from the name of a different endpoint',async()=>{
  const unlisted=await chat('command-code','https://api.commandcode.ai/other/v1')
  expect(allowanceEstimate(unlisted,'en')).toBeUndefined()
})
it.each([['my-cmd',cc,cmd,'command-code'],['my-synthetic',syn,synModel,'synthetic']] as const)(
  'carries a known plan to the saved account and Manage without changing the route for %s',async(provider,url,model,id)=>{
    const {lines,item,profile,route}=custom(provider,url,model)
    const channel=lines.view('chat').channels.find(c=>c.id===route)
    expect(channel).toMatchObject({id:route,guideId:id})
    expect(item).toMatchObject({providerId:provider,route,guideId:id})
    const box=document.createElement('div'),root=createRoot(box)
    const api={host:vi.fn(),remotes:{credentials:{describe:async()=>({ok:true,value:{SAMPLE_ENV:{configured:true}}})}}}
    try{
      await act(async()=>root.render(<SavedAccounts rows={[{item,source:{profile,route:provider,displayName:'Example'}}]}
        api={api as never} picked={provider} onSelect={()=>{}} onBusy={()=>{}} onChanged={()=>{}} onClose={()=>{}} busy={false} readOnly={false}/>))
      const details=box.querySelector<HTMLDetailsElement>('[data-sfl="plan-details"]')
      expect(details).toBeTruthy()
      act(()=>{details!.open=true;details!.dispatchEvent(new Event('toggle'))})
      expect(box.textContent).toMatch(id==='command-code'?/GOAT/:/Synthetic|subscription price/i)
      expect(api.host).not.toHaveBeenCalled()
    }finally{act(()=>root.unmount())}
  })
