// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {beforeEach,afterEach,it,expect,vi} from 'vitest'
import {PlanGuideDetails,PlanSummary,keyPageFor} from '../../../subscription/client-plan-guide.tsx'
import {planHours} from '../../../subscription/plan-time.ts'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {CATALOG_SUBSCRIPTION_PLANS} from '../../../subscription/profiles/builtin.ts'
import {guideFor} from '../../../subscription/profiles/plan-guide.mjs'
import {quotaLines} from '../../../subscription/client-quota.ts'
import {QuotaBlock} from '../../../subscription/client-home-parts.tsx'
import {makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let root:Root,el:HTMLDivElement
const sel=(id:string)=>el.querySelector<HTMLElement>('[data-sfl="'+id+'"]')
beforeEach(()=>{
  el=document.createElement('div');document.body.append(el)
  root=createRoot(el);setLocale('zh')
  vi.useFakeTimers()
  vi.setSystemTime('2026-12-29T00:59:59.750Z')
})
afterEach(()=>{act(()=>root.unmount());el.remove();vi.useRealTimers();vi.unstubAllGlobals();resetLocaleForTests()})
const show=(route:string,model?:string)=>act(()=>root.render(<PlanSummary route={route} model={model}/>))

it('rolls over at the boundary and recovers after a suspended device or clock correction without a request',()=>{
  const fetch=vi.fn()
  vi.stubGlobal('fetch',fetch)
  show('go')
  expect(sel('plan-time')?.textContent).toContain('平时 · 额度 ×1')
  act(()=>{vi.advanceTimersByTime(249)})
  expect(sel('plan-time')?.textContent).toContain('×1')
  act(()=>{vi.advanceTimersByTime(1)})
  expect(sel('plan-time')?.textContent).toContain('高峰 · 额度 ×2')
  vi.setSystemTime('2027-01-02T06:03Z')
  act(()=>{window.dispatchEvent(new Event('pageshow'))})
  expect(sel('plan-time')?.textContent).toContain('×1')
  vi.setSystemTime('2027-01-04T06:03Z')
  act(()=>{document.dispatchEvent(new Event('visibilitychange'))})
  expect(sel('plan-time')?.textContent).toContain('×2')
  act(()=>setLocale('en'))
  expect(sel('plan-time')?.textContent).toContain('peak ends')
  expect(fetch).not.toHaveBeenCalled()
})
it('uses the selected model and provider rules for holiday and weekday windows',()=>{
  vi.setSystemTime('2027-01-01T02:00:00Z')
  show('stepfun-step-plan-cn','deepseek-v4.1-flash')
  expect(sel('plan-time')?.textContent).toContain('×1')
  show('stepfun-step-plan-cn','step-5')
  expect(sel('plan-time')?.textContent).toContain('×2')
  expect(sel('plan-time')?.textContent).toContain('预估')
  show('minimax-m-plan-cn','DeepSeek-Flash')
  expect(sel('plan-time')?.textContent).toContain('预估')
  show('minimax-m-plan-cn','MiniMax-M4')
  expect(sel('plan-time')?.textContent).toContain('未核实')
  expect(planHours('stepfun-step-plan-global')?.windows).toEqual(['09:00–12:00','14:00–18:00'])
  expect(planHours('ollama')?.windows).toEqual(['12:00–18:00'])
  expect(planHours('go')?.windows).toEqual(['01:00–04:00','06:00–10:00'])
  show('mimo-ams')
  expect(sel('plan-time')?.textContent).toContain('待核实')
})
it('explains which model has a holiday exception and how unconfirmed days affect new requests',()=>{
  vi.setSystemTime('2027-01-01T02:00:00Z')
  const detail=(route:string,model?:string)=>act(()=>root.render(<PlanGuideDetails route={route} model={model} embedded/>))
  detail('stepfun-step-plan-cn','deepseek-v4.1-flash')
  expect(sel('plan-hours')?.textContent).toMatch(/Flash.*法定节假日.*Step 5.*×2/)
  detail('stepfun-step-plan-global','step-5')
  expect(sel('plan-hours')?.textContent).toContain('节假日照常')
  expect(sel('plan-hours')?.textContent).not.toContain('旧版')
  detail('go')
  expect(sel('plan-hours')?.textContent).toContain('节假日照常')
  detail('synthetic')
  expect(sel('plan-hours')?.textContent).toContain('未核实')
  vi.setSystemTime('2027-02-04T10:00:00Z')
  show('stepfun-step-plan-cn')
  expect(sel('plan-time')?.textContent).toContain('下次变化待核实')
  vi.setSystemTime('2027-02-09T02:00:00Z')
  show('stepfun-step-plan-cn')
  expect(sel('plan-time')?.textContent).toMatch(/未核实.*节假日.*避峰.*×2/)
  show('qwen-token-plan-individual-cn')
  expect(sel('plan-time')?.textContent).toContain('避峰')
  show('stepfun-step-plan-cn','step-5')
  expect(sel('plan-time')?.textContent).not.toContain('待核实')
  act(()=>setLocale('en'))
  show('minimax-m-plan-global')
  expect(sel('plan-time')?.textContent).toContain('Peak avoidance')
  detail('stepfun-step-plan-cn')
  expect(sel('plan-hours')?.textContent).toMatch(/Flash.*holidays.*Step 5.*×2/)
})
it('separates recurring fees, units and token rates, and does not invent a zero price',()=>{
  const detail=(route:string)=>act(()=>root.render(<PlanGuideDetails route={route} embedded/>))
  detail('go')
  expect(sel('plan-fees')?.textContent).toContain('US$10/月')
  expect(sel('plan-fees')?.textContent).toContain('US$108/年')
  expect(sel('plan-fees')?.textContent).toContain('每人')
  expect(sel('plan-rates')?.textContent).toContain('US$0.003')
  expect(sel('plan-rates')?.textContent).toContain('US$0.006')
  expect(sel('plan-rates')?.textContent).toContain('未核实')
  detail('stepfun-step-plan-cn')
  expect(sel('plan-fees')?.textContent).toContain('¥99/月')
  detail('stepfun-step-plan-global')
  expect(sel('plan-fees')?.textContent).toContain('US$13.99/月')
  expect(sel('plan-fees')?.textContent).not.toContain('¥')
  detail('synthetic')
  expect(sel('plan-fees')?.textContent).toContain('没有核实')
  expect(sel('plan-rates')).toBeNull()
  detail('custom-5')
  expect(el.textContent).toBe('')
})
it('distinguishes estimated peak avoidance on the home page and drops an expired peak after wakeup',()=>{
  const now=Date.parse('2027-02-09T02:00:00Z')
  const view=served(makeView(),now)
  const go=view.channels.find(c=>c.id==='go')!
  go.peakMultiplier=2
  go.peakEndsAt=now+7200000
  const line=quotaLines({...view,model:{id:'deepseek-unverified',name:'Preview'}},now).find(l=>l.route==='go')!
  expect(line.peakEstimate).toBe(true)
  line.accounts[0]!.idleReason='peak-2x'
  act(()=>root.render(<QuotaBlock line={line} openManage={()=>{}}/>))
  expect(sel('peak-badge')?.textContent).toContain('估')
  expect(sel('peak-badge')?.getAttribute('aria-label')).toContain('避峰')
  expect(el.textContent).not.toContain('现在用量按 2 倍算')
  const official=quotaLines(view,now).find(l=>l.route==='go')!
  expect(official.peakEstimate).toBeFalsy()
  expect(quotaLines(view,go.peakEndsAt).find(l=>l.route==='go')?.peak).toBeFalsy()
})
for(const lang of ['zh','en'] as const){
  it(lang+' · lists confirmed prices, sources and usage for the selected account without duplicates',()=>{
    setLocale(lang)
    const en=lang==='en'
    const detail=(route:string,model?:string)=>act(()=>root.render(<PlanGuideDetails route={route} model={model} embedded/>))
    detail('tencent-tokenhub-personal')
    expect(sel('plan-missing')).toBeNull()
    const rates=sel('plan-rates')!
    expect(rates.textContent).toMatch(en?/20 credits/i:/20 积分/)
    expect(rates.textContent).toMatch(en?/promotion|discount/i:/优惠/)
    expect([...rates.querySelectorAll('td')].map(c=>c.textContent?.match(/¥[.\d]+/)?.[0])).toEqual(
      ['¥1','¥2','¥4','¥8','¥0.02','¥0.04',undefined,undefined])
    expect(el.querySelector('a[href$="/1823/130119"]')?.textContent).toBe(en?'Usage guide':'用量说明')
    expect(el.querySelector('a[href$="/1823/130060"]')?.textContent).toBe(en?'Pricing and usage rules':'价格与使用须知')
    expect(el.querySelectorAll('a[href$="/1823/130060"]')).toHaveLength(1)
    detail('zenmux-builder')
    expect(el.querySelector('a[href$="/platform/subscription"]')?.textContent).toBe(en?'Keys and usage':'密钥与用量')
    expect(sel('plan-missing')?.textContent).not.toMatch(/usage link|用量查询入口/)
    expect(sel('plan-missing')?.textContent).toMatch(/per million|每百万/)
    detail('nanogpt-subscription','deepseek-v4.1-flash-1214')
    expect(sel('plan-hours')?.textContent).toMatch(/v4-flash-latest/)
    expect(sel('plan-hours')?.textContent).toMatch(en?/1214.*unconfirmed/i:/1214.*未核实/)
    detail('nanogpt-subscription','deepseek/deepseek-v4-flash-latest:thinking')
    expect(sel('plan-hours')?.textContent).toContain('×1')
    expect(sel('plan-hours')?.textContent).not.toContain('1214')
    detail('mimo-ams')
    expect(sel('plan-reference')?.textContent).toMatch(en?/euro|EUR/i:/欧元/)
    detail('mimo-sgp')
    expect(sel('plan-reference')?.textContent).not.toMatch(/euro|EUR|欧元/i)
    detail('ollama')
    expect(sel('plan-fees')?.textContent).toContain('2026-12-28')
    expect(sel('plan-rates')?.textContent).toContain('2026-12-28')
  })
}

it('has one source for the current key page, keeps management keys separate and never builds links from input',()=>{
  for(const plan of CATALOG_SUBSCRIPTION_PLANS){
    const guide=guideFor(plan.route)!
    const key=guide.links.find(l=>l.kind==='key'&&l.direct)
    if(key)expect('https://'+plan.keyPage,plan.route).toBe(key.href)
    expect(keyPageFor(plan.route,plan.keyPage)).toBe(plan.keyPage)
    act(()=>root.render(<PlanGuideDetails route={plan.route} embedded/>))
    for(const link of el.querySelectorAll('a')){
      expect(link.protocol).toBe('https:')
      expect(link.rel).toMatch(/noopener/)
      expect(link.rel).toMatch(/noreferrer/)
    }
  }
  act(()=>root.render(<PlanGuideDetails route="zenmux-builder" embedded/>))
  const links=[...el.querySelectorAll('a')].map(a=>[a.textContent,a.href])
  expect(links).toContainEqual(['管理密钥','https://zenmux.ai/platform/management'])
})
