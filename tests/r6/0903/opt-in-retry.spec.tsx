// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {expect,it,vi} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {runAccountCommand,type BindAccount} from '../../../subscription/accounts.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const route='synthetic',id='synthetic-1'
const addition={id,generation:1,keyStamp:'first-key',observed:'original-line'}
const linkedAccount={id,generation:addition.generation}
const endpoint={id,route,group:'synthetic-g1',limit:1,label:'Work',enabled:true,providerRef:route}
const group={id:endpoint.group,label:'Work',route,limit:1}
const cmd:BindAccount={kind:'bindAccount',route,ref:route,label:'Work',source:route,share:false,expectedEndpoint:id}

it.each(['off','removed','replaced'])('verification after a rejected key respects a link that was %s',async state=>{
  const endpoints=state==='removed'?[]:[{...endpoint,enabled:state!=='off',id:state==='replaced'?'other':id}]
  const save=vi.fn(),verify=vi.fn()
  await expect(runAccountCommand(cmd,{read:()=>({revision:1,endpoints,groups:[group]}),save,verify,check:vi.fn()})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
  expect(save).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
})

it.each(['refused key','interrupted verification'])('adds an opt-in route only once after %s',async situation=>{
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
  const providers:Record<string,unknown>={}
  let joins=0,checks=0,keys=0
  const api:AccountsApi={
    remotes:{
      llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),
        mutate:async(_ns,ops)=>{providers[route]=(ops[0] as {value:unknown}).value;return {ok:true,value:null}},
      },
      credentials:{set:async()=>{keys++;return {ok:true,value:null}}},
    },
    host:async c=>{
      const command=c as BindAccount|{kind:'changePlan'}|{kind:'accountCatalog';inspectAddition?:true}
      if(command.kind==='accountCatalog')return command.inspectAddition?{addition}:{models:null}
      if(command.kind==='changePlan'){
        if(++joins>1)throw Error('ACCOUNT_ALREADY_BOUND')
        return {linkedAccount,endpointPlan:{groups:[group],endpoints:[endpoint]}}
      }
      if(!checks++){
        if(situation==='interrupted verification')throw Error('TIMEOUT')
        return {endpointId:id,verified:false,reason:'SERVICE_HTTP_401',addition}
      }
      if(command.expectedEndpoint!==id)throw Error('ACCOUNT_LINK_CHANGED')
      return {endpointId:id,verified:true}
    },
  }
  try{
    await act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
    input('key').value='temporary-fixture'
    await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
    expect(input('key').value).toBe('')
    input('key').value='first-fixture'
    await act(async()=>input('submit').click())
    const bad=situation==='refused key'
    if(bad)input('key').value='second-fixture'
    await act(async()=>input(bad?'retry-key':'retry-flash').click())
    expect(joins).toBe(1)
    expect(checks).toBe(2)
    expect(keys).toBe(bad?2:1)
    expect(input('done')).toBeTruthy()
    expect(input('key').value).toBe('')
  }finally{act(()=>root.unmount());el.remove()}
})

it.each(['off','removed'])('will not restore a second account after a lost reply and a later %s',async state=>{
  const save=vi.fn(),verify=vi.fn()
  const {expectedEndpoint,...prior}=cmd
  const retry={...prior,preserveDisabled:true as const}
  const endpoints=state==='removed'?[]:[{...endpoint,enabled:false}]
  await expect(runAccountCommand(retry,{read:()=>({revision:1,endpoints,groups:[group]}),save,check:vi.fn(),verify})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
  expect(save).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
})

it('a previously refused second binding cannot turn on a link now disabled elsewhere',async()=>{
  const save=vi.fn(),check=vi.fn(),verify=vi.fn()
  const {expectedEndpoint,...prior}=cmd
  const endpoints=[{...endpoint,enabled:false,providerRef:'work-2'}]
  await expect(runAccountCommand({...prior,ref:'work-2'},{read:()=>({revision:1,endpoints,groups:[group]}),save,check,verify})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
  for(const call of [save,check,verify])expect(call).not.toHaveBeenCalled()
})

it.each(['kept','removed','not sent'])('an interrupted opt-in respects a first account that was %s',async situation=>{
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
  const providers:Record<string,unknown>={}
  let joins=0,checks=0,keys=0
  let endpoints:typeof endpoint[]=[]
  const api:AccountsApi={
    remotes:{
      llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),
        mutate:async(_ns,ops)=>{providers[route]=(ops[0] as {value:unknown}).value;return {ok:true,value:null}},
      },
      credentials:{set:async()=>{keys++;return {ok:true,value:null}}},
    },
    host:async c=>{
      const command=c as BindAccount|{kind:'changePlan'|'accountCatalog'}
      if(command.kind==='accountCatalog')return {models:null}
      if(command.kind==='changePlan'){
        if(++joins===1&&situation==='not sent')throw Error('NO_OPEN_SESSION')
        endpoints=[endpoint]
        if(joins===1)throw Error('TIMEOUT')
        return {endpointPlan:{groups:[group],endpoints}}
      }
      return runAccountCommand(command as BindAccount,{
        read:()=>({revision:1,endpoints,groups:[group]}),save:()=>{throw Error('unexpected save')},check:()=>{},
        verify:async()=>{checks++;return {eligible:true}},
      })
    },
  }
  const open=()=>act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
  try{
    await open()
    await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
    input('key').value='first-fixture'
    await act(async()=>input('submit').click())
    expect(input('retry-flash')).toBeTruthy()
    await act(async()=>root.render(null))
    if(situation==='removed')endpoints=[]
    await open()
    await act(async()=>input('retry-flash').click())
    expect(input('done')).toBeTruthy()
    expect(joins).toBe(situation==='not sent'?2:1)
    expect(keys).toBe(1)
    if(situation==='removed'){
      expect(endpoints).toEqual([])
      expect(input('status').textContent).toMatch(/关闭或更改|turned off or changed/)
      expect(checks).toBe(0)
      await act(async()=>root.render(null))
      await open()
      expect(input('retry-flash')).toBeNull()
    }else expect(checks).toBe(1)
  }finally{act(()=>root.unmount());el.remove()}
})

it.each(['same','replaced','no-marker','undo','inline'] as const)(
  'a lost opt-in reply can prove which key failed without granting authority to remove the line (%s)',async mode=>{
    const el=document.createElement('div'),root=createRoot(el)
    document.body.append(el)
    const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
    const providers:Record<string,unknown>={}
    let linked=false,keys=0,joins=0,swapped=false
    const api:AccountsApi={
      remotes:{
        llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:'Synthetic',settingsNs:'llm-pi-ai'}))})},
        settings:{
          describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:4,value:{providers}}]}}),
          mutate:async(_ns,ops)=>{
            providers[route]=(ops[0] as {value:unknown}).value
            return {ok:true,value:null}
          },
        },
        credentials:{
          describe:async refs=>({ok:true,value:Object.fromEntries(refs.map(r=>[r,{configured:keys>0}]))}),
          set:async()=>{keys++;return {ok:true,value:null}},
        },
      },
      host:async raw=>{
        const c=raw as {kind:string;change?:{addProvider?:string};inspectAddition?:boolean}
        if(c.kind==='changePlan'){
          joins++;linked=!!c.change?.addProvider
          throw Error('TIMEOUT')
        }
        const snapshot=mode==='no-marker'?{}:{addition:swapped?{...addition,keyStamp:'other-write'}:addition}
        if(c.kind==='accountCatalog')return c.inspectAddition?snapshot:{taken:linked?[route]:[],models:null}
        return keys>1?{endpointId:id,verified:true}:{endpointId:id,verified:false,reason:'SERVICE_HTTP_401',...snapshot,created:false}
      },
    }
    const open=()=>act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
    try{
      await open()
      await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
      input('key').value='bad-fixture'
      await act(async()=>input('submit').click())
      expect(input('retry-key')).toBeTruthy()
      if(mode==='undo')await act(async()=>input('discard').click())
      else{
        if(mode!=='inline'){
          await act(async()=>root.render(null))
          swapped=mode==='replaced'
          await open()
          expect(input('correction')).toBeTruthy()
        }
        input('key').value='correct-fixture'
        await act(async()=>input(mode==='inline'?'retry-key':'submit').click())
      }
      expect(joins).toBe(1)
      expect(linked).toBe(true)
      expect(keys).toBe(mode==='same'||mode==='inline'?2:1)
      expect(input('done')).toBeTruthy()
      if(keys===1)expect(input('status').textContent).toMatch(/没有更改|无法确认|not changed|could not be confirmed/)
    }finally{act(()=>root.unmount());el.remove()}
  })

it.each([true,false])('sends a JSON-safe inspection when the key marker has expired (linked=%s)',async linked=>{
  const result=await runAccountCommand({kind:'accountCatalog',provider:route,inspectAddition:true},{
    read:()=>({revision:4,groups:[group],endpoints:linked?[endpoint]:[]}),
    save:vi.fn(),check:vi.fn(),stamp:()=>({generation:1,revision:4}),keyStamp:()=>undefined,
  })
  expect(result).toStrictEqual(linked?{}:{absent:true})
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
})

it('does not claim a replacement key after a second lost reply',async()=>{
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
  const providers:Record<string,unknown>={}
  const unset=vi.fn(async()=>({ok:true as const,value:null}))
  let retries=0,stamp:string|undefined
  const api:AccountsApi={
    remotes:{
      llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:4,value:{providers}}]}}),
        mutate:async(_ns,ops)=>{
          const op=ops[0] as {op:string;value?:unknown}
          if(op.op==='unset')delete providers[route]
          else providers[route]=op.value
          return {ok:true,value:null}
        },
      },
      credentials:{set:async()=>({ok:true,value:null}),unset},
    },
    host:async raw=>{
      const c=raw as {kind:string;trackAddition?:boolean;inspectAddition?:boolean}
      if(c.kind==='changePlan')throw Error('TIMEOUT')
      if(c.kind==='bindAccount'){
        retries++
        if(c.trackAddition)stamp='wrongly-adopted'
        throw Error('TIMEOUT')
      }
      if(c.inspectAddition)return {absent:true,...stamp?{keyStamp:stamp}:{}}
      return {models:null,taken:[]}
    },
  }
  try{
    await act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
    await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
    input('key').value='own-fixture'
    await act(async()=>input('submit').click())
    stamp=undefined // another window replaced the credential, retaining this DSH profile
    await act(async()=>input('retry-flash').click())
    expect(retries).toBe(1)
    await act(async()=>input('discard').click())
    expect(Object.hasOwn(providers,route)).toBe(true)
    expect(unset).not.toHaveBeenCalled()
    expect(stamp).toBeUndefined()
    expect(input('status').textContent).toMatch(/无法确认|could not be confirmed/)
  }finally{act(()=>root.unmount());el.remove()}
})

it.each(['original','another-key','another-line','no-reply'] as const)(
  'undo of a refused first opt-in can only remove the original unlinked setup (%s)',async action=>{
    const el=document.createElement('div'),root=createRoot(el)
    document.body.append(el)
    const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
    const providers:Record<string,unknown>={}
    let stamp:string|undefined,linked=false
    const unset=vi.fn(async()=>({ok:true as const,value:null}))
    const api:AccountsApi={
      remotes:{
        llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
        settings:{
          describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:4,value:{providers}}]}}),
          mutate:async(_ns,ops)=>{
            const op=ops[0] as {op:string;value?:unknown}
            if(op.op==='unset')delete providers[route]
            else providers[route]=op.value
            return {ok:true,value:null}
          },
        },
        credentials:{set:async()=>({ok:true,value:null}),unset},
      },
      host:async raw=>{
        const c=raw as {kind:string;trackAddition?:boolean;inspectAddition?:boolean}
        if(c.kind==='changePlan'){
          if(c.trackAddition)stamp='initial-write'
          throw Error('NO_OPEN_SESSION')
        }
        if(c.inspectAddition){
          if(action==='no-reply')throw Error('TIMEOUT')
          return linked?{addition}:{absent:true,keyStamp:stamp}
        }
        return {models:null,taken:[]}
      },
    }
    const open=()=>act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
    try{
      await open()
      await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
      input('key').value='first-fixture'
      await act(async()=>input('submit').click())
      expect(input('retry-flash')).toBeTruthy()
      await act(async()=>root.render(null))
      if(action==='another-key')stamp=undefined
      if(action==='another-line')linked=true
      await open()
      await act(async()=>input('discard').click())
      expect(Object.hasOwn(providers,route)).toBe(action!=='original')
      expect(unset).toHaveBeenCalledTimes(action==='original'?1:0)
      expect(input('status').textContent).toMatch(action==='original'?/已删除|Deleted/:/无法确认|could not be confirmed/)
    }finally{act(()=>root.unmount());el.remove()}
  })

it('keeps retrying only removal when undo unlinked the account but DSH refused to delete the profile',async()=>{
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
  let row:unknown,attempts=0,links=0,removed=0,keyDeleted=0
  const api:AccountsApi={
    remotes:{
      llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:attempts+1,value:{providers:row?{[route]:row}:{}}}]}}),
        mutate:async(_ns,ops)=>{
          const op=ops[0] as {op:string;value?:unknown}
          if(op.op==='unset'&&++attempts===1)return {ok:false,error:{code:'settings/conflict'}}
          row=op.value
          return {ok:true,value:null}
        },
      },
      credentials:{set:async()=>({ok:true,value:null}),unset:async()=>{keyDeleted++;return {ok:true,value:null}}},
    },
    host:async c=>{
      const command=c as {kind:string;inspectAddition?:boolean;change?:{remove?:string[]}}
      if(command.inspectAddition)return removed?{absent:true,keyStamp:addition.keyStamp}:{addition}
      if(command.kind==='bindAccount'){links++;return {endpointId:id,verified:false,reason:'SERVICE_HTTP_401',addition}}
      if(command.change?.remove){removed++;return {}}
      return {linkedAccount,endpointPlan:{groups:[group],endpoints:[endpoint]}}
    },
  }
  try{
    await act(async()=>root.render(<AddAccountDialog subscriptions api={api} onClose={()=>{}}/>))
    await act(async()=>{input('provider').value=route;input('provider').dispatchEvent(new Event('change',{bubbles:true}))})
    input('key').value='first-fixture'
    await act(async()=>input('submit').click())
    await act(async()=>input('discard').click())
    expect(removed).toBe(1)
    expect(input('retry-key')).toBeNull()
    expect(input('retry-flash')).toBeNull()
    await act(async()=>input('retry-remove').click())
    expect(input('done')).toBeTruthy()
    expect(row).toBeUndefined()
    expect([attempts,links,removed,keyDeleted]).toEqual([2,1,1,1])
  }finally{act(()=>root.unmount());el.remove()}
})

it('leaves a second account off after an interrupted save, closing the dialog and retrying the link',async()=>{
  const el=document.createElement('div'),root=createRoot(el)
  document.body.append(el)
  const input=(key:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+key+'"]')!
  const providers:Record<string,unknown>={'opencode-go':{apiKeyEnv:'EXISTING'}}
  let plan:EndpointPlan={revision:1,groups:[{id:'go-g1',route:'go',label:'Work',limit:1}],endpoints:[
    {id:'go-1',route:'go',group:'go-g1',label:'Work',providerRef:'opencode-go',enabled:true,limit:1},
  ]}
  let written=0,verified=0,drop=true
  const api:AccountsApi={
    remotes:{
      llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:'Work',settingsNs:'llm-pi-ai'}))})},
      settings:{
        describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),
        mutate:async(_ns,ops)=>{providers['opencode-go-2']=(ops[0] as {value:unknown}).value;return {ok:true,value:null}},
      },
      credentials:{set:async()=>{written++;return {ok:true,value:null}}},
    },
    host:async c=>{
      if((c as {kind:string}).kind==='accountCatalog')return {models:null}
      const result=await runAccountCommand(c as BindAccount,{
        read:()=>plan,check:()=>{},save:p=>{plan=p},verify:async()=>{verified++;return {eligible:true}},
      })
      if(drop){drop=false;throw Error('TIMEOUT')}
      return result
    },
  }
  const open=()=>act(async()=>root.render(<AddAccountDialog subscriptions route="opencode-go" api={api} onClose={()=>{}}/>))
  try{
    await open()
    input('key').value='first-fixture'
    await act(async()=>input('submit').click())
    expect(input('retry-flash')).toBeTruthy()
    await act(async()=>root.render(null))
    const second=plan.endpoints.find(e=>e.providerRef==='opencode-go-2')!
    expect(second.enabled).toBe(true)
    second.enabled=false
    await open()
    await act(async()=>input('retry-flash').click())
    expect(input('status').textContent).toMatch(/关闭或更改|turned off or changed/)
    expect(plan.endpoints.find(e=>e.id===second.id)?.enabled).toBe(false)
    expect([written,verified]).toEqual([1,1])
  }finally{act(()=>root.unmount());el.remove()}
})
