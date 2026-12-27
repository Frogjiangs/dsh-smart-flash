// @vitest-environment jsdom
/** C08 0.2.20 · a ready line with no quota to read says so once (no chip repeating the body line); the header
 * refresh is the same line icon as Bridge's, named by what it does. */
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {T0,cleanups,click,defaultPlan,makeView,mountDock,setViewport,visibleText} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

it('says 可用 · 额度查不到 on the Go button and 按实际返回判断 once in the Go line',async()=>{
  const d=await mountDock(container,makeView({meters:{go:{eligible:true,quotaUnknown:true,checkedAt:T0-5_000},
    ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:19.8,allowanceUsd:20}}}))
  await click(d.trigger())
  const p=d.panel()!
  const goBtn=p.querySelector('[data-sfl-route="go"]')!
  expect(goBtn.getAttribute('aria-label')).toBe('OpenCode Go：可用 · 查不到额度')
  const line=p.querySelector('[data-sfl-line="go"]')!
  expect(line).not.toBeNull()
  expect(visibleText(line).match(/查不到额度/g)).toHaveLength(1)
})

it('refreshes from a line icon named 刷新用量',async()=>{
  const d=await mountDock(container,makeView())
  await click(d.trigger())
  const btn=d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
  expect(btn.getAttribute('aria-label')).toBe('刷新用量')
  expect(btn.querySelector('svg')).not.toBeNull()
  expect(btn.textContent).toBe('')
})

it('shows 已停用 in the disabled account row status and never renders .sfl-switch-state in the manage page',async()=>{
  const base=defaultPlan()
  const plan=defaultPlan({endpoints:base.endpoints.map(e=>e.id==='ollama-1'?{...e,enabled:false}:e)})
  const d=await mountDock(container,makeView({endpointPlan:plan}))
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
  const row=d.panel()!.querySelector<HTMLElement>('[data-sfl-endpoint="ollama-1"]')!
  expect(row.querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.textContent).toBe('已停用')
  expect(d.panel()!.querySelectorAll('.sfl-switch-state')).toHaveLength(0)
})
