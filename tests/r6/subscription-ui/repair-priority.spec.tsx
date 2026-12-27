// @vitest-environment jsdom
/** 0.3.24 · 主用订阅 Go 401、官方关闭且只有一条 host_api_changed / deepseek-account 兼容说明：
 *  先给现有订阅认证修复入口与主按钮「去设置」，随后才是兼容排查卡；401 只消除重复的本地设置引导，
 *  原因、错误码、保存后恢复与刷新路径及附加上游明细都保留。其它差异、多项或其它条件保持旧顺序。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem, LiveCommand, LiveMeter } from '../../../subscription/contracts.ts'
import { T0, cleanups, click, goUsed, makeView, mountDock, planWithOfficial, setViewport, statusesOf, visibleText } from './fixture.tsx'

const BAD_KEY = '密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'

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

/** 主用订阅 Go 401（真实上游配置暂停形状），Ollama 未接入，官方行存在但关闭。 */
function authView(differences: DifferenceItem[], opts: { reason?: string } = {}) {
  const plan = planWithOfficial(false)
  return makeView({
    pick: 'auto',
    endpointPlan: plan,
    endpoints: statusesOf(plan, { 'go-1': { state: 'cooldown', checkState: 'fail', reason: opts.reason ?? BAD_KEY } }),
    meters: { go: goUsed(18, 12, 8), ollama: MISSING() },
    differences,
  })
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

const writes = (sent: readonly LiveCommand[]) => sent.filter(c => c.kind !== 'read' && c.kind !== 'refresh')

function before(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

function one<T extends Element>(panel: HTMLElement, selector: string, root: ParentNode = panel): T {
  const found = root.querySelectorAll<T>(selector)
  expect(found, selector).toHaveLength(1)
  return found[0]!
}

async function openPanel(view: ReturnType<typeof makeView>) {
  const writeText = vi.fn(async (_s: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const d = await mountDock(container, view)
  await click(d.trigger())
  return { d, panel: d.panel()!, writeText }
}

const guideHits = (text: string) => text.match(/设置\s*→\s*模型/g) ?? []

describe('0.3.24 · Go 401 与唯一账号兼容说明的同屏顺序和主次', () => {
  it('官方关闭且只有账号兼容差异：认证修复入口与主按钮去设置排在兼容卡之前，兼容卡非主按钮仍可用；原错误保留，怎么改、改好以后会怎样只说一次', async () => {
    const { d, panel, writeText } = await openPanel(authView([ACCT_DIFF]))

    const issue = one<HTMLElement>(panel, '[data-sfl="actionable-issue"]')
    const settings = one<HTMLButtonElement>(panel, '[data-sfl="issue-settings"]', issue)
    const card = one<HTMLElement>(panel, '[data-sfl="diff-card"]')
    const diffAction = one<HTMLButtonElement>(panel, '[data-sfl="diff-action"]', card)
    one<HTMLButtonElement>(panel, '[data-sfl="diff-dismiss"]', card)

    // 先认证修复入口，随后才是兼容说明；去设置按钮也在兼容卡之前。
    expect(before(issue, card)).toBe(true)
    expect(before(settings, card)).toBe(true)
    expect(issue.querySelectorAll('[data-sfl="actionable-issue"]')).toHaveLength(0)

    // 原因、错误码、去哪改、改好会自动恢复都在这一句里，下面不再跟第二句。
    const summary = one<HTMLElement>(panel, 'b', issue)
    expect(issue.querySelectorAll('span')).toHaveLength(0)
    expect(summary.textContent).toBe(BAD_KEY)
    expect(summary.textContent).toContain('密钥无效')
    expect(summary.textContent).toContain('改好后自动恢复')
    expect(guideHits(visibleText(issue))).toHaveLength(1)
    expect(settings.textContent).toBe('去设置')

    // 去设置是主按钮且可用；兼容卡的排查/复制按钮降为非主按钮但仍可聚焦、可点击。
    expect(settings.classList.contains('sfl-btn-primary')).toBe(true)
    expect(settings.disabled).toBe(false)
    expect(settings.getAttribute('aria-disabled')).toBeNull()
    expect([...panel.querySelectorAll<HTMLButtonElement>('.sfl-btn-primary')]).toEqual([settings])
    expect(diffAction.classList.contains('sfl-btn')).toBe(true)
    expect(diffAction.classList.contains('sfl-btn-primary')).toBe(false)
    expect(diffAction.disabled).toBe(false)
    expect(diffAction.hasAttribute('disabled')).toBe(false)
    expect(diffAction.getAttribute('aria-disabled')).toBeNull()
    expect(diffAction.tabIndex).toBe(0)
    diffAction.focus()
    expect(document.activeElement).toBe(diffAction)

    // 官方仍关闭，面板打开及复制排查草稿都不自动发出写命令。
    const sw = one<HTMLButtonElement>(panel, '[data-sfl="official-row"] [role="switch"]')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(writes(d.sent)).toEqual([])
    expect(writeText).not.toHaveBeenCalled()

    await click(diffAction)
    expect(writeText).toHaveBeenCalledTimes(1)
    const draft = writeText.mock.calls[0]![0]!
    expect(draft).toContain('host_api_changed')
    expect(draft).toContain('deepseek-account')
    expect(writes(d.sent)).toEqual([])
    expect(d.sent.some(c => c.kind === 'setOfficial' || c.kind === 'changePlan' || c.kind === 'pick' || c.kind === 'markDifferencesSeen')).toBe(false)
  })

  const oldOrderCases: [string, DifferenceItem[]][] = [
    ['其它重要故障', [DSH_DIFF]],
    ['其它类型故障', [GO_SCHEMA_DIFF]],
    ['多条差异（首条为账号兼容）', [ACCT_DIFF, GO_SCHEMA_DIFF]],
  ]
  it.each(oldOrderCases)('%s：主提示在前、差异折叠在其它提醒中，认证按钮不抢主位', async (_name, diffs) => {
    const { d, panel, writeText } = await openPanel(authView(diffs))
    const issue = one<HTMLElement>(panel, '[data-sfl="actionable-issue"]')
    const settings = one<HTMLButtonElement>(panel, '[data-sfl="issue-settings"]', issue)
    const notices = one<HTMLElement>(panel, '[data-sfl="other-notices"]')
    const card = one<HTMLElement>(panel, '[data-sfl="diff-card"]')
    const diffActions = [...card.querySelectorAll<HTMLButtonElement>('[data-sfl="diff-action"]')]
    const diffDismisses = [...card.querySelectorAll<HTMLButtonElement>('[data-sfl="diff-dismiss"]')]

    expect(notices.contains(card)).toBe(true)
    expect(notices.querySelector(':scope > summary')?.textContent).toBe(`另有 ${diffs.length} 项变化`)
    expect(before(issue, card)).toBe(true)
    expect(diffActions).toHaveLength(diffs.length)
    expect(diffDismisses).toHaveLength(diffs.length)
    for (const btn of diffActions) expect(btn.classList.contains('sfl-btn-primary')).toBe(false)
    expect(settings.classList.contains('sfl-btn-primary')).toBe(false)
    expect(panel.querySelectorAll('.sfl-btn-primary')).toHaveLength(0)
    expect(issue.querySelectorAll('[data-sfl="actionable-issue"]')).toHaveLength(0)
    if (diffs.length > 1) {
      const cardText = visibleText(card)
      expect(cardText).toMatch(/共\s*2\s*项/)
    }
    expect(writes(d.sent)).toEqual([])
    expect(writeText).not.toHaveBeenCalled()
  })

  it('401 原始文字带其它上游明细时排在兼容卡前且不删明细，重复设置引导仍只收一次', async () => {
    const detail = '；上游明细：invalid API key'
    const reason = `${BAD_KEY}${detail}`
    const { d, panel, writeText } = await openPanel(authView([ACCT_DIFF], { reason }))
    const issue = one<HTMLElement>(panel, '[data-sfl="actionable-issue"]')
    const settings = one<HTMLButtonElement>(panel, '[data-sfl="issue-settings"]', issue)
    const card = one<HTMLElement>(panel, '[data-sfl="diff-card"]')

    expect(before(issue, card)).toBe(true)
    expect(before(settings, card)).toBe(true)
    const summary = one<HTMLElement>(panel, 'b', issue)
    expect(issue.querySelectorAll('span')).toHaveLength(0)
    expect(summary.textContent).toContain(BAD_KEY)
    expect(summary.textContent).toContain(detail)
    expect(summary.textContent).toContain('密钥无效')
    expect(guideHits(visibleText(issue))).toHaveLength(1)
    expect(settings.classList.contains('sfl-btn-primary')).toBe(true)
    expect(one<HTMLButtonElement>(panel, '[data-sfl="diff-action"]', card).classList.contains('sfl-btn-primary')).toBe(false)
    expect(writes(d.sent)).toEqual([])
    expect(writeText).not.toHaveBeenCalled()
  })
})
