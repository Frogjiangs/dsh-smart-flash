// @vitest-environment jsdom
/** Overnight · the composer entry says what a queued step waits for: a quota reset with its time, or a busy or cooling
 * line, so a wait of hours reads as waiting and not as stuck. In-memory views only. */
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {clock} from '../../../subscription/client-live.tsx'
import {T0,cleanups,iso,makeView,mountDock,setViewport} from './fixture.tsx'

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

it('a step held for a quota reset names the time, says it goes on by itself and how to go on now',async()=>{
  const until=T0+2*3_600_000
  const d=await mountDock(container,makeView({
    meters:{
      go:{eligible:false,checkedAt:T0-5_000,windows:[
        {key:'rolling',percent:100,resetsAt:iso(until),status:'ok'},
        {key:'weekly',percent:30,resetsAt:iso(T0+86_400_000),status:'ok'},
        {key:'monthly',percent:20,resetsAt:iso(T0+86_400_000*10),status:'ok'},
      ]},
      ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20},
    },
    projection:{waiting:{reason:'quota_reset',route:'go',since:T0,until}},
  }))
  const trigger=d.trigger()
  expect(trigger.getAttribute('data-sfl-waiting')).toBe('quota_reset')
  expect(trigger.querySelector('.sfl-trigger-text')?.textContent).toBe('等 '+clock(until))
  expect(trigger.querySelector('.sfl-trigger-prefix')).toBeNull()
  expect(trigger.getAttribute('aria-label')).toContain('正在排队，不用重发。OpenCode Go 额度用完，约 '+clock(until)+' 恢复（已等 1 秒）。不想等可点「停止生成」')
  // Waiting for a quota reset: the cells are all empty orange frames, so no extra dot.
  expect(trigger.querySelector('.sfl-dot')).toBeNull()
  expect([...trigger.querySelectorAll<HTMLElement>('.sfl-cell')].map(c=>c.dataset.kind)).toEqual(['out','out'])
})

it('a step queued behind busy or cooling lines says so',async()=>{
  const d=await mountDock(container,makeView({projection:{waiting:{reason:'capacity',route:'go',since:T0,until:T0+6*3_600_000}}}))
  expect(d.trigger().querySelector('.sfl-trigger-text')?.textContent).toBe('排队 · 线路忙')
  expect(d.trigger().querySelector('.sfl-trigger-prefix')).toBeNull()
  expect(d.trigger().getAttribute('aria-label')).toContain('正在排队，不用重发。OpenCode Go 已满')
  expect(d.trigger().getAttribute('aria-label')).not.toMatch(/还没空位|最多再等/)
})
