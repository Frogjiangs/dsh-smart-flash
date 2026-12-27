// @vitest-environment jsdom
/**
 * 0.4.30 · 在等什么、还要多久，首屏只说一次。
 * - 用真实路由（Lines）排出六种等待，再打开真实面板：首屏只有一句，整句锁住。宿主只给事实，句子由 formatWaitingText 拼。
 * - 要人动手的提示照旧，一条一题。
 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan,EndpointStore} from '../../../src/endpoints.ts'
import {asLiveView,clock,recoverTime,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {changePlan} from '../../../subscription/plan-change.ts'
import {liteRouter} from '../lite-router.ts'
import {T0,cleanups,click,defaultPlan,describedText,fakeDirectory,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,setViewport,statusesOf,tick} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const part=(name:string)=>document.body.querySelector<HTMLElement>(`[data-sfl="panel"] [data-sfl="${name}"]`)
async function open(view:LiveViewExt,opts:Parameters<typeof mountDock>[2]={}){
  const dock=await mountDock(container,asLiveView(view),opts)
  await click(dock.trigger())
  return dock
}
/** 首屏上每一处在讲等待的话。额度表里各账号自己的状态不算。 */
const said=()=>[...document.body.querySelectorAll<HTMLElement>(
  '[data-sfl="pick-section"] p,[data-sfl="pick-section"] .sfl-callout,[data-sfl="session-facts"] p')]
  .map(e=>e.textContent!).filter(t=>/在等|等待|排队|空位|空出|用完|限流|冷却|恢复|在歇|首选/.test(t))
function expectOnce(text:string):void {
  expect(said()).toEqual([text])
  // 就在线路按钮下面，窄窗口不用往下找。
  expect(part('waiting')!.previousElementSibling!.contains(part('pick-seg'))).toBe(true)
}

describe('真实路由排出来的等待，首屏只有一句',()=>{
  const plan=(...rows:[id:string,route:'go'|'ollama',label:string,providerRef:string][]):EndpointPlan=>({
    revision:1,
    groups:rows.map(([id,route,label])=>({id:id+'-g',route,label,limit:1})),
    endpoints:rows.map(([id,route,label,providerRef])=>({id,route,group:id+'-g',label,limit:1,enabled:true,providerRef})),
  })
  const GO=['go-1','go','主号','opencode-go'] as const,GO2=['go-2','go','备用','opencode-go-2'] as const
  const OLLAMA=['ol-1','ollama','Ollama 1','ollama-cloud'] as const,OLLAMA2=['ol-2','ollama','备用','ollama-cloud-2'] as const
  const router=(p:EndpointPlan,check?:Parameters<typeof liteRouter>[1])=>{
    const lines=liteRouter({read:()=>structuredClone(p),save:(n:EndpointPlan)=>n} as unknown as EndpointStore,check)
    cleanups.push(()=>lines.dispose())
    return lines
  }
  type Router=ReturnType<typeof router>
  const sig=()=>new AbortController().signal
  const ask=(lines:Router,provider?:string,options:object={primary:true})=>{
    void lines.acquire('me',sig(),provider,undefined,options).catch(()=>{})
  }
  const hold=(lines:Router,provider:string)=>lines.acquire('other',sig(),undefined,undefined,
    {excludeEndpoints:lines.endpointPlan().endpoints.filter(e=>e.providerRef!==provider).map(e=>e.id)})
  /** 插件入口也是这样拼的（index.ts）。 */
  const seen=(lines:Router):LiveViewExt=>JSON.parse(JSON.stringify({
    ...lines.view('me'),projection:{waiting:lines.waiting('me'),waitDetail:lines.waitDetail('me')}}))

  const HEAD='正在排队，不用重发。',COOL='。不想等可点「停止生成」'

  it('一、新对话排队：也不再说下一个新对话同样要等',async()=>{
    const lines=router(plan(GO))
    await hold(lines,'opencode-go')
    ask(lines)
    const v=seen(lines)
    expect(v.nextAuto?.reason).toContain('都在忙')
    await open(v)
    expectOnce(HEAD+'OpenCode Go 已满（排第 1 位，已等 1 秒）')
  })

  /** 本会话已经在「备用」上答过一次。 */
  const homed=async()=>{
    const lines=router(plan(GO,GO2))
    const first=await hold(lines,'opencode-go'),mine=await lines.acquire('me',sig(),undefined,undefined,{primary:true})
    expect(mine.endpointId).toBe('go-2')
    mine.admit!()
    mine.finish({state:'ok'})
    first.finish({state:'ok'})
    return lines
  }

  /** 隔离商（Ollama）会话已经在「备用」上答过一次（Go 为 0s 共享自由池不再干等，见 INV-02c）。 */
  const homedOllama=async()=>{
    const lines=router(plan(OLLAMA,OLLAMA2))
    const first=await hold(lines,'ollama-cloud'),mine=await lines.acquire('me',sig(),undefined,undefined,{primary:true})
    expect(mine.endpointId).toBe('ol-2')
    mine.admit!()
    mine.finish({state:'ok'})
    first.finish({state:'ok'})
    return lines
  }

  it('二、等本会话的账号：哪个号、排第几、多久、到时能换、会不会付费',async()=>{
    const lines=await homedOllama()
    await hold(lines,'ollama-cloud-2')
    ask(lines)
    expect(lines.waitDetail('me')).toEqual({position:1,ahead:0,waitsFor:{endpointId:'ol-2',until:T0+15_000}})
    await open(seen(lines))
    expectOnce(HEAD+`原账号 Ollama Cloud · 备用 已满（排第 1 位，已等 1 秒）。到 ${clock(T0+15_000,true)} 还没空位，就换有空位的订阅`)
  })

  it('手选了线路，等的仍是本会话的账号，照样说得出是哪个',async()=>{
    const lines=await homedOllama()
    await hold(lines,'ollama-cloud-2')
    lines.pick('me','ollama','user')
    ask(lines)
    expect(seen(lines).preferredEndpoint).toBeUndefined()
    await open(seen(lines))
    expectOnce(HEAD+`原账号 Ollama Cloud · 备用 已满（排第 1 位，已等 1 秒）。到 ${clock(T0+15_000,true)} 还没空位，就换有空位的订阅`)
  })

  it('只有一个账号时，不说到点可换',async()=>{
    const lines=router(plan(GO))
    const mine=await lines.acquire('me',sig(),undefined,undefined,{primary:true})
    mine.admit!()
    mine.finish({state:'ok'})
    await hold(lines,'opencode-go')
    ask(lines)
    expect(lines.waiting('me')).toMatchObject({accountWait:true})
    await open(seen(lines))
    expectOnce(HEAD+'OpenCode Go 已满（排第 1 位，已等 1 秒）')
  })

  it.each(['auto','go'])('四、限流（选的是 %s）：恢复时间在句子里，提示框不再重复',async pick=>{
    const lines=router(plan(GO))
    ;(await lines.acquire('other',sig())).finish({state:'refused',reason:'rate',retryMs:60_000})
    if(pick!=='auto')lines.pick('me',pick,'user')
    ask(lines)
    expect(lines.waiting('me')!.reason).toBe('rate_limited')
    await open(seen(lines))
    expectOnce(HEAD+`OpenCode Go 限流中（服务商要求等到 ${clock(T0+60_000,true)}，已等 1 秒）`+COOL)
  })

  it.each(['auto','go'])('五、额度用完（选的是 %s）：恢复时间只说一次',async pick=>{
    const lines=router(plan(GO),async()=>({route:'go',provider:'opencode-go',model:'m',baseURL:'https://x.invalid',account:'a',eligible:false,checkedAt:T0,
      windows:[{key:'rolling',percent:100,resetsAt:new Date(T0+3*3_600_000).toISOString(),status:'rate-limited'}]}))
    ;(await lines.acquire('other',sig())).finish({state:'refused',reason:'quota'})
    await new Promise(r=>setTimeout(r,20))
    if(pick!=='auto')lines.pick('me',pick,'user')
    ask(lines)
    expect(lines.waiting('me')!.reason).toBe('quota_reset')
    await open(seen(lines))
    expectOnce(HEAD+'OpenCode Go 额度用完，'+recoverTime(T0+3*3_600_000,T0)+'（已等 1 秒）'+COOL)
  })

  it('六、后台会话把最后一席留给你的对话：原账号有空位也不说在等它空出来',async()=>{
    const lines=await homed()
    await hold(lines,'opencode-go')
    ask(lines,undefined,{background:true})
    expect(lines.waitDetail('me')).toEqual({position:1,ahead:0,reserved:true})
    await open(seen(lines))
    expectOnce(HEAD+'最后 1 个订阅名额留给你的对话（排第 1 位，已等 1 秒）')
  })

  it('排队时改一格，回的是「已保存」，不是排队说明',async()=>{
    // 编辑器要求每条线至少留一行，用完整的默认配置，两条线各 1 路、都占满。
    const p=defaultPlan()
    const lines=router({...p,groups:p.groups.map(g=>({...g,limit:1})),endpoints:p.endpoints.map(e=>({...e,limit:1}))})
    await hold(lines,'opencode-go')
    await hold(lines,'ollama-cloud')
    ask(lines)
    expect(lines.waiting('me')).toBeTruthy()
    const dock=await open(seen(lines),{handler:cmd=>{
      if(cmd.kind==='changePlan')lines.save(changePlan(lines.endpointPlan(),cmd.change))
      return asLiveView(seen(lines))
    }})
    await click(part('endpoints')!)
    const alias=document.body.querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    act(()=>alias.focus())
    act(()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(alias,'工作号')
      alias.dispatchEvent(new Event('input',{bubbles:true}))
    })
    await act(async()=>{alias.blur();await tick()})
    expect(dock.sent.filter(c=>c.kind==='changePlan')).toHaveLength(1)
    expect(lines.endpointPlan().endpoints.some(e=>e.label==='工作号')).toBe(true)
    expect(lines.waiting('me'),'保存后仍在排队').toBeTruthy()
    expect(part('saved')!.textContent).toBe('已保存')
    expect(part('save-note')).toBeNull()
  })
})

const cool={state:'cooldown',checkState:'cooldown',retryAtMs:T0+60_000}
const LIMITED={reason:'rate_limited',route:'go',since:T0-10_000,until:T0+110_000}
const FULL={reason:'capacity',route:'go',since:T0-10_000,until:T0+110_000}
/** 手选 Go，它在歇；Ollama 能用。 */
const resting=(go:object,waiting:object=LIMITED,over:Partial<LiveViewExt>={}):LiveViewExt=>makeView({
  pick:'go',endpoints:statusesOf(defaultPlan(),{'go-1':{...cool,...go} as never}),projection:{waiting} as never,...over})
const box=()=>part('actionable-issue')

describe('提示框只在重复等待说明时收起',()=>{
  it('读数里就是额度用完，也只说一次',async()=>{
    await open(resting({reason:'额度用完'},{...LIMITED,reason:'quota_reset',until:T0+3_600_000},{
      meters:{go:goUsed(100,30,30),ollama:ollamaLeft(10)}}))
    expect(box()).toBeNull()
    expect(said()).toHaveLength(1)
  })
  it('线路故障和限流一样处理',async()=>{
    await open(resting({reason:'刚出错'}))
    expect(box()).toBeNull()
    expect(said()).toEqual([`正在排队，不用重发。OpenCode Go 线路故障（${recoverTime(T0+60_000,T0)}，已等 10 秒）。不想等可换线路，或点「停止生成」`])
  })
  it('没在排队时，限流提示和「切回自动」照旧',async()=>{
    await open(resting({reason:'被限流'},undefined as never,{projection:{} as never}))
    expect(box()!.textContent).toMatch(/^OpenCode Go 限流中（约 /)
    expect(part('issue-pick-auto')).toBeTruthy()
  })
  it('这句等待没说到额度用完，提示框就留着',async()=>{
    await open(resting({state:'full',retryAtMs:undefined,checkState:'ok'},FULL,{meters:{go:goUsed(100,30,30),ollama:ollamaLeft(10)}}))
    expect(part('waiting')!.textContent).not.toContain('额度用完')
    expect(box()!.textContent).toMatch(/^OpenCode Go 额度用完 · 约 /)
  })
})

describe('要人动手的提示，等待时一条不少',()=>{
  const KEY='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
  const stopped=(reason:string)=>resting({checkState:'fail',retryAtMs:undefined,reason})

  it('密钥失效：提示框和「去设置」都在',async()=>{
    await open(stopped(KEY))
    expect(box()!.textContent).toContain('密钥无效')
    expect(part('issue-settings')!.textContent).toBe('去设置')
  })
  it('等的是别的账号，密钥失效那个号的「去模型设置」仍在',async()=>{
    const p=defaultPlan()
    const plan={...p,groups:[...p.groups,{id:'go-b',route:'go',label:'备用',limit:2}],
      endpoints:[...p.endpoints,{id:'go-2',label:'备用',route:'go',group:'go-b',limit:2,enabled:true,providerRef:'opencode-go-2'}]} as EndpointPlan
    await open(makeView({endpointPlan:plan,projection:{waiting:LIMITED} as never,
      endpoints:statusesOf(plan,{'go-1':{state:'cooldown',checkState:'fail',reason:KEY},'go-2':{...cool,reason:'被限流'} as never}),
      accounts:[
        {route:'go',group:'go-main',label:'Go 主组',meter:{eligible:false,checkedAt:T0-5_000,reason:'SERVICE_HTTP_401'},limit:2,limitSource:'default',inFlight:0,usable:false},
        {route:'go',group:'go-b',label:'备用',meter:goUsed(1,2,3),limit:2,limitSource:'default',inFlight:0,usable:false},
      ]}))
    expect(part('waiting')).toBeTruthy()
    expect(part('credential-settings')!.textContent).toBe('去模型设置')
  })
  it('账号余额不足：要充值，不是等一等就好',async()=>{
    await open(resting({reason:'余额不足',retryAtMs:T0+6*3_600_000}))
    expect(box()!.textContent).toContain('余额不足')
  })
  it('只是读不到用量：会自动重试，账号行说清楚，不弹要人动手的提示',async()=>{
    await open(resting({state:'ready',checkState:'ok',retryAtMs:undefined},LIMITED,{
      meters:{go:{eligible:false,readFailed:true,checkedAt:T0-5_000,reason:'ETIMEDOUT'},ollama:ollamaLeft(10)}}))
    expect(box()).toBeNull()
    expect(document.body.querySelector('[data-sfl-account="go-main"] [data-sfl="account-word"]')!.textContent).toBe('待更新 · 没读到用量，会自动再查')
  })
  it('还没选智能订阅模型',async()=>{
    await open(resting({reason:'被限流'}),{directory:fakeDirectory(false)})
    expect(part('not-selected')).toBeTruthy()
  })
  it('选线失败',async()=>{
    const v=asLiveView(resting({reason:'被限流'}))
    await open(v,{handler:cmd=>{if(cmd.kind==='pick')throw Error('没切过去，请再试一次');return v}})
    await click(document.body.querySelector<HTMLElement>('[data-sfl-route="ollama"]')!)
    expect(part('pick-error')!.textContent).toContain('没切过去')
    expect(part('waiting')).toBeTruthy()
  })
  it('没能拦住睡眠',async()=>{
    await open(resting({reason:'被限流'},LIMITED,{keepAwake:{enabled:true,state:'failed'}}))
    expect(part('keep-awake-failed')).toBeTruthy()
  })
  it('订阅都用完、官方开着：下一句会扣费的提示框照样在',async()=>{
    const plan=planWithOfficial(true)
    await open(makeView({endpointPlan:plan,endpoints:statusesOf(plan),meters:{
      go:goUsed(100,30,30),ollama:ollamaLeft(0),'deepseek-api':{eligible:true,quotaUnknown:true,balanceCny:8,checkedAt:T0-5_000}},
    projection:{waiting:{reason:'quota_reset',since:T0-10_000,until:T0+3_600_000},waitDetail:{}} as never}))
    expect(box()!.textContent).toContain('下一条会用官方余额，会扣费')
  })
  it('刚关官方余额但没写进磁盘：这句不是等待说明，排队时也要看得到',async()=>{
    const message='官方余额已关闭，重启 DSH 也不会打开。设置还没存上，会自动再存。'
    await open(resting({reason:'被限流'},LIMITED,{message}))
    expect(part('host-note')!.textContent).toBe(message)
    expect(part('waiting')!.textContent).not.toContain('官方余额已关闭')
  })
})

describe('不排队时顺手改的三处',()=>{
  it('自动切回的说明照旧；干活时不再说拦着睡眠，管理页仍有状态',async()=>{
    const message='官方余额已关闭，这个会话已改回「自动」'
    await open(makeView({message,keepAwake:{enabled:true,state:'active'},
      endpoints:statusesOf(defaultPlan(),{'go-1':{inFlight:1,groupInFlight:1}})}))
    expect(part('host-note')!.textContent).toBe(message)
    expect(part('body')!.textContent).not.toContain('睡眠')
    await click(part('endpoints')!)
    expect(part('keep-awake-note')!.textContent).toContain('正在拦着电脑自动睡眠')
  })
  it.each([['默认额度组','OpenCode Go'],['默认账号','OpenCode Go'],['工作号','工作号']])(
    '下一个新对话：%s 写成 %s，读屏一致',async(label,shown)=>{
      await open(makeView({nextAuto:{route:'go',group:'go-main',label,reason:'有空位'}}))
      const text=`新对话先用 ${shown}：有空位`
      expect(part('auto-next')!.textContent).toBe(text)
      expect(describedText(document.body.querySelector('[data-sfl-route="auto"]')!)).toContain(text)
    })
  it('账号和线路同名只写一次',async()=>{
    const p=defaultPlan()
    const plan={...p,endpoints:p.endpoints.map(e=>e.id==='go-1'?{...e,label:'OpenCode Go'}:e)}
    const idle=await open(makeView({endpointPlan:plan,preferredEndpoint:'go-1'}))
    expect(part('session-account')!.textContent).toBe('本会话首选 OpenCode Go。空闲时不占名额。')
    idle.unmount()
    await open(makeView({endpointPlan:plan,preferredEndpoint:'go-1',projection:{waiting:FULL} as never}))
    expect(part('waiting')!.textContent!.split('OpenCode Go')).toHaveLength(2)
  })
})
