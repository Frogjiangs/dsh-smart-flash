import {expect,it,vi} from 'vitest'
import {listSources,planAccount,settingsOps} from '../../../subscription/account-plan.ts'
import {planCustomAccount} from '../../../subscription/custom-account.ts'
import {addKeyIfOwned,writeAccountConfig,removeAddedProfile,clearUnusedKey,type AccountsApi} from '../../../subscription/account-storage.ts'
import {hostFixture,textReply} from '../service/host-fixture.ts'

it('uses DSH settings for both first providers and hand-entered endpoints, and reverses only its own writes',async()=>{
  const host=await hostFixture(c=>textReply(c.body.model,'ok'),{realSettings:true,providers:{}})
  try{
    const stored=new Set<string>()
    const ok=<T>(value:T)=>({ok:true as const,value})
    const api:AccountsApi={host:vi.fn(),remotes:{
      llm:{listConfigurableProviders:async()=>ok([])},
      settings:{
        describe:async()=>ok({namespaces:host.ctx.settings.describe({redactSecrets:true}) as never}),
        mutate:async(ns,ops,rev)=>{await host.ctx.settings.mutate(ns as never,ops as never,rev as never);return ok({})},
      },
      credentials:{
        describe:async refs=>ok(Object.fromEntries(refs.map(ref=>[ref,{configured:stored.has(ref)}]))),
        set:async ref=>{stored.add(ref);return ok(null)},unset:async ref=>{stored.delete(ref);return ok(null)},
      },
    }}
    const custom=planCustomAccount({name:'Studio',model:'tenant/model',baseURL:'https://lab.example:9443/Project/v1',
      api:'openai-responses'},{routes:[],names:[],refs:[]})
    if('error' in custom)throw Error(custom.error)
    const plans=[custom.plan,...listSources([],{},new Set(),{includeCatalog:true}).sources.map(s=>planAccount(s,{route:s.route,name:s.displayName},undefined))]
    // The host fixture always seeds Go and Ollama. Verify they are protected before simulating a clean installation.
    for(const key of ['opencode-go','ollama-cloud']){
      const existing=plans.find(p=>p.route===key)!
      await expect(writeAccountConfig(api,existing)).rejects.toMatchObject({code:'settings/conflict'})
      await api.remotes.settings.mutate('llm-pi-ai',[{op:'unset',path:['providers',key]}],undefined)
    }
    for(const p of plans){
      await writeAccountConfig(api,p)
      const ns=host.ctx.settings.describe({redactSecrets:true}).find(s=>s.ns==='llm-pi-ai')
      const config=(ns?.value as {providers:Record<string,unknown>}).providers[p.route]
      expect(config,p.route).toMatchObject(settingsOps(p)[0]!.value)
      await addKeyIfOwned(api,p,'fixture-only')
      expect(stored.has(p.ref)).toBe(true)
      const lost=vi.fn()
      await removeAddedProfile(api,p,lost)
      expect(lost).not.toHaveBeenCalled()
      await clearUnusedKey(api,p)
      expect(stored.size).toBe(0)
    }
    expect(host.requests).toEqual([])
  }finally{await host.close();vi.restoreAllMocks()}
})
