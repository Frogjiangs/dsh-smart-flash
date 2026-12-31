// @vitest-environment jsdom
import {act,type ReactElement} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {QuotaBlock} from '../../../subscription/client-home-parts.tsx'
import {quotaLines} from '../../../subscription/client-quota.ts'
import {routeReasonName} from '../../../subscription/client-live-sections.tsx'
import {makeView} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'
import {PlanGuideDetails,PlanSummary} from '../../../subscription/client-plan-guide.tsx'
import {RouteBillingNotices} from '../../../subscription/client-consent.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {getCatalogProfile} from '../../../subscription/profiles/catalog-0615.mjs'
import {allowanceEstimate} from '../../../subscription/receipt-allowance.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const tc='tencent-tokenhub-personal',flash='deepseek-v4.1-flash-1214'
let root:Root,box:HTMLDivElement
const field=(name:string)=>box.querySelector<HTMLElement>('[data-sfl="'+name+'"]')
const read=(name:string)=>field(name)?.textContent??''
beforeEach(()=>{
  box=document.createElement('div')
  document.body.appendChild(box)
  root=createRoot(box)
  vi.useFakeTimers()
  vi.setSystemTime('2026-12-30T02:00:00Z')
})
afterEach(()=>{
  act(()=>root.unmount())
  box.remove()
  resetLocaleForTests()
  vi.useRealTimers()
})
function render(element:ReactElement){
  act(()=>root.render(element))
  const details=field('plan-details') as HTMLDetailsElement|null
  if(details&&!details.open)act(()=>{
    details.open=true
    details.dispatchEvent(new Event('toggle'))
  })
}

for(const lang of ['zh','en'] as const){
  const en=lang==='en'
  it(lang+' · keeps the fee but does not show Flash prices for a flat-rate Tencent model',()=>{
    setLocale(lang)
    for(const model of ['hy4-flash','glm-5.4','kimi-k3.1-pro','minimax-m4','mimo-v2.6-flash','step-5']){
      for(const card of [<RouteBillingNotices route={tc} model={model}/>,<PlanGuideDetails route={tc} model={model}/>]){
        render(card)
        expect(read('plan-fees')).toContain('¥39')
        expect(field('plan-rates'),model).toBeNull()
        expect(read('plan-time')).toMatch(en?/all.day.*×1/i:/全天.*×1/)
        expect(read('plan-reference')).toContain(model)
        expect(read('plan-reference')).toMatch(en?/rate.*unconfirmed|no verified.*rate/i:/单价.*未核实|未核实.*单价/)
      }
    }
    render(<PlanGuideDetails route={tc} model={flash}/>)
    expect(read('plan-rates')).toContain('¥0.04')
    expect(read('plan-time')).toContain('×2')
  })
  it(lang+' · keeps the Flash example separate from a working model without verified prices',()=>{
    setLocale(lang)
    for(const model of ['glm-5.3','glm-5.4']){
      render(<RouteBillingNotices route="go" model={model}/>)
      expect(field('plan-fees')).toBeTruthy()
      expect(field('plan-rates')).toBeNull()
      expect(read('plan-details')).not.toMatch(/×[12]|本套餐未收录|does not list/i)
      expect(read('plan-time')).toMatch(en?/unconfirmed|no (confirmed|verified)/i:/未核实/)
      expect(read('plan-model')).toContain(model)
      const other=field('plan-example') as HTMLDetailsElement
      expect(other?.textContent).toContain('deepseek-v4.1-flash')
      expect(other?.textContent).toMatch(en?/example|reference model/i:/参考型号|为例/)
      act(()=>{other.open=true;other.dispatchEvent(new Event('toggle'))})
      expect(other.textContent).toContain('×2')
      expect(other.textContent).toContain('US$0.15')
    }
    for(const model of ['minimax-m4','minimax-m3.1-flash']){
      render(<RouteBillingNotices route="minimax-m-plan-global" model={model}/>)
      expect(read('plan-time')).toMatch(en?/no confirmed/i:/未核实/)
      expect(read('plan-details')).not.toMatch(/×2|本套餐未收录|does not list/i)
      expect(read('plan-model').toLowerCase()).toContain(model)
      expect(read('plan-example')).toContain('DeepSeek-Flash')
    }
    render(<RouteBillingNotices route="stepfun-step-plan-cn" model="step-5"/>)
    expect(read('plan-time')).toMatch(en?/estimated/i:/预估/)
    expect(read('plan-reference')).not.toMatch(en?/reference model/i:/参考型号/)
    render(<PlanGuideDetails route="go" model="unrecognized-account-model"/>)
    expect(field('plan-rates')).toBeNull()
    expect(read('plan-reference')).not.toContain('unrecognized-account-model')
  })
  it(lang+' · omits empty examples, keeps a useful schedule and displays only public model IDs',()=>{
    setLocale(lang)
    for(const route of ['synthetic','chutes-subscription','venice-subscription','zenmux-builder','volcengine-ark-coding','volcengine-ark-agent']){
      render(<RouteBillingNotices route={route} model="glm-5.3"/>)
      expect(field('plan-example'),route).toBeNull()
      expect(read('plan-model'),route).toContain('glm-5.3')
    }
    for(const route of ['mimo-sgp','mimo-cn-personal','mimo-ams']){
      render(<RouteBillingNotices route={route} model="glm-5.3"/>)
      const sample=field('plan-example') as HTMLDetailsElement
      expect(sample,route).toBeTruthy()
      act(()=>{sample.open=true;sample.dispatchEvent(new Event('toggle'))})
      expect(sample.textContent).toMatch(/0\.8/)
    }
    render(<RouteBillingNotices route="go" model="local-private-model"/>)
    expect(read('plan-details')).not.toContain('local-private-model')
  })
  it(lang+' · matches menu aliases without guessing the multiplier for a previous subscription',()=>{
    setLocale(lang)
    render(<RouteBillingNotices route="go" model="flash-1214"/>)
    expect(read('plan-time')).toContain('×2')
    expect(read('plan-rates')).toContain('US$0.15')
    expect(field('plan-example')).toBeNull()
    render(<RouteBillingNotices route="ollama" model="glm-5.3"/>)
    expect(read('plan-data-date')).not.toContain('2026-12-15')
    expect(read('plan-data-date')).toContain('2026-12-28')
    expect(read('plan-links-date')).toContain('2026-12-15')
    expect(read('plan-links-date')).toMatch(en?/links/i:/链接/)
    vi.setSystemTime('2027-03-15T02:00:00Z')
    expect(routeReasonName('peak')).toMatch(en?/peak/i:/避峰|高峰/)
    expect(routeReasonName('peak')).not.toMatch(/[12]×|×[12]/)
  })
  it(lang+' · distinguishes discount uncertainty from missing unit prices and does not guess receipt time',()=>{
    const at=Date.parse('2026-12-30T00:59:50Z')
    const item={route:tc,model:flash,at,endedAt:at+30_000,state:'ok',input:100,output:50,cacheRead:30}
    const r=allowanceEstimate(item,lang)!
    expect(r.summary).toMatch(/×1.*×2/)
    expect(r.basis).toMatch(en?/discount/i:/优惠|折扣/)
    expect(r.basis).toMatch(en?/recei(ve|pt)/i:/收到|接收/)
    expect(r.basis).not.toMatch(en?/incomplete|[$¥]/i:/单价不全|[$¥]/)
    const same=allowanceEstimate({...item,endedAt:at+1000},lang)!
    expect(same.summary).toContain('×1')
    expect(same.summary).not.toContain('×2')
    expect(same.basis).toMatch(en?/discount/i:/优惠|折扣/)
  })
  it(lang+' · warns individual Ollama users as well as Team admins before setup',()=>{
    const note=getCatalogProfile('ollama')?.intro?.planNote?.[lang]
    expect(note).toMatch(/Auto-reload/i)
    expect(note).toMatch(en?/purchased|bought/i:/另购|另外买/)
  })
}

for(const lang of ['zh','en'] as const){
  const en=lang==='en'
  it(lang+' · stops quoting expired data without removing key and usage links',()=>{
    setLocale(lang)
    vi.setSystemTime('2027-03-14T23:59:59Z')
    render(<PlanGuideDetails route="go"/>)
    expect(read('plan-rates')).toContain('US$0.15')
    expect(read('plan-time')).not.toContain('GMT')
    act(()=>vi.advanceTimersByTime(1000))
    expect(read('plan-reference')).toMatch(en?/outdated|expired/i:/过期/)
    expect(read('plan-reference')).toContain('2026-12-15')
    expect(read('plan-reference')).toContain('90')
    expect(field('plan-reference')?.querySelector('a')).toBeTruthy()
    expect(read('plan-reference')).not.toMatch(/US\$|×[12]/)
    expect(field('plan-time')).toBeNull()
    render(<PlanGuideDetails route="go" embedded/>)
    expect(field('plan-rates')).toBeNull()
    expect(field('plan-fees')).toBeNull()
    render(<PlanSummary route="go"/>)
    expect(read('plan-time')).toMatch(en?/outdated|expired/i:/过期/)
    expect(read('plan-time')).not.toContain('×')
    render(<PlanGuideDetails route="ollama"/>)
    expect(read('plan-rates')).toContain('US$0.15')
    vi.setSystemTime('2027-03-28T12:00:00Z')
    act(()=>{window.dispatchEvent(new Event('pageshow'))})
    expect(read('plan-reference')).toMatch(en?/outdated|expired/i:/过期/)
    expect(read('plan-reference')).toContain('2026-12-28')
    expect(field('plan-rates')).toBeNull()
    vi.setSystemTime('2027-03-16T16:00:00Z')
    act(()=>{window.dispatchEvent(new Event('focus'))})
    expect(read('plan-rates')).toContain('US$0.15')
  })
  it(lang+' · marks outdated peak data on the home screen while preserving peak avoidance',()=>{
    setLocale(lang)
    const now=Date.parse('2027-03-15T02:00:00Z')
    vi.setSystemTime(now)
    const view=served(makeView(),now)
    const ch=view.channels.find(c=>c.id==='go')!
    ch.peakMultiplier=2
    ch.peakEndsAt=now+7200000
    const line=quotaLines(view,now).find(l=>l.route==='go')!
    expect(line.peak).toBe(true)
    line.accounts[0]!.idleReason='peak-2x'
    render(<QuotaBlock line={line} openManage={()=>{}}/>)
    expect(read('peak-badge')).toMatch(en?/outdated|expired/i:/过期/)
    expect(read('peak-badge')).not.toMatch(/×|\d\d:\d\d/)
    expect(field('peak-badge')?.getAttribute('aria-label')).toMatch(en?/avoid/i:/避峰/)
    expect(box.textContent).not.toMatch(/现在用量按 2 倍算|usage currently counts/i)
  })
}
