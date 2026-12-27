// @vitest-environment jsdom
/** 0.6.6 终审（界面席）· Command Code 已在 DSH 里时，点「再加一个账号」并勾「让 Smart Flash 也使用这个账号」，从头走到尾。
 * 真实插件 → 真实连接 → 真实表单；Command Code 的额度接口是本地替身，不触网，密钥都是假的。
 * 每一步只看两样：表单上说了什么、宿主端到底存了什么（DSH 设置、密钥、Smart Flash 的线路）。 */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Context} from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import {installConnection} from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import {AccountDialogHost,accountsPlugin,openAddAccount} from '../../../subscription/client-accounts.tsx'
import type {LiveView} from '../../../subscription/contracts.ts'
import {request} from '../../../src/client/remote.ts'
import {hostFixture,textReply} from '../service/host-fixture.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const CC_BASE='https://api.commandcode.ai/provider/v1',CC_MODEL='deepseek/deepseek-v4.1-flash'
const GOOD='sk-' + 'final-panel-good-0001',BAD='sk-' + 'final-panel-bad-0002'
const cc=(displayName='Command Code',apiKeyEnv='COMMAND_CODE_API_KEY')=>({displayName,api:'openai-completions',baseURL:CC_BASE,apiKeyEnv,models:[{id:CC_MODEL}]})
type Mode='ok'|'offline'|'503'|'exhausted'

const closers:(()=>unknown)[]=[]
afterEach(async()=>{
  for(const close of closers.splice(0).reverse())await close()
  document.body.replaceChildren()
  // realSettings 的夹具在 SettingsForms.prototype 上装了 spy，不还原的话下一个宿主会自己调自己（爆栈），与产品无关。
  vi.restoreAllMocks()
})

/** joined：第一个 Command Code 账号在 Smart Flash 里的样子。false＝在 DSH 里有，但没点过「加入选路」；'off'＝加入过、又关掉了。 */
async function boot(w:{joined:boolean|'off';mode?:{current:Mode};subscriptions?:boolean;real?:boolean}) {
  const mode=w.mode??{current:'ok' as Mode}
  const host=await hostFixture(c=>textReply(c.body.model,'ok'),{...w.real?{realSettings:true}:{mutable:true},providers:{'command-code':cc()} as never,
    credentials:{COMMAND_CODE_API_KEY:'sk-' + 'final-panel-first-0000'}})
  closers.push(()=>host.close())
  const inner=globalThis.fetch,usage:string[]=[]
  vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    const req=new Request(input,init),url=new URL(req.url)
    if(url.hostname!=='api.commandcode.ai')return inner(req)
    const auth=req.headers.get('authorization')??''
    usage.push(url.pathname+' '+auth.slice(-4))
    if(url.pathname.endsWith('/subscriptions')||url.pathname.endsWith('/summary'))return Response.json({},{status:404})
    if(mode.current==='offline')throw new TypeError('fetch failed')
    if(mode.current==='503')return new Response('busy',{status:503})
    if(auth.includes('bad'))return new Response('nope',{status:401})
    if(mode.current==='exhausted')return Response.json({credits:{monthlyCredits:0,freeCredits:0,purchasedCredits:0}})
    return Response.json({credits:{monthlyCredits:25},windowLimits:{fiveHour:{used:1,cap:14,exceeded:false,resetAt:0}}})
  })
  await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)
  const id=String((await host.create('final-panel')).session.id)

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
  const view=async()=>await send({kind:'read'}) as LiveView

  if(w.joined)await send({kind:'changePlan',change:{addProvider:'command-code'}})
  if(w.joined==='off'){
    const first=(await view()).endpointPlan.endpoints.find(e=>e.providerRef==='command-code')!
    await send({kind:'changePlan',change:{key:first.id,set:{enabled:false}}})
  }

  const ok=(value:unknown)=>({ok:true,value})
  accountsPlugin.apply({
    remote:{$host:{isLoopback:true},
      settings:{describe:async()=>ok({namespaces:host.ctx.settings.describe({} as never)}),
        mutate:async(ns:string,ops:never,rev:number)=>{await host.ctx.settings.mutate(ns as never,ops,rev as never);return ok({})}},
      credentials:{set:async(ref:string,value:string)=>{host.changeCredential(ref,value);return ok(null)},
        unset:async(ref:string)=>{host.changeCredential(ref);return ok(null)}},
      llm:{listConfigurableProviders:async()=>ok(Object.entries(host.providers()).map(([provider,p])=>
        ({provider,displayName:String((p as {displayName?:unknown}).displayName??provider),settingsNs:'llm-pi-ai'})))},
    },
    fiber:{},get:()=>({request:async(_id:string,command:unknown)=>ok(await send(command))}),
    sessions:{list:{getSnapshot:()=>({ids:[id]})}},effect:(f:()=>()=>void)=>{closers.push(f())},slots:{inject(){}},
  } as never)
  const at=document.createElement('div');document.body.append(at)
  const root=createRoot(at)
  closers.push(()=>act(()=>root.unmount()))
  await act(async()=>{root.render(<AccountDialogHost subscriptions={w.subscriptions??false}/>)})
  return {host,send,view,sent,usage,root}
}

const el=(key:string)=>document.querySelector<HTMLElement>(`[data-sfl="${key}"]`)
const said=(node:Element|null|undefined)=>(node?.textContent??'').replace(/\s+/g,' ').trim()
async function until(check:()=>unknown,what:string,ms=10_000){
  const end=Date.now()+ms
  await act(async()=>{await new Promise(r=>setTimeout(r,0))})
  while(!check()){if(Date.now()>end)throw Error('timed out: '+what+'\n'+said(document.body));await act(async()=>{await new Promise(r=>setTimeout(r,20))})}
}
const status=()=>said(el('acc-status'))
const settled=()=>!!status()&&!/^正在/.test(status())
async function openFor(route='command-code'){
  await act(async()=>{expect(openAddAccount(route)).toBe(true)})
  await until(()=>el('acc-submit')&&!(el('acc-submit') as HTMLButtonElement).disabled,'表单可以提交')
}
async function paste(key:string,button='acc-submit'){
  await act(async()=>{(el('acc-key') as HTMLInputElement).value=key})
  await act(async()=>{el(button)!.click()})
  await until(settled,'这一步做完')
}
const mine=(v:LiveView)=>v.endpoints.find(e=>e.providerRef==='command-code-2')
const first=(v:LiveView)=>v.endpoints.find(e=>e.providerRef==='command-code')

describe('Command Code 已加入选路：再加一个账号，让 Smart Flash 一起用',()=>{
  it('正常 · 额度独立：说可以用了，宿主端多一条启用的线路、自成一组，DSH 里多一个账号和密钥',async()=>{
    const w=await boot({joined:true})
    await openFor()
    expect((el('acc-use-flash') as HTMLInputElement).checked).toBe(true)
    await paste(GOOD)
    expect(status()).toBe('已加上「Command Code 2」。密钥已通过检查，可以用了。')
    const v=await w.view(),a=mine(v),b=first(v)
    expect(a).toMatchObject({route:b!.route,enabled:true,state:'ready',status:{kind:'ok'}})
    expect(v.endpointPlan.endpoints.find(e=>e.id===a!.id)!.group).not.toBe(v.endpointPlan.endpoints.find(e=>e.id===b!.id)!.group)
    expect(w.host.providers()['command-code-2']).toMatchObject({baseURL:CC_BASE,apiKeyEnv:'COMMAND_CODE_2_API_KEY'})
    expect(w.usage.some(u=>u.endsWith(GOOD.slice(-4)))).toBe(true)
  })

  it('正常 · 共用额度：新线路进同一组',async()=>{
    const w=await boot({joined:true})
    await openFor()
    const radios=document.querySelectorAll<HTMLInputElement>('[role=radiogroup] input')
    await act(async()=>{radios[1]!.click()})
    await paste(GOOD)
    const v=await w.view(),plan=v.endpointPlan
    expect(plan.endpoints.find(e=>e.providerRef==='command-code-2')!.group).toBe(plan.endpoints.find(e=>e.providerRef==='command-code')!.group)
  })

  it.each([
    ['offline','「Command Code 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。'],
    ['503','「Command Code 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。'],
    ['exhausted','已加上「Command Code 2」。额度用完，暂时不会用它。'],
  ] as const)('%s：表单上的话和宿主端状态对得上',async(m,text)=>{
    const mode={current:m as Mode}
    const w=await boot({joined:true,mode})
    await openFor()
    await paste(GOOD)
    expect(status()).toBe(text)
    const a=mine(await w.view())
    expect(a?.enabled).toBe(true)
    // 没读到：不能说成可用或用完；用完：面板也说用完。
    if(m==='exhausted')expect(a?.status?.kind).toBe('quota')
    else expect(['unread','stale']).toContain(a?.status?.kind)
  })

  it('密钥无效 → 重贴好的：只重试密钥，不多加账号，最后可以用了',async()=>{
    const w=await boot({joined:true})
    await openFor()
    await paste(BAD)
    expect(status()).toBe('「Command Code 2」已加上，但密钥没通过检查。请重新贴一次，并确认开通了订阅；不想加了就点「撤销这次添加」。')
    expect(el('acc-retry-key')).not.toBeNull()
    await paste(GOOD,'acc-retry-key')
    expect(status()).toBe('已加上「Command Code 2」。密钥已通过检查，可以用了。')
    const v=await w.view()
    expect(v.endpoints.filter(e=>e.providerRef?.startsWith('command-code-')).length).toBe(1)
    expect(mine(v)).toMatchObject({enabled:true,status:{kind:'ok'}})
  })

  it('密钥无效 → 撤销这次添加：DSH 里的账号、密钥、Smart Flash 的线路都不留',async()=>{
    const w=await boot({joined:true})
    await openFor()
    await paste(BAD)
    await act(async()=>{el('acc-discard')!.click()})
    await until(settled,'撤销做完')
    expect(status()).toBe('已撤销，「Command Code 2」没有加上，密钥也删了。')
    expect(Object.hasOwn(w.host.providers(),'command-code-2')).toBe(false)
    expect(mine(await w.view())).toBeUndefined()
    expect(first(await w.view())?.enabled).toBe(true)
  })

  it('重名：起成已有账号的名字，不让提交',async()=>{
    await boot({joined:true})
    await openFor()
    const name=el('acc-name') as HTMLInputElement
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
    await act(async()=>{set.call(name,'command code');name.dispatchEvent(new Event('input',{bubbles:true}))})
    expect(said(document.querySelector('.sfl-acc-err'))).toBe('已有同名的账号，请换个名称。')
    expect((el('acc-submit') as HTMLButtonElement).disabled).toBe(true)
  })

  it('连点两次提交：只写一次设置、只绑一次',async()=>{
    const w=await boot({joined:true})
    await openFor()
    const before=w.host.mutations.length
    await act(async()=>{(el('acc-key') as HTMLInputElement).value=GOOD;el('acc-submit')!.click();el('acc-submit')!.click()})
    await until(settled,'做完')
    expect(w.host.mutations.length-before).toBe(1)
    expect(w.sent.filter(k=>k==='bindAccount').length).toBe(1)
  })

  it('中途关掉（密钥没过时点「关闭」）再打开：不会自己又加一遍；账号在 Smart Flash 里标成密钥无效',async()=>{
    const w=await boot({joined:true})
    await openFor()
    await paste(BAD)
    await act(async()=>{el('acc-cancel')!.click()})
    expect(el('add-account-dialog')).toBeNull()
    const v=await w.view()
    expect(v.endpoints.filter(e=>e.providerRef==='command-code-2').length).toBe(1)
    expect(mine(v)?.status?.kind).toBe('key')
  })
})

describe('Command Code 在 DSH 里，但还没加入 Smart Flash（或加入后又关了）',()=>{
  it.each([[false,'没加入选路'],['off','加入后关了']] as const)('%s（%s）：勾着「也使用」点添加，表单要说清楚怎么接上，不能只叫人重试、重启',async joined=>{
    const w=await boot({joined})
    await openFor()
    // 勾选框默认勾着：用户照默认点「添加」。
    expect((el('acc-use-flash') as HTMLInputElement|null)?.checked).toBe(true)
    await paste(GOOD)
    const first=status()
    expect(Object.hasOwn(w.host.providers(),'command-code-2')).toBe(true)
    expect(mine(await w.view())).toBeUndefined()
    // 再点一次「只重试接入」：结果一样，说明重试本身接不上。
    await act(async()=>{el('acc-retry-flash')!.click()})
    await until(settled,'重试做完')
    expect(status()).toBe(first)
    expect(mine(await w.view())).toBeUndefined()
    // 用户看到的这句话里要有能做成的那一步：先到「管理线路和账号」把它加入选路（或打开）。
    expect(first).toMatch(/加入选路/)
    expect(first).not.toMatch(/重启 DSH/)
  })

  it('照着提示把第一个账号加入选路，回来点「只重试接入」就接上了',async()=>{
    const w=await boot({joined:false})
    await openFor()
    await paste(GOOD)
    await act(async()=>{el('acc-cancel')!.click()})
    await w.send({kind:'changePlan',change:{addProvider:'command-code'}})
    await act(async()=>{expect(openAddAccount()).toBe(true)})
    await until(()=>el('acc-retry-flash'),'接着上次没加完的')
    await act(async()=>{el('acc-retry-flash')!.click()})
    await until(settled,'重试做完')
    expect(status()).toBe('已加上「Command Code 2」。密钥已通过检查，可以用了。')
    expect(mine(await w.view())).toMatchObject({enabled:true,status:{kind:'ok'}})
  })
})

describe('同样两条路，换成 DSH 自己的设置服务（realSettings）',()=>{
  it('已加入选路：可以用了',async()=>{
    const w=await boot({joined:true,real:true})
    await openFor()
    await paste(GOOD)
    expect(status()).toBe('已加上「Command Code 2」。密钥已通过检查，可以用了。')
    expect(mine(await w.view())).toMatchObject({enabled:true,state:'ready',status:{kind:'ok'}})
  })
  it('没加入选路：说清楚先加入选路',async()=>{
    await boot({joined:false,real:true})
    await openFor()
    await paste(GOOD)
    expect(status()).toMatch(/加入选路/)
  })
})
