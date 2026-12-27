// @vitest-environment jsdom
/** 管理线路和账号 · 每个订阅账号可选的「每月重置日」（1–31，留空自动），改完就存。 */
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {account,cell,errorOf,leave,mountEditor,press,put,type} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

const DAY='g:go-main:monthlyResetDay'
const plan4=(day?:number):EndpointPlan=>{
  const base=defaultEndpoints()
  return {...base,revision:4,groups:base.groups.map(g=>g.id==='go-main'&&day?{...g,monthlyResetDay:day}:g)}
}
const saved=(page:ReturnType<typeof mountEditor>,id='go-main')=>page.plan().groups.find(g=>g.id===id)!
const described=(el:Element):string=>(el.getAttribute('aria-describedby')??'').split(' ')
  .map(id=>id&&document.getElementById(id)?.textContent||'').join(' | ')

describe('管理线路和账号 · 每月重置日',()=>{
  it('shows an optional numeric reset-day field per subscription account with placeholder, label and explanation',()=>{
    const page=mountEditor(plan4()),input=cell(DAY)
    expect([input.type,input.inputMode]).toEqual(['text','numeric'])
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('自动（填 1–31）')
    expect(input.labels?.length).toBe(1)
    expect(input.labels?.[0]?.textContent).toBe('每月重置日')
    expect(input.getAttribute('aria-label')).toBe('默认账号 的每月重置日')
    expect(input.getAttribute('aria-invalid')).toBeNull()
    // 0.3.2: the explanation is one small line under the input, never a hover title.
    expect(input.title).toBe('')
    const hint=account('go-main').querySelector('[data-sfl="monthly-reset-note"]')
    expect(hint?.classList.contains('sfl-note')).toBe(true)
    expect(hint?.textContent).toBe('服务商报了重置时间就用它；没报时用这里填的日子，留空按 30 天估算。')
    expect(described(input)).toContain(hint!.textContent!)
    expect(input.dataset.sfl).toBe('monthly-reset-day')
    expect(page.host.querySelectorAll('input[data-sfl-field$=":monthlyResetDay"]')).toHaveLength(2)
  })

  it('changing the limit leaves a blank reset day out of the plan',async()=>{
    const page=mountEditor(plan4())
    await put('g:go-main:limit','5')
    expect(saved(page).limit).toBe(5)
    expect('monthlyResetDay' in saved(page)).toBe(false)
  })

  it('stores 16 when the field is left, and shows 16 again when reopened',async()=>{
    const page=mountEditor(plan4())
    type(cell(DAY),'16')
    expect(cell(DAY).getAttribute('aria-invalid')).toBeNull()
    expect(page.sent).toEqual([])
    await leave(cell(DAY))
    expect(page.sent).toEqual([{kind:'setMonthlyResetDay',groupId:'go-main',monthlyResetDay:16}])
    expect(saved(page).monthlyResetDay).toBe(16)
    const plan=page.plan()
    page.unmount()
    mountEditor(plan)
    expect(cell(DAY).value).toBe('16')
  })

  it('rejects 0, 32, decimals and non-numbers beside the field and stores nothing',async()=>{
    const page=mountEditor(plan4())
    for(const bad of ['0','32','15.5','abc','-1']){
      await put(DAY,bad)
      const input=cell(DAY)
      expect(input.value,bad).toBe(bad)
      expect(input.getAttribute('aria-invalid'),bad).toBe('true')
      const error=input.nextElementSibling
      expect(error?.classList.contains('sfl-field-error'),bad).toBe(true)
      expect(error?.textContent,bad).toBe('请填 1 到 31 的整数，或留空自动')
      expect(errorOf(input),bad).toBe('请填 1 到 31 的整数，或留空自动')
      expect(page.sent,bad).toHaveLength(0)
    }
    await put(DAY,'31')
    expect(cell(DAY).getAttribute('aria-invalid')).toBeNull()
    expect(cell(DAY).parentElement?.querySelector('.sfl-field-error')).toBeNull()
    expect(saved(page).monthlyResetDay).toBe(31)
  })

  it('Esc brings the stored 16 back; cleared, it is automatic again',async()=>{
    const page=mountEditor(plan4(16))
    expect(cell(DAY).value).toBe('16')
    type(cell(DAY),'')
    expect(cell(DAY).getAttribute('aria-invalid')).toBeNull()
    press(cell(DAY),'Escape')
    expect(cell(DAY).value).toBe('16')
    await leave(cell(DAY))
    expect(page.sent).toEqual([])

    await put(DAY,'')
    expect('monthlyResetDay' in saved(page)).toBe(false)
    expect(saved(page,'ollama-main').monthlyResetDay).toBeUndefined()
  })
})
