// @vitest-environment jsdom
/** O1 · 官方余额绑着的提供商在 DSH 里没有了（退出登录以后）：那一行照实标「已删除」，开关原样，不改绑到替身；
 * 别的订阅格子照样改得动、存得住，官方那一行一个字不动。能不能存由服务判：logout/o1-logout.spec.ts 考放行，这里最后一题考不放行的。 */
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {closeOpenHosts,DS_KEY_ENV,DS_KEY_VALUE,makeAccountHost,waitFor} from '../atk032/claude/harness.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {$,mountEditor,put,row} from './editor-rig.tsx'

afterEach(async()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren();await closeOpenHosts()})

const OFFICIAL_ID='deepseek-api-1',GONE='这个提供商已在 DSH 里删除'

/** 默认订阅行之外，一条绑着 deepseek-account、开着的官方行。 */
const planWithAccount=():EndpointPlan=>{
  const base=defaultEndpoints()
  return validateEndpoints({
    revision:4,
    groups:[...base.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}],
    endpoints:[...base.endpoints,{id:OFFICIAL_ID,label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,
      enabled:true,paidApproved:true,providerRef:'deepseek-account'}],
  })
}
const officialRow=(p:EndpointPlan)=>p.endpoints.find(e=>e.id===OFFICIAL_ID)

describe('O1 · 管理页显式绑定官方账号失效',()=>{
  it('那一行照实说；改别的格子照样存住，官方行原样不变',async()=>{
    // 退出登录后 DSH 只剩替身 deepseek，没有 deepseek-account。
    const plan=planWithAccount(),page=mountEditor(plan,{providers:[
      {id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},{id:'deepseek',name:'DeepSeek',route:'deepseek-api'}]})
    const same=()=>{
      const tag=$('[data-sfl="endpoint-status"] .sfl-tag',row(OFFICIAL_ID))
      expect([tag.textContent,tag.getAttribute('data-tone')]).toEqual(['已删除','bad'])
      expect(row(OFFICIAL_ID).textContent).toContain(GONE)
      expect($('button[role="switch"]',row(OFFICIAL_ID)).getAttribute('aria-checked')).toBe('true')
    }
    same()
    await put('g:go-main:label','主力')
    expect(page.sent).toEqual([{kind:'changePlan',change:{group:'go-main',set:{label:'主力'}}}])
    expect(page.plan().endpoints.find(e=>e.id==='go-1')!.label).toBe('主力')
    expect(officialRow(page.plan())).toEqual(officialRow(plan))
    same()
  })

  it('服务不放行的：开着就换成别的（只差大小写也算），关掉以后再打开；都不动那一行，也不扣钱',async()=>{
    const h=await makeAccountHost({
      providers:{deepseek:{apiKeyEnv:DS_KEY_ENV,api:'openai-completions',baseURL:'https://api.deepseek.com/v1',
        models:[{id:'deepseek-flash',contextWindow:128_000,maxTokens:65_536}]}},
      credentials:{[DS_KEY_ENV]:DS_KEY_VALUE},
    })
    await h.waitAccount()
    const plan=async()=>(await h.invoke()).endpointPlan,official=(await plan()).endpoints.find(e=>e.route==='deepseek-api')!
    const change=(set:object)=>h.invoke({kind:'changePlan',change:{key:official.id,set}} as LiveCommand)
    await change({providerRef:'deepseek-account'})
    await h.invoke({kind:'setOfficial',on:true,id:official.id})
    await h.waitOfficialReady()
    h.account.feed.push({type:'credentials-changed',state:{status:'signed-out'}})
    await waitFor(async()=>(await h.invoke()).endpoints.find(e=>e.id===official.id)?.checkState==='fail'||undefined,'退出登录以后那一行失效')
    const now=async()=>(await plan()).endpoints.find(e=>e.id===official.id)
    const on=await now()
    expect(on).toMatchObject({providerRef:'deepseek-account',enabled:true,paidApproved:true})
    for(const to of ['deepseek','DeepSeek-Account','deepseek-account-2',''])
      await expect(change({providerRef:to}),to).rejects.toThrow('请先关掉官方余额，再换提供商。')
    expect(await now()).toEqual(on)
    await h.invoke({kind:'setOfficial',on:false})
    await expect(h.invoke({kind:'setOfficial',on:true,id:official.id})).rejects.toThrow('PROVIDER_REMOVED')
    expect(await now()).toMatchObject({providerRef:'deepseek-account',enabled:false,paidApproved:false})
    expect(h.service().officialBalanceEnabled()).toBe(false)
    expect(h.counters).toMatchObject({messages:0,keyChat:0})
  })
})
