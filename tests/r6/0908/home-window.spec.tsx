// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {QuotaBlock} from '../../../subscription/client-home-parts.tsx'
import {quotaLines} from '../../../subscription/client-quota.ts'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {cleanups,click,makeView,mountDock,planWithOfficial} from '../subscription-ui/fixture.tsx'
import {served} from '../subscription-ui/served.ts'

const BEFORE='2026-12-29T00:59:59.750Z', START='2026-12-29T01:00:00.000Z'
const END='2026-12-29T04:00:00.000Z', OLLAMA_START='2026-12-29T12:00:00.000Z'

let host:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.useFakeTimers()
  vi.setSystemTime(BEFORE)
  host=document.createElement('div')
  document.body.append(host)
  root=createRoot(host)
  setLocale('zh')
})
afterEach(()=>{
  cleanups.splice(0).forEach(cleanup=>cleanup())
  act(()=>root.unmount())
  host.remove()
  resetLocaleForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const line=(route:string)=>host.querySelector<HTMLElement>('[data-sfl-line="'+route+'"]')!
const windowFor=(route:string)=>line(route).querySelector<HTMLElement>('[data-sfl="plan-window"]')
const timeFor=(route:string)=>windowFor(route)?.querySelector('time')
function draw(model?:string,selected=true){
  const now=Date.now()
  const facts=makeView(model?{model:{id:model,name:model}}:{})
  const lines=quotaLines(served(facts,now),now,undefined,selected)
  act(()=>root.render(<>{lines.map(fact=><QuotaBlock key={fact.route} line={fact} openManage={()=>{}}/>)}</>))
}

it.each(['zh','en'] as const)('shows the upcoming change and updates the open line at the boundary (%s)',lang=>{
  setLocale(lang)
  const fetch=vi.fn()
  vi.stubGlobal('fetch',fetch)
  draw()
  const reading=line('go').querySelector('[data-sfl="pool"]')?.textContent
  expect(windowFor('go')?.textContent??'').toMatch(lang==='zh'?/套餐扣额 ×1.*进入高峰/:/1× plan quota.*peak starts/i)
  expect(timeFor('go')?.dateTime).toBe(START)
  expect(timeFor('ollama')?.dateTime).toBe(OLLAMA_START)
  expect(windowFor('go')?.previousElementSibling).toBe(line('go').querySelector('.sfl-qhead'))

  act(()=>vi.advanceTimersByTime(249))
  expect(timeFor('go')?.dateTime).toBe(START)
  act(()=>vi.advanceTimersByTime(1))
  expect(windowFor('go')?.textContent??'').toMatch(lang==='zh'?/2× 峰时套餐扣额.*恢复平时/:/2× plan quota.*peak ends/i)
  expect(timeFor('go')?.dateTime).toBe(END)
  expect(windowFor('ollama')?.textContent).toMatch(lang==='zh'?/套餐扣额 ×1/:/1× plan quota/i)
  expect(line('go').querySelector('[data-sfl="pool"]')?.textContent).toBe(reading)
  expect(fetch).not.toHaveBeenCalled()
})

it('retains a focused peak note through the automatic switch to off-peak',()=>{
  vi.setSystemTime('2027-01-15T17:59:59.750Z')
  draw()
  const note=windowFor('ollama')!.querySelector<HTMLElement>('[data-sfl="peak-badge"]')!
  expect(note.tabIndex).toBe(0)
  expect(note.getAttribute('data-sfl-tip')).toContain('2× 峰时')
  act(()=>note.focus())
  expect(document.activeElement).toBe(note)

  act(()=>vi.advanceTimersByTime(250))
  expect(timeFor('ollama')?.dateTime).toBe('2027-01-18T12:00:00.000Z')
  expect(document.activeElement).toBe(note)
  expect(windowFor('ollama')!.contains(note)).toBe(true)
  expect(note.getAttribute('role')).toBe('note')
  expect(note.textContent).toContain('套餐扣额 ×1')
  expect(note.tabIndex).toBe(0)
  expect(note.hasAttribute('data-sfl-peak')).toBe(false)
  expect(note.hasAttribute('data-sfl-tip')).toBe(false)
  expect(note.hasAttribute('aria-label')).toBe(false)
  expect(note.classList.contains('sfl-peak')).toBe(false)
  act(()=>line('ollama').querySelector<HTMLElement>('[data-sfl="adjust-account"]')!.focus())
  expect(note.tabIndex).toBe(-1)
})

it('uses the device zone again after the window resumes',()=>{
  const real=Intl.DateTimeFormat
  let zone='America/New_York'
  vi.spyOn(Intl,'DateTimeFormat').mockImplementation(function(locales,options){
    return new real(locales,{...options,timeZone:zone})
  })
  draw()
  expect(timeFor('go')?.textContent??'').toContain('20:00')
  zone='Asia/Shanghai'
  act(()=>window.dispatchEvent(new Event('pageshow')))
  expect(timeFor('go')?.textContent??'').toContain('09:00')
  expect(timeFor('go')?.dateTime).toBe(START)
})

it('omits unverified times and does not carry an old rate past the bundled deadline',()=>{
  vi.setSystemTime('2027-03-14T00:00:00Z')
  draw()
  expect(windowFor('go')?.textContent??'').toContain('套餐扣额 ×1')
  expect(timeFor('go')).toBeNull()

  vi.setSystemTime('2027-03-15T00:00:00Z')
  act(()=>window.dispatchEvent(new Event('pageshow')))
  expect(windowFor('go')?.textContent??'').toMatch(/过期/)
  expect(windowFor('go')?.textContent).not.toContain('×')
  expect(timeFor('go')).toBeNull()
  expect(timeFor('ollama')).not.toBeNull()

  vi.setSystemTime(BEFORE)
  draw('unverified-model')
  expect(windowFor('go')?.textContent??'').toMatch(/待核实/)
  expect(timeFor('go')).toBeNull()
  draw(undefined,false)
  expect(windowFor('go')).toBeNull()
})


it.each(['zh','en'] as const)('includes the next calendar date when Ollama crosses local midnight (%s)',lang=>{
  setLocale(lang)
  vi.setSystemTime('2027-01-15T15:30:00Z')
  const real=Intl.DateTimeFormat
  vi.spyOn(Intl,'DateTimeFormat').mockImplementation(function(locales,options){
    return new real(locales,{...options,timeZone:'Asia/Shanghai'})
  })
  draw()
  expect(timeFor('ollama')?.dateTime).toBe('2027-01-15T18:00:00.000Z')
  expect(timeFor('ollama')?.textContent??'').toMatch(lang==='zh'?/1月16日 02:00/:/Jan 16, 02:00/)
  expect(windowFor('ollama')?.textContent??'').toMatch(lang==='zh'?/恢复平时/:/peak ends/i)
})

it('updates the real panel clock without selecting a route or changing the balance switch',async()=>{
  vi.useRealTimers()
  const now=vi.spyOn(Date,'now').mockReturnValue(Date.parse(BEFORE))
  const dock=await mountDock(host,makeView({pick:'go',endpointPlan:planWithOfficial(true)}))
  await click(dock.trigger())
  const panel=dock.panel()!
  const schedule=()=>panel.querySelector<HTMLTimeElement>('[data-sfl-line="go"] [data-sfl="plan-window"] time')
  const pick=()=>panel.querySelector('[data-sfl-route="go"]')?.getAttribute('aria-pressed')
  const balance=()=>panel.querySelector('[data-sfl="official-row"] [role="switch"]')?.getAttribute('aria-checked')
  expect(schedule()?.dateTime).toBe(START)
  expect(pick()).toBe('true')
  expect(balance()).toBe('true')
  const sent=dock.sent.length

  now.mockReturnValue(Date.parse(START))
  await act(async()=>window.dispatchEvent(new Event('pageshow')))
  expect(schedule()?.dateTime).toBe(END)
  expect(pick()).toBe('true')
  expect(balance()).toBe('true')
  expect(dock.sent).toHaveLength(sent)
})
