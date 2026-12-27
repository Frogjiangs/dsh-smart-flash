/** 0.3.8 两份攻击题共用（不是考题本身）：真 Dock → 真插件 → 离线假上游，测试令牌分得出是哪一家收的钱。不联网、没有真凭据。 */
import {act} from 'react'
import {expect} from 'vitest'
import {cleanups,mountDock,setViewport,tick} from '../subscription-ui/fixture.tsx'
import {closeOpenHosts,makeAccountHost} from '../atk032/claude/harness.ts'
import {textReply} from '../service/host-fixture.ts'

/** 官方余额的两个提供商：存着的 A，另一个 B。 */
export const A='deepseek',B='deepseek-official'
const profile=(name:string)=>({
  displayName:name,apiKeyEnv:'TEST_ONLY_'+name,api:'openai-completions',baseURL:'https://api.deepseek.com/v1',
  models:[{id:'deepseek-flash',contextWindow:128_000,maxTokens:65_536}],
})
export async function closeAll():Promise<void> {
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  await closeOpenHosts()
}
export const get=<T extends HTMLElement=HTMLButtonElement,>(selector:string)=>{
  const el=document.querySelector<T>(selector)
  if(!el||el.closest('[hidden]'))throw Error('没有可见控件 '+selector)
  return el
}

/** 开在管理页上，两条订阅线都关了，官方余额那一行点开着：能不能扣到官方余额，发一条就知道。 */
export async function onManage() {
  const charged:string[]=[]
  const h=await makeAccountHost({
    signedIn:false,providers:{[A]:profile('A'),[B]:profile('B')},
    credentials:{TEST_ONLY_A:'test-only-placeholder-a',TEST_ONLY_B:'test-only-placeholder-b'},
    keyChatReply:call=>{
      const source=call.headers.authorization==='Bearer test-only-placeholder-a'?A:call.headers.authorization==='Bearer test-only-placeholder-b'?B:'unknown'
      charged.push(source)
      return textReply('deepseek-flash',source)
    },
  })
  const view=await h.invoke()
  const id=view.endpointPlan.endpoints.find(e=>e.route==='deepseek-api')!.id
  setViewport(1280)
  const box=document.createElement('div')
  document.body.append(box)
  let pending:ReturnType<typeof h.invoke>|undefined
  const dock=await mountDock(box,view,{id:h.sid,handler:cmd=>pending=h.invoke(cmd)})
  const press=async(button:HTMLButtonElement)=>{await act(async()=>{button.click();await pending;await tick()})}
  const sw=(row=id)=>get(`[data-sfl-endpoint="${row}"] button[role="switch"]`)
  const stored=async()=>(await h.invoke()).endpointPlan.endpoints.find(e=>e.id===id)!
  await press(dock.trigger())
  await press(get('[data-sfl="endpoints"]'))
  await press(sw('go-1'))
  await press(sw('ollama-1'))
  expect((await h.invoke()).endpointPlan.endpoints.filter(e=>e.enabled)).toEqual([])
  expect(await stored()).toMatchObject({enabled:false,paidApproved:false,providerRef:A})
  await press(get('[data-sfl-parent="deepseek-api"] [data-sfl="account-open"]'))
  const picker=()=>get<HTMLSelectElement>(`[data-sfl-endpoint="${id}"] select`)
  return {
    h,id,charged,press,sw,stored,picker,
    async choose(value:string){
      expect([...picker().options].some(o=>o.value===value&&!o.disabled)).toBe(true)
      await act(async()=>{picker().value=value;picker().dispatchEvent(new Event('change',{bubbles:true}));await pending;await tick()})
    },
    on:()=>h.service().officialBalanceEnabled(),
    /** 发一条，回扣到了谁头上。订阅那边一条都不该收到。 */
    async send(){
      if(h.service().officialBalanceEnabled())await h.waitOfficialReady()
      const result=await h.send()
      expect(h.host.requests).toHaveLength(0)
      expect(h.counters.messages).toBe(0)
      return {error:result.error,to:charged.splice(0)}
    },
  }
}
