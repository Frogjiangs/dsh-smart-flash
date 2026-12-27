// @vitest-environment jsdom
/** 0.4.36 · 加账号、重贴 Key、选用、重启后第一次开面板：做完一步的几秒里，屏幕上的话要和刚发生的事对得上。
 * 真实插件 → 真实连接 → 真实面板和表单，按真实时间看 0、0.5、1、2、5 秒；供应商全在内存里，每次读额度慢 0.3 秒，不触网。
 * 秒数按 clock.ts 的秒表算：电脑忙得没轮到我们的时间不算，不然 0.5 秒和 1 秒会挤在同一刻看。 */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {Context} from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import {installConnection} from '@deepseek-ai/dsh-client-connection/client'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import {Dock} from '../../../subscription/client.tsx'
import {AccountsFooter,accountsPlugin} from '../../../subscription/client-accounts.tsx'
import {asLiveView} from '../../../subscription/client-live.tsx'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand} from '../../../subscription/contracts.ts'
import {request} from '../../../src/client/remote.ts'
import {hostFixture,textReply} from '../service/host-fixture.ts'
import {setViewport} from '../subscription-ui/fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const GOOD='sk-' + 'just-done-good-0001',BAD='sk-' + 'just-done-bad-0002'
const HOUR=3_600_000
const SLOW=300
const wait=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
const closers:(()=>unknown)[]=[]
beforeEach(()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance']})
  setViewport(1280,820)
})
afterEach(async()=>{
  vi.useRealTimers()
  for(const close of closers.splice(0).reverse())await close()
  document.body.replaceChildren()
})

type World={go?:boolean;ollama?:boolean;ollamaKey?:string;anthropic?:boolean;selected?:boolean;defaultModel?:{provider:string;model:string};savedAfter?:number}
async function boot(w:World) {
  const reads={go:0,ollama:0},slow=()=>new Promise<void>(r=>{setTimeout(r,SLOW)})
  const refused=(auth:string|null)=>(auth??'').includes('bad')
  const host=await hostFixture(call=>textReply(call.body.model),{mutable:true,...w.defaultModel?{defaultModel:w.defaultModel}:{},
    goUsage:async auth=>{reads.go++;await slow();return refused(auth)?new Response('nope',{status:401})
      :Response.json({usage:Object.fromEntries([['rolling',2],['weekly',72],['monthly',480]].map(([key,h])=>
        [key,{percent:18,status:'ok',resetsAt:new Date(Date.now()+Number(h)*HOUR).toISOString()}]))})},
    ollamaBalance:async auth=>{reads.ollama++;await slow();return refused(auth)?new Response('nope',{status:401})
      :Response.json({included:{balance_usd:18,allowance_usd:20}})},
  })
  closers.push(()=>host.close())
  if(!w.go)delete host.providers()['opencode-go']
  if(!w.ollama)delete host.providers()['ollama-cloud']
  if(w.anthropic)host.providers().anthropic={apiKeyEnv:'ANTHROPIC_API_KEY',models:[{id:'claude-x'}]}
  if(w.ollamaKey)host.changeCredential('A10_FIXTURE_OLLAMA',w.ollamaKey)
  await host.ctx.plugin(Flash,{keepAwake:{platform:'win32',driver:{hold:()=>'active',release(){}}}} as never)
  const id=String((await host.create('just-done')).session.id)

  const client=new Context()
  closers.push(()=>client.fiber.dispose())
  const conn=host.ctx.get('connection')!,api=conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((c:Context)=>installConnection(c,{interactions:'none',location:{hostname:'127.0.0.1'},
    transport:{fetch:async(input,init)=>api.fetch(new Request(new URL(input,'http://127.0.0.1/'),init),conn.browserPeer),openStream:async function*(){}}}))
  await client.plugin(clientGateway)
  const seat=client.plugin({inject:['remote'],apply(){}})
  await seat
  const sent:string[]=[]
  const send=(command:unknown)=>{sent.push((command as {kind:string}).kind);return request(seat.ctx,id,command)}

  // DSH's own settings, credentials and model menu, as its remotes answer.
  const ok=(value:unknown)=>({ok:true,value})
  accountsPlugin.apply({
    remote:{$host:{isLoopback:true},
      settings:{describe:async()=>ok({namespaces:host.ctx.settings.describe({} as never)}),
        mutate:async(ns:string,ops:never,rev:number)=>{await host.ctx.settings.mutate(ns as never,ops,rev as never);return ok({})}},
      credentials:{set:async(ref:string,value:string)=>{host.changeCredential(ref,value);return ok(null)}},
      llm:{listConfigurableProviders:async()=>ok([...new Set(['opencode-go',...Object.keys(host.providers())])].map(provider=>
        ({provider,displayName:{'ollama-cloud':'Ollama Cloud','opencode-go':'OpenCode Go'}[provider]??'Anthropic',settingsNs:'llm-pi-ai'})))},
    },
    fiber:{},get:()=>({request:async(_id:string,command:unknown)=>ok(await send(command))}),
    sessions:{list:{getSnapshot:()=>({ids:[id]})}},effect:(f:()=>()=>void)=>{closers.push(f())},slots:{inject(){}},
  } as never)
  const listeners=new Set<()=>void>()
  let model={status:'ready',pending:null as unknown,current:w.selected?{provider:LIVE_PROVIDER,model:LIVE_MODEL}:{provider:'deepseek',model:'deepseek-chat'},
    groups:[{id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214'}]},{id:'deepseek',name:'DeepSeek',models:[{id:'deepseek-chat',name:'Chat'}]}]}
  const put=(next:Partial<typeof model>)=>{model={...model,...next};for(const l of [...listeners])l()}
  const directory={load:async()=>undefined,store:{getSnapshot:()=>model,subscribe:(l:()=>void)=>{listeners.add(l);return ()=>listeners.delete(l)}},
    // The host answers a choice first and saves the default for new sessions behind it (session-controller selectModel).
    select:async(to:{provider:string;model:string})=>{
      put({pending:to});await new Promise(r=>setTimeout(r,20));put({pending:null,current:to})
      setTimeout(()=>host.setDefaultModel(to),w.savedAfter??150)
      return {ok:true}
    }} as unknown as ModelDirectory

  const at=document.createElement('div');document.body.append(at)
  const root=createRoot(at)
  closers.push(()=>act(()=>root.unmount()))
  await act(async()=>{root.render(<Dock id={id} channel={async(c:LiveCommand)=>asLiveView(await send(c) as never)} directory={directory} readOnly={false}/>)})
  return {host,reads,sent,at,send,directory}
}

const el=(key:string)=>document.querySelector<HTMLElement>(`[data-sfl="${key}"]`)
const said=(node:Element|null|undefined)=>{
  const copy=node?.cloneNode(true) as Element|undefined
  copy?.querySelectorAll('.sfl-sr').forEach(n=>n.remove())
  return (copy?.textContent??'').replace(/\s+/g,' ').trim()
}
async function until(check:()=>unknown,what:string){
  const end=Date.now()+8_000
  await wait(0)
  while(!check()){if(Date.now()>end)throw Error('timed out: '+what+'\n'+said(document.body));await wait(15)}
}
async function press(node:HTMLElement|null|undefined,what:string){if(!node)throw Error('no '+what+'\n'+said(document.body));await act(async()=>{node.click();await vi.advanceTimersByTimeAsync(0)})}
async function paste(key:string,button:string){
  await act(async()=>{(el('acc-key') as HTMLInputElement).value=key})
  await press(el(button),button)
}
/** What a person sees now: the title line, the Go block, the line under 「线路详情」, what 「本会话」 says about new sessions. */
const main=()=>({
  title:said(el('status')),
  go:said(document.querySelector('.sfl-qline[data-sfl-line="go"]')),
  details:said(el('topology-details')?.querySelector('summary')),
  yellow:el('topology-details')?.querySelector('summary')?.getAttribute('data-tone')==='warn',
  newSessions:el('default-subscription')?'默认是':el('default-model-hint')?'默认不是':'没说',
})
const manage=()=>({ollama:said(document.querySelector('[data-sfl-parent="ollama"] [data-sfl="parent-summary"]')),
  row:said(document.querySelector('[data-sfl-parent="ollama"] [data-sfl="endpoint-status"]')),
  dot:el('chip-dot')?.getAttribute('data-tone')??'无'})
/** Rows at 0, 0.5, 1, 2 and 5 seconds from now. */
async function watch<T>(look:()=>T):Promise<Record<'0'|'0.5'|'1'|'2'|'5',T>> {
  const start=Date.now(),rows={} as Record<string,T>
  for(const s of [0,0.5,1,2,5]){
    const left=s*1000-(Date.now()-start)
    if(left>0)await wait(left)
    else await wait(0)
    rows[String(s)]=look()
  }
  return rows as never
}
const table=(rows:object)=>'\n'+Object.entries(rows).map(([s,row])=>s+' 秒 '+JSON.stringify(row)).join('\n')

describe('刚做完一步的几秒',()=>{
  it('加好第一个账号：关掉表单，面板马上就有这个账号的余量',async()=>{
    const t=await boot({defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    await press(el('trigger'),'小条');await until(()=>el('setup-add'),'两步引导')
    await press(el('setup-add'),'加账号');await until(()=>el('acc-submit')&&!(el('acc-submit') as HTMLButtonElement).disabled,'表单')
    await paste(GOOD,'acc-submit');await until(()=>el('acc-done'),'加好')
    expect(said(el('acc-status'))).toBe('已加上「OpenCode Go」。密钥已通过检查，可以用了。')
    await press(el('acc-done'),'完成')
    const rows=await watch(main),why=table(rows)
    for(const s of ['0.5','1','2','5'] as const){
      expect(rows[s].go,s+' 秒的余量'+why).toContain('82%')
      expect(rows[s].title,s+' 秒的标题'+why).not.toMatch(/尚未读取|点右上角/)
      expect(rows[s].yellow,s+' 秒的线路详情'+why).toBe(false)
    }
    expect(rows['0'].title,why).not.toMatch(/点右上角/)
    // The check of the key was the reading: the service is asked once, not once by the form and again by the panel.
    expect(t.reads.go,'问了服务商几次').toBe(1)
  },30_000)

  it('点「选用」：不会先说一句反话；一秒左右写上新会话默认也是智能订阅',async()=>{
    await boot({go:true,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('use-model'),'选用');await until(()=>!el('use-model'),'选上')
    const rows=await watch(main),why=table(rows)
    for(const [s,row] of Object.entries(rows))expect(row.newSessions,s+' 秒'+why).not.toBe('默认不是')
    for(const s of ['2','5'] as const)expect(rows[s].newSessions,s+' 秒'+why).toBe('默认是')
    // Ollama Cloud is not in DSH: nothing to look into, so the details line stays plain.
    for(const [s,row] of Object.entries(rows))expect([row.yellow,row.go.includes('82%')],s+' 秒'+why).toEqual([false,true])
  },30_000)

  it('点「选用」时电脑忙，DSH 三秒才存好：一直不说反话，存好了自己改口',async()=>{
    await boot({go:true,savedAfter:3000,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('use-model'),'选用');await until(()=>!el('use-model'),'选上')
    const rows=await watch(main),why=table(rows)
    for(const [s,row] of Object.entries(rows))expect(row.newSessions,s+' 秒'+why).not.toBe('默认不是')
    expect(rows['5'].newSessions,why).toBe('默认是')
  },30_000)

  it('选用以后 DSH 真没把默认换过来：等几秒再照实说默认不是智能订阅',async()=>{
    const t=await boot({go:true,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    t.host.setDefaultModel=()=>{}
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('use-model'),'选用');await until(()=>!el('use-model'),'选上')
    const rows=await watch(main)
    expect(['0','0.5','1','2','5'].map(s=>rows[s as '0'].newSessions),table(rows)).toEqual(['没说','没说','没说','没说','默认不是'])
  },30_000)

  it('选用以后在别的会话把模型换走：读到就说，不再等几秒',async()=>{
    const t=await boot({go:true,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('use-model'),'选用');await until(()=>main().newSessions==='默认是','存好')
    t.host.setDefaultModel({provider:'deepseek',model:'deepseek-chat'})
    await press(el('refresh'),'刷新用量');await until(()=>main().newSessions!=='默认是','读到新的默认')
    expect(main().newSessions).toBe('默认不是')
  },30_000)

  it('选用以后还没存好，又在本会话换成别的模型：马上请他重新选，不说新会话默认是什么',async()=>{
    const t=await boot({go:true,savedAfter:3000,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('use-model'),'选用');await until(()=>!el('use-model'),'选上')
    await act(async()=>{const p=t.directory.select({provider:'deepseek',model:'deepseek-chat'} as never);await vi.advanceTimersByTimeAsync(20);await p})
    expect([!!el('not-selected'),!!el('use-model'),main().newSessions]).toEqual([true,true,'没说'])
  },30_000)

  it('重启 DSH 后第一次开面板：正在读就说正在读，不叫人点刷新，也不标黄；读到就换成余量',async()=>{
    const t=await boot({go:true,ollama:true,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await press(el('trigger'),'小条');await until(()=>el('status'),'面板')
    const rows=await watch(main),why=table(rows)
    for(const [s,row] of Object.entries(rows)){
      expect(row.title,s+' 秒的标题'+why).not.toMatch(/尚未读取|点右上角/)
      expect(row.go+row.details,s+' 秒'+why).not.toMatch(/待更新|还没读到用量/)
      expect(row.yellow,s+' 秒的线路详情'+why).toBe(false)
    }
    expect(rows['0'].title,why).toBe('正在读取用量…')
    for(const s of ['2','5'] as const)expect(rows[s].go,s+' 秒的余量'+why).toContain('82%')
    expect([t.reads.go,t.reads.ollama],'每家问了几次').toEqual([1,1])
  },30_000)

  it('重贴 Key 通过以后：关掉表单，管理页和小条马上不红',async()=>{
    const t=await boot({go:true,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('endpoints'),'管理线路和账号')
    await until(()=>document.querySelector('[data-sfl-parent="ollama"] [data-sfl="add-account"]'),'管理页')
    await press(document.querySelector<HTMLElement>('[data-sfl-parent="ollama"] [data-sfl="add-account"]'),'Ollama 的加账号')
    await until(()=>el('acc-submit')&&!(el('acc-submit') as HTMLButtonElement).disabled,'表单')
    await paste(BAD,'acc-submit');await until(()=>el('acc-retry-key'),'没通过')
    // The page behind the form says the same as the form.
    await until(()=>manage().ollama.includes('密钥无效'),'管理页标红')
    await paste(GOOD,'acc-retry-key');await until(()=>el('acc-done'),'通过')
    await press(el('acc-done'),'完成')
    const rows=await watch(manage),why=table(rows)
    for(const s of ['0.5','1','2','5'] as const)
      expect(rows[s],s+' 秒'+why).toEqual({ollama:'1 个账号 · 全部可用',row:'可用',dot:'无'})
    expect(t.reads.ollama,'一把 Key 问一次').toBe(2)
  },30_000)

  it('在管理页加好第二个账号：页面上就是两个账号',async()=>{
    const t=await boot({go:true,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await press(el('endpoints'),'管理线路和账号')
    const add=()=>document.querySelector<HTMLElement>('[data-sfl-parent="go"] [data-sfl="add-account"]')
    await until(add,'管理页');await press(add(),'Go 的加账号')
    await until(()=>el('acc-submit')&&!(el('acc-submit') as HTMLButtonElement).disabled,'表单')
    await paste(GOOD,'acc-submit');await until(()=>el('acc-done'),'加好')
    expect(said(el('acc-status'))).toBe('已加上「OpenCode Go 2」。密钥已通过检查，可以用了。')
    await press(el('acc-done'),'完成')
    const rows=await watch(()=>({go:said(document.querySelector('[data-sfl-parent="go"] [data-sfl="parent-summary"]'))})),why=table(rows)
    expect(rows['1'].go,why).toContain('2 个账号')
    expect(t.host.providers()).toHaveProperty('opencode-go-2')
  },30_000)

  it('在 DSH 自己的设置里换好 Key：旧 Key 的失败不再算在新 Key 头上',async()=>{
    const t=await boot({go:true,ollama:true,ollamaKey:BAD,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await press(el('trigger'),'小条');await press(el('endpoints'),'管理线路和账号')
    await until(()=>manage().ollama.includes('密钥无效'),'管理页标红')
    t.host.changeCredential('A10_FIXTURE_OLLAMA',GOOD)
    // The next regular look of the open page, at most five seconds away, finds no red left.
    await until(()=>!manage().ollama.includes('密钥无效'),'不再标红')
    expect(manage().ollama).toMatch(/读取中|全部可用/)
    await until(()=>manage().ollama==='1 个账号 · 全部可用','可用')
  },30_000)

  it('旧 Key 的那次读数还在路上就换了 Key：表单说的是新 Key 的结果',async()=>{
    const t=await boot({go:true,ollama:true,ollamaKey:BAD,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await until(()=>t.reads.ollama===1,'旧 Key 已经问出去')
    t.host.changeCredential('A10_FIXTURE_OLLAMA',GOOD)
    let said:unknown
    await act(async()=>{
      let done=false
      const p=t.send({kind:'bindAccount',route:'ollama',ref:'ollama-cloud',label:'Ollama Cloud',source:'ollama-cloud',share:false}).finally(()=>{done=true})
      const end=Date.now()+8_000
      while(!done&&Date.now()<end)await vi.advanceTimersByTimeAsync(50)
      said=await p
    })
    expect(said).toMatchObject({verified:true})
    expect(t.reads.ollama).toBe(2)
  },30_000)

  it('DSH 里配过别家：面板里的「加账号」只列两家订阅；「设置 → 模型」那边照旧都能加',async()=>{
    await boot({anthropic:true,defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    const form=()=>{const s=el('acc-provider') as HTMLSelectElement|null;return s&&[s.value,...[...s.options].map(o=>o.text)]}
    await press(el('trigger'),'小条');await until(()=>el('setup-add'),'两步引导')
    await press(el('setup-add'),'加账号');await until(form,'表单')
    expect(form()).toEqual(['opencode-go','OpenCode Go','Ollama Cloud'])
    await press(el('acc-cancel'),'取消')
    const at=document.createElement('div');document.body.append(at)
    const root=createRoot(at);closers.push(()=>act(()=>root.unmount()))
    await act(async()=>{root.render(<AccountsFooter/>)})
    await press(el('add-account-footer'),'设置页的加账号');await until(form,'表单')
    expect(form()).toEqual(['opencode-go','Anthropic','OpenCode Go','Ollama Cloud'])
  },30_000)

  it('都读到以后，开着面板还是 5 秒看一次，不多问服务商',async()=>{
    const t=await boot({go:true,ollama:true,selected:true,defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    await press(el('trigger'),'小条');await until(()=>main().go.includes('82%'),'余量')
    await wait(1_200)
    const asked=t.sent.length,before={...t.reads}
    await wait(5_200)
    expect(t.sent.slice(asked).length,t.sent.join()).toBeLessThanOrEqual(2)
    expect(t.reads).toEqual(before)
  },30_000)
})
