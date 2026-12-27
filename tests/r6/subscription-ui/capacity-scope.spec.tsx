// @vitest-environment jsdom
/** 0.3.18 · 线路详情：在跑只计本插件当前可观测范围；总并行上限与有效上限相同时不重复同一数字，
 *  有差异时保留设置值，不把有效上限写成现在可用。 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, defaultPlan, makeView, mountDock, setViewport, statusesOf, visibleText } from './fixture.tsx'

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function capacityView(opts: { inFlight: number; userTotalLimit?: number }): LiveViewExt {
  const plan = defaultPlan()
  const totalLimit = 5
  return makeView({
    endpointPlan: plan,
    endpoints: statusesOf(plan, { 'go-1': { inFlight: opts.inFlight, groupInFlight: opts.inFlight } }),
    capacity: {
      totalLimit,
      totalInFlight: opts.inFlight,
      totalEffectiveLimit: Math.min(totalLimit, opts.userTotalLimit ?? Infinity),
      ...(opts.userTotalLimit !== undefined ? { userTotalLimit: opts.userTotalLimit } : {}),
    },
  })
}

async function openDetails(view: LiveViewExt) {
  const d = await mountDock(container, view)
  await click(d.trigger())
  const p = d.panel()!
  const details = p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')
  if (!details) throw new Error('missing topology-details')
  expect(details.open).toBe(false)
  act(() => { details.open = true })
  const summary = details.querySelector('summary')?.textContent ?? ''
  const detailText = visibleText(details)
  return { p, summary, detailText }
}

const countNumber = (text: string, n: number): number =>
  text.split(/\D+/).filter(x => x !== '' && Number(x) === n).length

const AVAIL = /(?:可用|空闲|空位|空余|名额|还剩|剩余|还能|可再)/
const NEGATED = /(?:不代表|不等于|不是|并非|不把|不算|不能|不可|不推断|别把|勿)/
function claimsAvailable(text: string): boolean {
  return text.split(/[。；;，,\n]/).some(clause =>
    AVAIL.test(clause) && /\d/.test(clause) && !NEGATED.test(clause))
}

function noteText(p: HTMLElement, summary: string): string {
  const notes = [...p.querySelectorAll('[data-sfl="topology-details"] p')]
    .filter(el => !el.closest('[data-sfl-parent]'))
    .map(el => el.textContent ?? '')
  return [summary, ...notes].join('\n')
}

const summaryLine = (inFlight: number, effective: number) =>
  new RegExp(`在跑\\s*${inFlight}\\s*[/／]\\s*最多\\s*${effective}`)

describe('0.3.18 · 线路详情容量口径与总并行上限', () => {
  it('自适应没设置、在跑非零：标题保留在跑/最多，展开详情说明只计本插件，不冒充设置了上限', async () => {
    const { p, summary, detailText } = await openDetails(capacityView({ inFlight: 2 }))
    expect(summary).toMatch(summaryLine(2, 5))
    expect(detailText).toMatch(/本插件|Smart Flash/i)
    expect(detailText).not.toMatch(/当前在跑\s*\d/)
    expect(detailText).not.toContain('合计上限设为')
    expect(claimsAvailable(noteText(p, summary)), '有效上限被写成现在可用').toBe(false)
  })

  it('设置等于有效：保留设置值与标题里的实际有效值，详情不重复报同一个数字，也不重复当前在跑', async () => {
    const { p, summary, detailText } = await openDetails(capacityView({ inFlight: 2, userTotalLimit: 4 }))
    expect(summary).toMatch(summaryLine(2, 4))
    expect(detailText).toMatch(/本插件|Smart Flash/i)
    expect(detailText).not.toMatch(/当前在跑\s*\d/)
    const cap = p.querySelector('[data-sfl="total-cap"]')?.textContent ?? ''
    expect(cap).toContain('合计上限设为 4 条')
    expect(countNumber(cap, 4), cap).toBe(1)
    expect(countNumber(detailText, 4), '标题和详情各报一次，不再第三次重复').toBe(2)
    expect(claimsAvailable(noteText(p, summary)), '有效上限被写成现在可用').toBe(false)
  })

  it('已设置高于有效：保留设置值，标题显示实际有效上限，不把有效上限误作现在可用', async () => {
    const { p, summary, detailText } = await openDetails(capacityView({ inFlight: 2, userTotalLimit: 9 }))
    expect(summary).toMatch(summaryLine(2, 5))
    expect(detailText).toMatch(/本插件|Smart Flash/i)
    expect(detailText).not.toMatch(/当前在跑\s*\d/)
    const cap = p.querySelector('[data-sfl="total-cap"]')?.textContent ?? ''
    expect(cap).toContain('合计上限设为 9 条')
    expect(claimsAvailable(noteText(p, summary)), '有效上限被写成现在可用').toBe(false)
  })
})
