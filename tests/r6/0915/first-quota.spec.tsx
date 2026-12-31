// @vitest-environment jsdom
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {QuotaBlock} from '../../../subscription/client-home-parts.tsx'
import {nextQuotaNote,quotaLines} from '../../../subscription/client-quota.ts'
import {DEFAULT_REGISTRY} from '../../../subscription/channels.ts'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {cleanups,click,makeView,mountDock,setViewport,T0} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let box:HTMLDivElement
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(T0)
  setViewport(1024,720)
  setLocale('zh')
  box=document.body.appendChild(document.createElement('div'))
})
afterEach(()=>{
  cleanups.splice(0).forEach(cleanup=>cleanup())
  box.remove()
  resetLocaleForTests()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each(['zh','en'] as const)('announces the selected peak account and quota in both the preview and Auto description (%s)',async lang=>{
  setLocale(lang)
  const nextAuto={route:'go',group:'go-main',label:'Demo Go',reason:'本月还剩 80%，剩得最多'}
  const live=await mountDock(box,makeView({nextAuto,autoMayBill:true}))
  await click(live.trigger())
  const panel=live.panel()!
  const hint=panel.querySelector('[data-sfl="auto-next"]')!.textContent!
  const note=lang==='zh'?/当前高峰.*套餐额度.*2 倍/:/Peak now.*2×.*quota/i
  expect(hint).toContain('Demo Go')
  expect(hint).toMatch(note)
  expect(panel.querySelector('[data-sfl="pick-seg"] .sfl-sr')?.textContent).toMatch(note)
  expect(hint).toMatch(lang==='zh'?/可能从官方余额扣费/:/may charge your official balance/i)
  expect(live.sent.every(c=>c.kind==='read')).toBe(true)
})

it('does not borrow a high rate from an account that was not picked',async()=>{
  const live=await mountDock(box,makeView({nextAuto:{route:'ollama',group:'ollama-main',label:'Calm',reason:'按顺序'}}))
  await click(live.trigger())
  const text=live.panel()!.querySelector('[data-sfl="auto-next"]')!.textContent
  expect(text).toContain('Calm')
  expect(text).not.toMatch(/双倍|高峰|2 倍|2×/)
})

function accountLine(route:string,model?:string){
  const group=route+'-g'
  const view=served(makeView({
    endpointPlan:{revision:1,groups:[{route,id:group,label:'Demo',limit:2}],
      endpoints:[{id:'demo',route,group,providerRef:route,label:'Demo',limit:2,enabled:true}]},
    meters:{[route]:{eligible:true,checkedAt:Date.now()}},
    ...model?{model:{id:model,name:model}}:{},
  }),Date.now())
  const kind=DEFAULT_REGISTRY.get(route)?.catalog?.overageConsent
  if(kind)view.channels=view.channels.map(c=>({...c,overageConsent:{kind,confirmed:['demo']}}))
  const line=quotaLines(view,Date.now()).find(l=>l.route===route)!
  expect(line?.accounts.length).toBeGreaterThan(0)
  return line
}
function draw(route:string,model?:string){
  const line=accountLine(route,model)
  const root=createRoot(box)
  cleanups.push(()=>act(()=>root.unmount()))
  act(()=>root.render(<QuotaBlock line={line} openManage={()=>{}}/>))
  return ()=>box.querySelector('[data-sfl="plan-window"]')
}

it.each(['stepfun-step-plan-global','minimax-m-plan-global','tencent-tokenhub-personal','qwen-token-plan-individual-cn'])(
  'shows the next local boundary while the %s card is still off-peak',route=>{
    vi.useRealTimers()
    vi.useFakeTimers()
    vi.setSystemTime('2027-01-05T00:59:30Z')
    const field=draw(route)
    expect(field()?.textContent).toMatch(/平时.*×1.*进入高峰/)
    expect(field()?.querySelector('time')?.dateTime).toBe('2027-01-05T01:00:00.000Z')
    act(()=>vi.advanceTimersByTime(30_000))
    expect(field()?.textContent).toMatch(/2× 峰时套餐扣额.*恢复平时/)
  })

it('does not show a confirmed schedule for an unverified model',()=>{
  vi.setSystemTime('2027-01-05T02:00:00Z')
  const field=draw('qwen-token-plan-individual-cn','unverified-model')
  expect(field()?.textContent??'').not.toMatch(/2× 峰时套餐扣额|套餐扣额 ×1/)
  expect(field()?.querySelector('time')??null).toBeNull()
})

it.each(['zh','en'] as const)('never treats an unconfirmed holiday weight as the billed multiplier (%s)',lang=>{
  setLocale(lang)
  vi.setSystemTime('2027-01-01T02:00:00Z')
  const line=accountLine('tencent-tokenhub-personal')
  expect(line.peak).toBe(true)
  const hint=nextQuotaNote(line,Date.now())
  expect(hint).toMatch(lang==='zh'?/待核实/:/unconfirmed/i)
  expect(hint).not.toMatch(/×|双倍|2 倍/)
})

it('never claims a current rate after the sheet expires, even with a cached peak badge',()=>{
  vi.setSystemTime('2027-03-15T02:00:00Z')
  const line=accountLine('go')
  expect(nextQuotaNote(line,Date.now())).toMatch(/时段资料已过期/)
  expect(nextQuotaNote(line,Date.now())).not.toMatch(/×|双倍|2 倍/)
})
