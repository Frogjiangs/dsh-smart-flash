import {describe,expect,it,vi} from 'vitest'
import {listSources,planAccount} from '../../../subscription/account-plan.ts'
import {accountRemoved,addKeyIfOwned,clearUnusedKey,linkFirstAccount,readKeyStates,removeAddedProfile,writeAccountConfig,type AccountsApi} from '../../../subscription/account-storage.ts'
import {changePlan} from '../../../subscription/plan-change.ts'

const source=listSources([],{}).sources.find(s=>s.route==='opencode-go')!
const plan=planAccount(source,{name:source.displayName,route:source.route},undefined)
function fake(providers:Record<string,unknown>={},stored=false){
  const save=vi.fn(async()=>({ok:true as const,value:null}))
  const check=vi.fn(async(refs:string[])=>({ok:true as const,value:Object.fromEntries(refs.map(r=>[r,{configured:stored,masked:'private-preview'}]))}))
  const mutate=vi.fn(async()=>({ok:true as const,value:{}}))
  const api:AccountsApi={host:vi.fn(),remotes:{
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:2,value:{providers}}]}}),mutate},
    llm:{listConfigurableProviders:async()=>({ok:true,value:[]})},credentials:{set:save,describe:check},
  }}
  return {api,save,check,mutate}
}

describe('Use saved DSH accounts without sharing credentials',()=>{
 it('requires a readable DSH profile before reporting removal or clearing a key',async()=>{
   for(const view of [{},{value:null},{value:[],user:{}},{value:{},user:null},{value:{},user:{providers:[]}}]){
     const {api,mutate}=fake(),unset=vi.fn(async()=>({ok:true as const,value:null}))
     api.remotes.settings.describe=async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:3,...view}]}})
     api.remotes.credentials.unset=unset
     expect(await accountRemoved(api,plan)).toBe(false)
     await expect(clearUnusedKey(api,plan)).rejects.toThrow()
     await expect(writeAccountConfig(api,plan)).rejects.toThrow()
     expect(unset).not.toHaveBeenCalled()
     expect(mutate).not.toHaveBeenCalled()
   }
 })
 it('protects a saved profile and key reference not visible in the effective settings',async()=>{
   for(const providers of [{[plan.route]:{}},{team:{apiKeyEnv:plan.ref.toLowerCase()}}]){
     const {api,mutate}=fake(),unset=vi.fn(async()=>({ok:true as const,value:null}))
     api.remotes.settings.describe=async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:3,value:{providers:{}},user:{providers}}]}})
     api.remotes.credentials.unset=unset
     await expect(clearUnusedKey(api,plan)).rejects.toThrow()
     await expect(writeAccountConfig(api,plan)).rejects.toThrow()
     expect(unset).not.toHaveBeenCalled()
     expect(mutate).not.toHaveBeenCalled()
   }
 })
 it('never claims a link after an uncertain add, and keeps a failure when no saved link is confirmed',async()=>{
   for(const taken of [[plan.route],['someone-else'],undefined]){
     const {api}=fake()
     api.host=vi.fn().mockRejectedValueOnce(Error('unconfirmed')).mockResolvedValueOnce({taken})
     const result=linkFirstAccount(api,plan)
     if(taken?.includes(plan.route))await expect(result).resolves.toEqual({existing:true,id:undefined})
     else await expect(result).rejects.toThrow('unconfirmed')
     expect(api.host).toHaveBeenCalledTimes(2)
     expect(api.host).toHaveBeenLastCalledWith({kind:'accountCatalog',provider:plan.route})
   }
 })
 it('keeps only status, batches unique references and ignores invalid names',async()=>{
   const f=fake({},true),refs=Array.from({length:67},(_,i)=>'ACCOUNT_'+i)
   const result=await readKeyStates(f.api,[...refs,refs[0]!,'not valid'])
   expect(f.check.mock.calls.map(([list])=>list.length)).toEqual([64,3])
   expect(result.size).toBe(67)
   expect([...result.values()].every(v=>v===true)).toBe(true)
   expect(JSON.stringify([...result])).not.toContain('private-preview')
   expect(f.save).not.toHaveBeenCalled()
 })
 it('does not overwrite existing references or case aliases when adding an account',async()=>{
   for(const f of [fake({},true),fake({manual:{apiKeyEnv:plan.ref.toLowerCase()}}),fake({'OpenCode-Go':{}})]){
     await expect(writeAccountConfig(f.api,plan)).rejects.toThrow()
     expect(f.mutate).not.toHaveBeenCalled()
     expect(f.save).not.toHaveBeenCalled()
   }
 })
 it('identifies a key name already used by a different provider without prompting another save',async()=>{
   const f=fake({manual:{apiKeyEnv:plan.ref.toLowerCase()}})
   await expect(writeAccountConfig(f.api,plan)).rejects.toThrow('ACCOUNT_KEY_IN_USE')
   expect(f.mutate).not.toHaveBeenCalled()
 })
 it('only a correction can tolerate a renamed profile, never a deletion or a different target',async()=>{
   const profile={apiKeyEnv:plan.ref,displayName:'New name'}
   const f=fake({[plan.route]:profile},true)
   await addKeyIfOwned(f.api,plan,'replacement',true)
   expect(f.save).toHaveBeenCalledTimes(1)
   const lost=vi.fn()
   await expect(removeAddedProfile(f.api,plan,lost)).rejects.toThrow()
   expect(lost).not.toHaveBeenCalled()
   for(const changed of [{models:[{id:'other'}]},{headers:{x:'test'}},{baseURL:'https://other.example'}]){
     const g=fake({[plan.route]:{...profile,...changed}},true)
     await expect(addKeyIfOwned(g.api,plan,'replacement',true)).rejects.toThrow()
     expect(g.save).not.toHaveBeenCalled()
   }
 })
 it('stops on configuration changes between a settings write and a key write or undo',async()=>{
   for(const changed of [{apiKeyEnv:'OTHER'},{apiKeyEnv:plan.ref,baseURL:'https://somewhere.example/new'}]){
     const f=fake({[plan.route]:changed})
     await expect(addKeyIfOwned(f.api,plan,'fixture')).rejects.toThrow()
     const lost=vi.fn()
     await expect(removeAddedProfile(f.api,plan,lost)).rejects.toThrow()
     expect(lost).not.toHaveBeenCalled()
     expect(f.mutate).not.toHaveBeenCalled()
     expect(f.save).not.toHaveBeenCalled()
   }
 })
 it('saves and undoes the matching row without touching a neighbor',async()=>{
   const f=fake({[plan.route]:{apiKeyEnv:plan.ref},manual:{apiKeyEnv:'KEEP_ME'}})
   await addKeyIfOwned(f.api,plan,'fixture')
   expect(f.save).toHaveBeenCalledWith(plan.ref,'fixture')
   const lost=vi.fn()
   await removeAddedProfile(f.api,plan,lost)
   expect(lost).not.toHaveBeenCalled()
   expect(f.mutate).toHaveBeenCalledWith('llm-pi-ai',[{op:'unset',path:['providers',plan.route]}],2)
 })
 it('reports a lost removal reply exactly once without retrying the write',async()=>{
   const f=fake({[plan.route]:{apiKeyEnv:plan.ref}})
   const lost=vi.fn()
   f.mutate.mockRejectedValueOnce(Error('transport closed'))
   await expect(removeAddedProfile(f.api,plan,lost)).rejects.toThrow('transport closed')
   expect(lost).toHaveBeenCalledTimes(1)
   expect(f.mutate).toHaveBeenCalledTimes(1)
   expect(f.save).not.toHaveBeenCalled()
 })
 it('refuses reuse if discovery switched to another plan, model or billing type',()=>{
   const row={providerId:'mine',route:'synthetic',name:'Original',model:'model-a',quota:'none',billing:'subscription',status:'opt-in-required',limit:1,limitSource:'default'} as const
   const intent={addProvider:'mine',expected:{route:row.route,model:row.model,billing:row.billing}}
   const plan={revision:0,groups:[],endpoints:[]}
   expect(changePlan(plan,intent,[row]).endpoints[0]?.providerRef).toBe('mine')
   for(const update of [{route:'other'},{model:'other'},{billing:'payg' as const},{bound:true},{status:'excluded' as const}]){
     expect(()=>changePlan(plan,intent,[{...row,...update}])).toThrow()
   }
 })
})
