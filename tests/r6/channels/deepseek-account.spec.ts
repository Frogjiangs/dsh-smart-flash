/** 0.3.1 · DeepSeek 官方余额认哪一路（next.md 第 39 条；结构取自 DSH 0.3.0-rc.2 源码）。
 * DSH 里有三条 DeepSeek：`deepseek`（llm-pi-ai，API Key，OpenAI 兼容）能接官方余额；`deepseek-account`（账号登录）和
 * `deepseek-official`（DeepSeek API）走 Messages 接口，不触发 llm-pi-ai/request-headers，也就不过发送闸门：
 * 放行会先发出、先扣钱，再被当成没过闸门丢掉回答。闸门支持它们之前，这里必须一律认不到。 */
import {describe,expect,it} from 'vitest'
import {DEFAULT_REGISTRY,DEEPSEEK_CHAT_URL,OFFICIAL_BALANCE_ROUTE,discoverChannels} from '../../../subscription/channels.ts'
import {subscriptionProfile} from '../../../subscription/native.mjs'

const MESSAGES_URL='https://api.deepseek.com/anthropic'
const bind=(ref:string,profile:Record<string,unknown>)=>subscriptionProfile(OFFICIAL_BALANCE_ROUTE,ref,profile as never)

describe('DeepSeek 官方余额 · API Key 那一路认得到',()=>{
  it.each([
    ['只填了 Key',{apiKeyEnv:'DEEPSEEK_API_KEY',models:[]}],
    ['在 DSH 里勾了模型',{apiKeyEnv:'DEEPSEEK_API_KEY',models:[{id:'deepseek-v4-pro'},{id:'deepseek-flash'}]}],
  ])('%s：绑定到 deepseek-flash 和官方地址',(_,profile)=>{
    expect(DEFAULT_REGISTRY.matchProvider('deepseek',profile)?.id).toBe(OFFICIAL_BALANCE_ROUTE)
    expect(bind('deepseek',profile)).toEqual({route:OFFICIAL_BALANCE_ROUTE,ref:'deepseek',model:'deepseek-flash',baseURL:DEEPSEEK_CHAT_URL})
  })
  it('按量线路从不自动加入',()=>{
    expect(discoverChannels({deepseek:{apiKeyEnv:'DEEPSEEK_API_KEY',models:[]}})).toEqual([])
  })
})

describe('DeepSeek 官方余额 · 账号登录那一路没有发送闸门，不放行',()=>{
  it.each([
    ['没有 Key',{}],
    ['Messages 地址',{apiKeyEnv:'DEEPSEEK_API_KEY',api:'anthropic-messages',baseURL:MESSAGES_URL}],
    ['Messages 地址冒充 OpenAI 兼容',{apiKeyEnv:'DEEPSEEK_API_KEY',api:'openai-completions',baseURL:MESSAGES_URL}],
  ])('deepseek-account（%s）绑不上',(_,profile)=>{
    expect(()=>bind('deepseek-account',profile)).toThrow(/INVALID_PROVIDER_BINDING|UNAPPROVED_PROVIDER_TARGET/)
  })
  it('名字和 Messages 地址都不归到官方余额',()=>{
    expect(DEFAULT_REGISTRY.matchProvider('deepseek-account',{})).toBeUndefined()
    expect(DEFAULT_REGISTRY.matchProvider('deepseek-account',{baseURL:MESSAGES_URL})).toBeUndefined()
  })
})
