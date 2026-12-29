// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {runAccountCommand,type BindAccount} from '../../../subscription/accounts.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const route='synthetic',id='synthetic-1'
const endpoint={id,route,group:'synthetic-g1',limit:1,label:'Work',enabled:true,providerRef:route}
const group={id:endpoint.group,label:'Work',route,limit:1}
const cmd:BindAccount={kind:'bindAccount',route,ref:route,label:'Work',source:route,share:false,expectedEndpoint:id}

it.each(['off','removed','replaced'])('verification after a rejected key respects a link that was %s',async state=>{
  const endpoints=state==='removed'?[]:[{...endpoint,enabled:state!=='off',id:state==='replaced'?'other':id}]
  const save=vi.fn(),verify=vi.fn()
  await expect(runAccountCommand(cmd,{read:()=>({endpoints,groups:[group]}),save,verify,check:vi.fn()})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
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
      const command=c as BindAccount|{kind:'changePlan'}
      if(command.kind==='changePlan'){
        if(++joins>1)throw Error('ACCOUNT_ALREADY_BOUND')
        return {endpointPlan:{groups:[group],endpoints:[endpoint]}}
      }
      if(!checks++){
        if(situation==='interrupted verification')throw Error('TIMEOUT')
        return {endpointId:id,verified:false,reason:'SERVICE_HTTP_401'}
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
  await expect(runAccountCommand(retry,{read:()=>({endpoints,groups:[group]}),save,check:vi.fn(),verify})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
  expect(save).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
})

it('a previously refused second binding cannot turn on a link now disabled elsewhere',async()=>{
  const save=vi.fn(),check=vi.fn(),verify=vi.fn()
  const {expectedEndpoint,...prior}=cmd
  const endpoints=[{...endpoint,enabled:false,providerRef:'work-2'}]
  await expect(runAccountCommand({...prior,ref:'work-2'},{read:()=>({endpoints,groups:[group]}),save,check,verify})).rejects.toThrow('ACCOUNT_LINK_CHANGED')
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
        read:()=>({endpoints,groups:[group]}),save:()=>{throw Error('unexpected save')},check:()=>{},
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
      const command=c as {kind:string;change?:{remove?:string[]}}
      if(command.kind==='bindAccount'){links++;return {endpointId:id,verified:false,reason:'SERVICE_HTTP_401'}}
      if(command.change?.remove){removed++;return {}}
      return {endpointPlan:{groups:[group],endpoints:[endpoint]}}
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
  let plan={groups:[{id:'go-g1',route:'go',label:'Work',limit:1}],endpoints:[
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
        read:()=>plan,check:()=>{},save:p=>{plan=p as typeof plan},verify:async()=>{verified++;return {eligible:true}},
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
