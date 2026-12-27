// @vitest-environment jsdom
/**
 * 0.4.27 · 线路和账号的诊断跟等待说明说同一个原因（真实 Dock/面板，纯内存视图，不触网）：
 * - 账号在歇、原因是「刚出错」时判为线路故障，线路按钮、横幅和小条读屏句都不再说限流。
 * - 「被限流」照旧是限流，额度查询服务自己报 503 也不改口。
 * - 认证、余额、额度的原因不会变成线路故障，和「刚出错」谁排在前面无关。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,acct,cleanups,click,goUsed,makeView,mountDock,plan3,setViewport,statusesOf} from './fixture.tsx'
import {accountsOf,diagnoseRouteMeter} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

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

const KEY_BAD='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
/** 额度查询服务自己报 503，没有读数。 */
const QUERY_503={eligible:false,reason:'SERVICE_HTTP_503',checkedAt:T0-5_000} as const
/** 宿主对在歇线路的报法（lines.ts view()）：要人处理的是 fail、没有时间，其余是 cooldown 加恢复时间。 */
const rest=(reason:string)=>reason===KEY_BAD?{state:'cooldown',checkState:'fail',reason}
  :{state:'cooldown',checkState:'cooldown',reason,retryAtMs:T0+30_000,...reason==='被限流'?{retrySource:'router'}:{}}
const waiting={waiting:{reason:'rate_limited',route:'go',since:T0-10_000,until:T0+110_000}} as never

function single(reason:string|undefined,over:Partial<LiveViewExt>={}):LiveViewExt {
  const {endpointPlan}=makeView()
  return asLiveView(makeView({endpoints:statusesOf(endpointPlan,(reason===undefined?{}:{'go-1':rest(reason)}) as never),pick:'go',...over}))
}
/** 三个 Go 号：a、b、c 各自的原因，没写的正常。 */
function three(reasons:Record<string,string>,over:Partial<LiveViewExt>={},queryFails?:string):LiveViewExt {
  const plan=plan3()
  return asLiveView(makeView({
    endpointPlan:plan,pick:'go',
    endpoints:statusesOf(plan,Object.fromEntries(Object.entries(reasons).map(([k,r])=>[`go-${k}1`,rest(r)])) as never),
    accounts:[['a','主号'],['b','备用'],['c','三号']].map(([k,label])=>
      acct('go','go-'+k,label!,queryFails===k?QUERY_503 as never:goUsed(15,30,20),{usable:!(k! in reasons)})),
    ...over,
  }))
}
async function open(v:LiveViewExt) {
  const d=await mountDock(container,v)
  const spoken=d.trigger().getAttribute('aria-label')??''
  await click(d.trigger())
  const p=d.panel()!
  return {
    next:/下次用[^；]*/.exec(spoken)?.[0],
    route:(r='go')=>p.querySelector(`[data-sfl-route="${r}"]`)!.getAttribute('aria-label'),
    issue:p.querySelector('[data-sfl="actionable-issue"]')?.textContent??'',
    wait:p.querySelector('[data-sfl="waiting"]')?.textContent??'',
  }
}
const tags=(v:LiveViewExt)=>Object.fromEntries(accountsOf(v,'go',T0).map(a=>[a.label,a.diag.tag]))

describe('刚出错：线路按钮、横幅和等待说明一致',()=>{
  it('一个账号在歇，同屏都说线路故障，带恢复时间；排队时并进等待说明，横幅不再重复',async()=>{
    const s=await open(single('刚出错',{projection:waiting}))
    expect(s.wait).toMatch(/^正在排队，不用重发。OpenCode Go 线路故障（约 \d\d:\d\d:30 恢复，已等 10 秒）。/)
    expect(s.route()).toBe('OpenCode Go：线路故障')
    expect(s.next).toBe('下次用 OpenCode Go（线路故障）')
    expect(s.issue).toBe('')
    for(const fn of cleanups.splice(0))fn()
    expect((await open(single('刚出错'))).issue).toMatch(/^OpenCode Go 线路故障（约 \d\d:\d\d:30 恢复）排队的消息恢复后自动发。/)
  })

  it.each<[string,Partial<LiveViewExt>]>([
    ['还没读到用量',{meters:{}}],
    ['只有旧读数',{meters:{go:{...goUsed(15,30,20),stale:true} as never}}],
    ['额度查询也失败',{meters:{go:QUERY_503 as never}}],
  ])('%s：判断不变',(_name,over)=>{
    expect(diagnoseRouteMeter(single('刚出错',over),'go',T0)).toMatchObject({state:'unavailable',tag:'线路故障',tone:'warn',status:{kind:'fault',until:T0+30_000}})
  })
})

describe('被限流和正常账号不受影响',()=>{
  it('429 仍说限流',async()=>{
    const s=await open(single('被限流',{projection:waiting}))
    expect(s.wait).toMatch(/OpenCode Go 限流中（\d\d:\d\d:30 再试，/)
    expect(s.route()).toBe('OpenCode Go：限流中')
    expect(s.next).toBe('下次用 OpenCode Go（限流中）')
    expect(s.issue).toBe('')
    for(const fn of cleanups.splice(0))fn()
    expect((await open(single('被限流'))).issue).toMatch(/^OpenCode Go 限流中（\d\d:\d\d:30 再试）/)
  })

  it('429 叠加额度查询 503：横幅也说限流，不说线路故障',async()=>{
    const s=await open(single('被限流',{projection:waiting,meters:{go:QUERY_503 as never}}))
    expect(s.wait).toMatch(/OpenCode Go 限流中（\d\d:\d\d:30 再试，/)
    expect(s.wait).not.toContain('线路故障')
    expect(s.route()).toBe('OpenCode Go：限流中')
    expect(s.issue).toBe('')
    for(const fn of cleanups.splice(0))fn()
    const idle=await open(single('被限流',{meters:{go:QUERY_503 as never}}))
    expect(idle.issue).toMatch(/^OpenCode Go 限流中（\d\d:\d\d:30 再试）/)
    expect(idle.issue).not.toContain('线路故障')
  })

  it('正常账号仍是可用，没有横幅',async()=>{
    const s=await open(single(undefined))
    expect(s.route()).toBe('OpenCode Go：可用')
    expect(s.issue).toBe('')
  })
})

describe('多个账号各说各的，汇总不漏',()=>{
  it('出错、限流（额度查询 503）、正常各一个',async()=>{
    for(const reasons of [{a:'刚出错',b:'被限流'},{b:'刚出错',a:'被限流'}]){
      const v=three(reasons,{},reasons.a==='被限流'?'a':'b')
      expect(tags(v)).toEqual({三号:'可用',主号:reasons.a==='刚出错'?'线路故障':'限流中',备用:reasons.b==='刚出错'?'线路故障':'限流中'})
      const s=await open(v)
      expect(s.route()).toBe('OpenCode Go：1/3 线路故障、1/3 限流中')
      for(const fn of cleanups.splice(0))fn()
    }
  })

  it('三个都出错：整条线是线路故障',async()=>{
    const reasons={a:'刚出错',b:'刚出错',c:'刚出错'}
    const s=await open(three(reasons,{projection:waiting}))
    expect(s.route()).toBe('OpenCode Go：线路故障')
    expect(s.wait).toMatch(/^正在排队，不用重发。OpenCode Go 线路故障（约 \d\d:\d\d:30 恢复，/)
    expect(s.issue).toBe('')
    for(const fn of cleanups.splice(0))fn()
    expect((await open(three(reasons))).issue).toMatch(/^OpenCode Go 线路故障/)
  })

  it('两条线一条出错、一条限流：自动把两个原因都说出来',async()=>{
    const {endpointPlan}=makeView()
    const s=await open(asLiveView(makeView({endpoints:statusesOf(endpointPlan,{'go-1':rest('刚出错'),'ollama-1':rest('被限流')} as never)})))
    expect(s.route('auto')).toBe('自动：线路故障、限流中')
  })
})

describe('认证、余额、额度的原因不改成线路故障',()=>{
  it.each([[KEY_BAD,'密钥无效'],['余额不足','余额不足'],['额度用完','额度用完']])('%s 照旧',(reason,tag)=>{
    expect(diagnoseRouteMeter(single(reason),'go',T0).tag).toBe(tag)
    expect(tags(three({a:reason,b:'刚出错'}))).toEqual({主号:tag,备用:'线路故障',三号:'可用'})
  })

  it('同一条线上还有别的原因时，整条线说最快会好的那个，一样快就不归给刚出错；和先后无关',()=>{
    for(const [reason,tag] of [['余额不足','线路故障'],['额度用完','额度用完'],['被限流','限流中']] as const)
      for(const [a,b] of [[reason,'刚出错'],['刚出错',reason]] as const)
        expect(diagnoseRouteMeter(three({a,b,c:'刚出错'}),'go',T0),a+' + '+b).toMatchObject({tag})
  })
})
