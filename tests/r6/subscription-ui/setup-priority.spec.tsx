// @vitest-environment jsdom
/** 0.3.24 · 未接入且官方关/不存在时，唯一一条 host_api_changed / deepseek-account 兼容说明
 *  排在完整添加订阅步骤之后，且「加账号」是唯一主按钮；排查草稿/知道了仍可键盘访问、点击与副作用不变。
 *  其它真实故障、多条、已有可用订阅或官方启用仍保持排查卡靠前，草稿不擅自降级。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem, LiveCommand, LiveMeter } from '../../../subscription/contracts.ts'
import { T0, cleanups, click, makeView, mountDock, planWithOfficial, setViewport, statusesOf, visibleText } from './fixture.tsx'

const ACCT_DIFF: DifferenceItem = {
  fingerprint: 'host_api_changed:deepseek-account:[opaque]:[opaque]',
  kind: 'host_api_changed',
  line: 'deepseek-account',
  expected: '[opaque]',
  observed: '[opaque]',
  count: 1,
  firstSeenAt: '2026-12-20T22:30:25.000Z',
  lastSeenAt: '2026-12-20T22:30:25.000Z',
  pluginVersion: '0.2.25',
  dshVersion: '0.3.0-rc.3',
  status: 'unread',
}

function diffOf(over: Partial<DifferenceItem>): DifferenceItem {
  const next = { ...ACCT_DIFF, ...over }
  return { ...next, fingerprint: `${next.kind}:${next.line}:${next.expected}:${next.observed}` }
}

const DSH_DIFF = diffOf({
  kind: 'host_api_changed',
  line: 'dsh',
  expected: 'ctx.settings.describe -> array',
  observed: 'object{...}',
})
const GO_SCHEMA_DIFF = diffOf({
  kind: 'schema_changed',
  line: 'go',
  expected: 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',
  observed: '{data:{pct:number},window_reset:string}',
  count: 3,
})

const MISSING = () => ({ eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' }) as unknown as LiveMeter
type OfficialState = 'absent' | 'off' | 'on'
const freshView = (differences: DifferenceItem[], official: OfficialState = 'absent') => {
  const base = { pick: 'auto' as const, meters: { go: MISSING(), ollama: MISSING() }, differences }
  if (official === 'absent') return makeView(base)
  const plan = planWithOfficial(official === 'on')
  return makeView({ ...base, endpointPlan: plan, endpoints: statusesOf(plan) })
}

const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 800)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  if (clipboardBefore) Object.defineProperty(navigator, 'clipboard', clipboardBefore)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

function before(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

async function openFresh(view: ReturnType<typeof makeView>) {
  const writeText = vi.fn(async (_s: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const d = await mountDock(container, view)
  await click(d.trigger())
  return { d, panel: d.panel()!, writeText }
}

function setupOnce(panel: HTMLElement) {
  const empties = panel.querySelectorAll<HTMLElement>('[data-sfl="setup-empty"]')
  const adds = panel.querySelectorAll<HTMLButtonElement>('[data-sfl="setup-add"]')
  expect(empties).toHaveLength(1)
  expect(adds).toHaveLength(1)
  expect(empties[0]!.contains(adds[0]!)).toBe(true)
  return { empty: empties[0]!, add: adds[0]! }
}

function cardOnce(panel: HTMLElement, count = 1) {
  const cards = panel.querySelectorAll<HTMLElement>('[data-sfl="diff-card"]')
  const items = panel.querySelectorAll<HTMLElement>('[data-sfl="diff-item"]')
  const actions = panel.querySelectorAll<HTMLButtonElement>('[data-sfl="diff-action"]')
  const dismisses = panel.querySelectorAll<HTMLButtonElement>('[data-sfl="diff-dismiss"]')
  expect(cards).toHaveLength(1)
  expect(items).toHaveLength(count)
  expect(actions).toHaveLength(count)
  expect(dismisses).toHaveLength(count)
  for (const el of [...actions, ...dismisses]) expect(cards[0]!.contains(el)).toBe(true)
  return { card: cards[0]!, action: actions[0]!, dismiss: dismisses[0]!, actions: [...actions], dismisses: [...dismisses] }
}

function expectOperable(btn: HTMLButtonElement) {
  expect(btn.tagName).toBe('BUTTON')
  expect(btn.hidden).toBe(false)
  expect(btn.disabled).toBe(false)
  expect(btn.getAttribute('aria-disabled')).not.toBe('true')
  expect(btn.getAttribute('aria-hidden')).not.toBe('true')
  expect(btn.tabIndex).toBeGreaterThanOrEqual(0)
}

function expectNoAuto(sent: readonly LiveCommand[], writeText: ReturnType<typeof vi.fn>): void {
  expect(sent.filter(c => c.kind !== 'read' && c.kind !== 'refresh')).toEqual([])
  expect(sent.some(c => c.kind === 'markDifferencesSeen' || c.kind === 'setOfficial' || c.kind === 'changePlan' || c.kind === 'pick')).toBe(false)
  expect(writeText).not.toHaveBeenCalled()
}

async function baselineSetup(official: OfficialState) {
  const { d, panel } = await openFresh(freshView([], official))
  const empty = panel.querySelector<HTMLElement>('[data-sfl="setup-empty"]')!
  const snap = {
    text: visibleText(empty),
    steps: empty.querySelectorAll('ol li').length,
    add: empty.querySelector('[data-sfl="setup-add"]')?.textContent ?? '',
  }
  d.unmount()
  return snap
}

function expectSetupBeforeCard(panel: HTMLElement) {
  const { empty, add } = setupOnce(panel)
  const { card, action, dismiss } = cardOnce(panel)
  expect(before(empty, card)).toBe(true)
  expect(before(add, card)).toBe(true)
  // 显示顺序与键盘/Tab 顺序一致：先加账号，再手动草稿，再知晓。
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button')]
  expect(buttons.indexOf(add)).toBeGreaterThanOrEqual(0)
  expect(buttons.indexOf(add)).toBeLessThan(buttons.indexOf(action))
  expect(buttons.indexOf(action)).toBeLessThan(buttons.indexOf(dismiss))
  // 兼容草稿和知道了仍可操作、可键盘访问，不以隐藏或禁用代替降级。
  for (const button of [action, dismiss]) expectOperable(button)
  // 只有「加账号」是主按钮；兼容草稿不再沿用双主按钮假设。
  const primaries = [...panel.querySelectorAll<HTMLButtonElement>('.sfl-btn-primary')]
  expect(primaries).toHaveLength(1)
  expect(primaries[0]).toBe(add)
  return { empty, add, card, action, dismiss }
}

function expectCardDirect(panel: HTMLElement, count = 1) {
  const { card, action, dismiss, actions, dismisses } = cardOnce(panel, count)
  expect(card.closest('[data-sfl="other-notices"]')).toBeNull()
  const pick = panel.querySelector<HTMLElement>('[data-sfl="pick-section"]')!
  const facts = panel.querySelector<HTMLElement>('[data-sfl="session-facts"]')!
  expect(pick).not.toBeNull()
  expect(facts).not.toBeNull()
  // 0.6.0 固定驾驶舱顺序：选路在上方，差异卡直出在其后、额度行与本会话之前（不折叠）；「线路详情」在额度行下面。
  expect(before(pick, card)).toBe(true)
  for (const sel of ['[data-sfl="setup-empty"]', '[data-sfl="setup-add"]']) {
    const el = panel.querySelector(sel)
    if (el) expect(before(el, card)).toBe(true)
  }
  expect(before(card, facts)).toBe(true)
  const firstLine = panel.querySelector<HTMLElement>('[data-sfl-line]')
  if (firstLine) expect(before(card, firstLine)).toBe(true)
  const capacity = panel.querySelector<HTMLElement>('[data-sfl="capacity-section"]')
  if (firstLine && capacity) expect(before(firstLine, capacity)).toBe(true)
  return { card, action, dismiss, actions, dismisses }
}

function expectDraftPrimary(panel: HTMLElement, action: HTMLButtonElement) {
  expect(action.classList.contains('sfl-btn-primary')).toBe(true)
  expect([...panel.querySelectorAll<HTMLButtonElement>('.sfl-btn-primary')]).toContain(action)
}

describe('0.3.24 · 未接入时账号兼容说明与添加订阅步骤的先后及唯一主按钮', () => {
  it('未接入且官方不存在：唯一账号兼容差异时，完整 setup-empty 与唯一主按钮加账号排在排查卡之前，手动草稿仍可操作且不自动发送或确认', async () => {
    const base = await baselineSetup('absent')
    expect(base.steps).toBe(1) // 本组都已选好模型，只剩贴 Key

    const { d, panel, writeText } = await openFresh(freshView([ACCT_DIFF]))
    const { empty, add, action } = expectSetupBeforeCard(panel)
    expect(visibleText(empty)).toBe(base.text)
    expect(empty.querySelectorAll('ol li')).toHaveLength(base.steps)
    expect(add.textContent).toBe(base.add)
    expectNoAuto(d.sent, writeText)

    await click(action)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0]![0]).toContain('host_api_changed')
    expect(panel.querySelectorAll('[data-sfl="diff-card"]')).toHaveLength(1)
    expect(d.sent.filter(c => c.kind !== 'read' && c.kind !== 'refresh')).toEqual([])
  })

  it('未接入且官方关闭：同样先完整展示添加订阅步骤，再展示同一条兼容卡；加账号为唯一主按钮，卡与按钮各一次，知道了仍可操作', async () => {
    const base = await baselineSetup('off')
    const { d, panel, writeText } = await openFresh(freshView([ACCT_DIFF], 'off'))
    const { empty, add, dismiss } = expectSetupBeforeCard(panel)
    expect(visibleText(empty)).toBe(base.text)
    expect(empty.querySelectorAll('ol li')).toHaveLength(base.steps)
    expect(add.textContent).toBe(base.add)
    const sw = panel.querySelector<HTMLButtonElement>('[data-sfl="official-row"] [role="switch"]')
    expect(sw?.getAttribute('aria-checked')).toBe('false')
    expectNoAuto(d.sent, writeText)

    await click(dismiss)
    const acked = d.sent.filter(c => c.kind === 'markDifferencesSeen')
    expect(acked).toHaveLength(1)
    expect(acked[0]!).toMatchObject({ kind: 'markDifferencesSeen', fingerprints: [ACCT_DIFF.fingerprint] })
    expect(d.sent.some(c => c.kind === 'setOfficial')).toBe(false)
  })

  it.each([
    ['其它重要故障', DSH_DIFF],
    ['其它类型故障', GO_SCHEMA_DIFF],
  ] as const)('%s 排查卡直出且草稿仍为主按钮不降级，setup-empty 仍完整保留', async (_name, diff) => {
    const { d, panel, writeText } = await openFresh(freshView([diff]))
    const { empty, add } = setupOnce(panel)
    const { card, action, dismiss } = expectCardDirect(panel)
    expect(before(empty, card)).toBe(true)
    expect(before(add, card)).toBe(true)
    expectDraftPrimary(panel, action)
    expectOperable(action)
    expectOperable(dismiss)
    expect(empty.querySelectorAll('ol li')).toHaveLength(1)
    expectNoAuto(d.sent, writeText)
  })

  it('多条差异（首条为账号兼容）仍直出排查卡，首项草稿不降级且其余项独立可操作', async () => {
    const { d, panel, writeText } = await openFresh(freshView([ACCT_DIFF, GO_SCHEMA_DIFF]))
    const { empty } = setupOnce(panel)
    const { card, action, actions } = expectCardDirect(panel, 2)
    expect(before(empty, card)).toBe(true)
    expectDraftPrimary(panel, action)
    expect(actions[1]!.classList.contains('sfl-btn-primary')).toBe(false)
    expect(card.querySelector('[data-sfl="diff-list"] > summary')?.textContent).toMatch(/共\s*2\s*项/)
    expectNoAuto(d.sent, writeText)
  })

  it('已有可用订阅且未开官方余额时：唯一账号兼容说明收起在其它提醒中、不抢主按钮，展开仍可操作', async () => {
    const { d, panel, writeText } = await openFresh(makeView({ differences: [ACCT_DIFF] }))
    const { card, action, dismiss } = cardOnce(panel)
    const notices = panel.querySelector<HTMLDetailsElement>('[data-sfl="other-notices"]')
    expect(notices).not.toBeNull()
    expect(notices!.open).toBe(false)
    expect(notices!.contains(card)).toBe(true)
    expect(notices!.querySelector(':scope > summary')?.textContent).toBe('官方余额暂未确认 · 只用订阅不用管')
    expect(panel.querySelector('[data-sfl="setup-empty"]')).toBeNull()
    expect(action.classList.contains('sfl-btn-primary')).toBe(false)
    expect(panel.querySelectorAll('.sfl-btn-primary')).toHaveLength(0)
    for (const button of [action, dismiss]) expectOperable(button)
    expectNoAuto(d.sent, writeText)
  })

  it('官方已启用时直出排查卡，草稿仍为主按钮，也不自动改官方开关', async () => {
    const { d, panel, writeText } = await openFresh(freshView([ACCT_DIFF], 'on'))
    const sw = panel.querySelector<HTMLButtonElement>('[data-sfl="official-row"] [role="switch"]')
    expect(sw?.getAttribute('aria-checked')).toBe('true')
    const { card, action } = expectCardDirect(panel)
    expectDraftPrimary(panel, action)
    const empty = panel.querySelector('[data-sfl="setup-empty"]')
    if (empty) expect(before(empty, card)).toBe(true)
    expectNoAuto(d.sent, writeText)
    expect(d.sent.some(c => c.kind === 'setOfficial')).toBe(false)
  })
})
