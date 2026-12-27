// @vitest-environment jsdom
/**
 * 待批部分的考题：主面板账号行、小条、管理页账号行和组标题都写「线路故障」，限流的账号照旧写「限流中」。
 * 需要 client-health.ts 和 client-quota.ts 一起改，只改 client-live.tsx 时这份是红的。
 */
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,acct,cleanups,click,goUsed,makeView,mountDock,plan3,setViewport,statusesOf,visibleText} from './fixture.tsx'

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

const QUERY_503={eligible:false,reason:'SERVICE_HTTP_503',checkedAt:T0-5_000} as never
const rest=(reason:string)=>({state:'cooldown',checkState:'cooldown',reason,retryAtMs:T0+30_000})
function three(reasons:Record<string,string>,queryFails?:string):LiveViewExt {
  const plan=plan3()
  return asLiveView(makeView({
    endpointPlan:plan,pick:'go',
    endpoints:statusesOf(plan,Object.fromEntries(Object.entries(reasons).map(([k,r])=>[`go-${k}1`,rest(r)])) as never),
    accounts:[['a','主号'],['b','备用'],['c','三号']].map(([k,label])=>
      acct('go','go-'+k,label!,queryFails===k?QUERY_503:goUsed(15,30,20),{usable:!(k! in reasons)})),
  }))
}
async function read(v:LiveViewExt) {
  const d=await mountDock(container,v)
  const chip=d.trigger().textContent??'',spoken=d.trigger().getAttribute('aria-label')??''
  await click(d.trigger())
  const line=visibleText(d.panel()!.querySelector('[data-sfl-line="go"]')!)
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  const go=d.panel()!.querySelector('[data-sfl-parent="go"]')!
  const manage=Object.fromEntries(['a','b','c'].map(k=>{
    const row=go.querySelector(`[data-sfl-group-edit="go-${k}"] .sfl-acct-line`)!
    return [k,[row.querySelector('[data-sfl="endpoint-status"]')?.textContent,row.querySelector('.sfl-acct-note')?.textContent??'']]
  }))
  return {chip,spoken,line,manage,summary:go.querySelector('[data-sfl="parent-summary"]')!.textContent}
}

it('出错、限流（额度查询 503）、正常：主面板、小条和管理页各写各的',async()=>{
  const s=await read(three({a:'刚出错',b:'被限流'},'b'))
  expect(s.line).toMatch(/主号线路故障 · 约 \d\d:\d\d:30 恢复/)
  expect(s.line).toMatch(/备用限流中 · 约 \d\d:\d\d:30 恢复/)
  expect(s.spoken).toMatch(/主号：线路故障 · 约 \d\d:\d\d:30 恢复；.*备用：限流中 · 约/)
  expect(s.chip).toContain('主号 线路故障')
  expect(s.manage.a).toEqual(['线路故障',expect.stringMatching(/^约 \d\d:\d\d:30 恢复$/)])
  expect(s.manage.b).toEqual(['限流中',expect.stringMatching(/^约 \d\d:\d\d:30 恢复$/)])
  expect(s.manage.c![0]).toBe('可用')
  expect(s.summary).toBe('3 个账号 · 1 个线路故障 · 1 个限流中')
})

it('三个都出错：同屏没有一处写限流',async()=>{
  const s=await read(three({a:'刚出错',b:'刚出错',c:'刚出错'}))
  expect(s.chip).toContain('3 个线路故障')
  expect(s.summary).toBe('3 个账号 · 3 个线路故障')
  for(const text of [s.chip,s.spoken,s.line,JSON.stringify(s.manage)])expect(text).not.toContain('限流')
})

it('只有限流时和原来一样',async()=>{
  const s=await read(three({a:'被限流',b:'被限流'}))
  expect(s.chip).toContain('2 个限流中')
  expect(s.summary).toBe('3 个账号 · 2 个限流中')
  for(const text of [s.chip,s.spoken,s.line,JSON.stringify(s.manage)])expect(text).not.toContain('线路故障')
})
