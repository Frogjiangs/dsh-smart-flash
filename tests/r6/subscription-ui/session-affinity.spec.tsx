// @vitest-environment jsdom
import {it,expect,afterEach,vi} from 'vitest'
import {T0,cleanups,click,makeView,mountDock,setViewport,visibleText} from './fixture.tsx'
import {clock,recoverTime,asLiveView} from '../../../subscription/client-live.tsx'
import {accountsOf,quotaLines} from './served.ts'
;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
afterEach(()=>{for(const fn of cleanups.splice(0))fn(); document.body.replaceChildren(); vi.restoreAllMocks()})
async function open(view:ReturnType<typeof makeView>){
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,720)
  const d=document.createElement('div')
  document.body.append(d)
  const dock=await mountDock(d,asLiveView(view))
  await click(dock.trigger())
  return dock.panel()!
}
it('短冷却显示到秒，不把 2 秒抬成下一分钟；较长时间和额度周期仍按分钟',()=>{
  const now=new Date(2026,11,21,13,45,10).getTime()
  for(const ms of [2000,58000,60000]){
    expect(recoverTime(now+ms,now)).toContain(clock(now+ms,true))
  }
  expect(recoverTime(now+300000,now)).toBe('约 13:50 恢复')
})
it('当前会话的优先账号只读展示，不冒充发出了请求，新会话建议仍独立',async()=>{
  const v=makeView()
  const ep=v.endpoints.find(e=>e.route==='ollama')!
  ep.label='工作账号 B'
  ep.inFlight=0
  v.pick='auto'
  v.preferredEndpoint=ep.id
  const panel=await open(v)
  const row=panel.querySelector('[data-sfl="session-account"]')!
  expect(row).toBeTruthy()
  expect(visibleText(row)).toMatch(/本会话.*工作账号 B/)
  expect(visibleText(row)).not.toMatch(/在跑|正在用|已发送/)
})
it('手选时没有自动绑定提示，未知接入点不暴露原始标识',async()=>{
  const v=makeView()
  v.pick='go'
  v.preferredEndpoint='unknown-account-id'
  const panel=await open(v)
  expect(panel.querySelector('[data-sfl="session-account"]')).toBeNull()
  expect(visibleText(panel)).not.toContain(v.preferredEndpoint)
})
it.each(['provider','router'] as const)('在同一账号使用对应的冷却来源 %s',source=>{
  const v=makeView()
  const ep=v.endpoints.find(e=>e.route==='go')!
  v.accounts=[{route:'go',group:ep.group,label:'工作账号',limit:2,inFlight:0,usable:false,limitSource:'default'}]
  Object.assign(ep,{retryAtMs:T0+2000,retrySource:source,state:'cooldown',checkState:'cooldown',reason:'被限流'})
  const view=asLiveView(v)
  const a=accountsOf(view,'go',T0)[0]!
  expect(a.diag.status).toEqual({kind:'rate',until:T0+2000,source})
  const text=JSON.stringify(quotaLines(view,T0))
  expect(text).toContain(source==='provider'?'服务商要求等到 '+clock(T0+2000,true):clock(T0+2000,true)+' 再试')
  expect(text).toContain(clock(T0+2000,true))
})
