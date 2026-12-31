import {afterEach,expect,it} from 'vitest'
import {
  DEFAULT_REGISTRY,GO_CHAT_URL,GO_FLASH_MODEL,OLLAMA_CHAT_URL,OLLAMA_FLASH_MODEL,
  createChannelRegistry,discoverChannels,readProfile,
} from '../../../subscription/channels.ts'
import {effectiveProfileMatches,routeProfile} from '../../../subscription/host-providers-helpers.ts'
import {subscriptionProfile} from '../../../subscription/native.mjs'
import {normalizeBaseURL} from '../../../subscription/send-gate.ts'
import {setLocale,tr,resetLocaleForTests} from '../../../subscription/client-i18n.ts'

afterEach(()=>resetLocaleForTests())
const builtins=[['go',GO_CHAT_URL,GO_FLASH_MODEL],['ollama',OLLAMA_CHAT_URL,OLLAMA_FLASH_MODEL]] as const
const profile=(baseURL:string,model:string,perModel?:string)=>({
  api:'openai-completions',apiKeyEnv:'FIXTURE_KEY',baseURL,
  models:[{id:model,...perModel===undefined?{}:{baseURL:perModel}}],
})
function discover(p:ReturnType<typeof profile>){
  const rows={desk:p},before=JSON.stringify(rows)
  const registry=createChannelRegistry(()=>rows,()=>[])
  const result=discoverChannels(rows,registry).find(r=>r.providerId==='desk')!
  expect(JSON.stringify(rows)).toBe(before)
  return result
}

for(const [route,base,model] of builtins){
  const ch=DEFAULT_REGISTRY.get(route)!,target={route,model,ref:'desk',baseURL:base}
  it.each(['','/'])(route+' accepts a normal suffix "%s" on the profile and matching model',suffix=>{
    const p=profile(base+suffix,model,base+suffix)
    expect(discover(p)).toMatchObject({route,status:'auto-enrolled'})
    expect(readProfile('desk',p,ch).baseURL).toBe(base)
    expect(subscriptionProfile(route,'desk',p)).toEqual(target)
    expect(effectiveProfileMatches(target,p,DEFAULT_REGISTRY)).toBe(true)
    expect(normalizeBaseURL(base+suffix)).toBe(base)
  })
  it.each(['//','///'])(route+' detects a repeated suffix "%s" before the first chat',suffix=>{
    const p=profile(base+suffix,model)
    expect(discover(p)).toMatchObject({status:'excluded',reason:expect.stringMatching(/地址.*斜杠|地址.*\//)})
    expect(readProfile('desk',p,ch).baseURL).toBeUndefined()
    expect(()=>subscriptionProfile(route,'desk',p)).toThrow('UNAPPROVED_PROVIDER_TARGET')
    expect(effectiveProfileMatches(target,p,DEFAULT_REGISTRY)).toBe(false)
    expect(normalizeBaseURL(base+suffix)).not.toBe(base)
  })
  it(route+' also describes an invalid effective address when the saved provider is correct',()=>{
    const saved=profile(base,model)
    const ep={id:'a',route,group:'a',label:'account',enabled:true,limit:1,providerRef:'desk'}
    for(const [live,reason] of [
      [profile(base+'//',model),'SUBSCRIPTION_TRAILING_SLASH'],
      [profile(base,model,'https://unrelated.invalid/'),'SUBSCRIPTION_MODEL_URL'],
    ] as const){
      const check=()=>routeProfile(()=>({desk:saved}),ep,DEFAULT_REGISTRY,undefined,undefined,undefined,
        {profiles:new Map([['desk',live]]),strict:true})
      expect(check).toThrow(expect.objectContaining({message:'UNAPPROVED_PROVIDER_TARGET',cause:reason}))
    }
  })
  it(route+' checks a model override only for the model being used',()=>{
    const p=profile(base,model,base+'//')
    const item = discover(p)
    expect(item).toMatchObject({status:'excluded',reason:expect.stringMatching(/模型.*地址.*备份.*baseURL/)})
    setLocale('en')
    expect(tr(item.reason!)).toMatch(/model.*URL.*back up.*baseURL/i)
    expect(tr(item.reason!)).not.toMatch(/Settings|[\u4e00-\u9fff]/)
    expect(effectiveProfileMatches(target,p,DEFAULT_REGISTRY)).toBe(false)
    expect(()=>subscriptionProfile(route,'desk',p)).toThrow('UNAPPROVED_PROVIDER_TARGET')
    const other={...p,models:[...p.models,{id:'glm-5.3',baseURL:base}]}
    expect(subscriptionProfile(route,'desk',other,DEFAULT_REGISTRY,'glm-5.3')).toMatchObject({route,model:'glm-5.3'})
    expect(effectiveProfileMatches({...target,model:'glm-5.3'},other,DEFAULT_REGISTRY)).toBe(true)
  })
}

for(const [route,base,model] of [...builtins,['stepfun-step-plan-cn','https://api.stepfun.com/step_plan/v1',GO_FLASH_MODEL] as const]){
  it(route+' diagnoses the address before a misleading model-name suggestion',()=>{
    const host=new URL(base).hostname
    for(const url of [base.replace(host,host.toUpperCase()),base.replace('https','HTTPS'),base.replace(host,host+':443'),base+'//']){
      const item=discover(profile(url,model))
      expect(item?.status,url).toBe('excluded')
      expect(item.reason,url).toMatch(/地址/)
      expect(item.reason,url).not.toMatch(/模型名|1214|FIXTURE_KEY/)
      setLocale('en')
      expect(tr(item.reason!),url).toMatch(/URL|address/i)
      expect(tr(item.reason!),url).not.toMatch(/model name|1214|\p{Script=Han}/u)
    }
  })
}
