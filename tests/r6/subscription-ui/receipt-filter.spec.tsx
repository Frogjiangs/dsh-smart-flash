// @vitest-environment jsdom
/**
 * 本会话请求记录的筛选与展开（真实 Dock/面板，纯内存视图）：
 * - 13 条记录默认按时间只列最新 10 条，显示数量如实，展开后能看到全部 13 条。
 * - 「只看异常」跨越默认 10 条窗口，包含较早的被拒绝、结果未知、失败、未发出，不包含已取消、在跑、已完成。
 * - 「只看主请求」去掉辅助的标题和摘要请求，保留全部主请求。
 * - 所有操作只在本页完成，不向宿主发送选路、保存等命令。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, makeView, mountDock, setViewport, visibleText } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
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

type Receipt = LiveViewExt['receipts'][number] & { purpose?: string; reason?: string }

/** 13 条记录，从新到旧排列；时间按分钟错开，避免行内时分数字干扰条数断言。 */
const RECEIPTS: Receipt[] = [
  { route: 'go', endpointId: 'go-1', label: '样例甲', provider: 'opencode-go', state: 'ok', at: T0 - 1 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例乙', provider: 'opencode-go', state: 'pending', at: T0 - 2 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例丙', provider: 'opencode-go', state: 'ok', at: T0 - 3 * 60_000, auxiliary: true, purpose: 'title' },
  { route: 'go', endpointId: 'go-1', label: '样例丁', provider: 'opencode-go', state: 'cancelled', at: T0 - 4 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例戊', provider: 'opencode-go', state: 'running', at: T0 - 5 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例己', provider: 'opencode-go', state: 'ok', at: T0 - 6 * 60_000, auxiliary: true, purpose: 'summary' },
  { route: 'go', endpointId: 'go-1', label: '样例庚', provider: 'opencode-go', state: 'ok', at: T0 - 7 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例辛', provider: 'opencode-go', state: 'unsent', at: T0 - 8 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例壬', provider: 'opencode-go', state: 'ok', at: T0 - 9 * 60_000, auxiliary: true, purpose: 'title' },
  { route: 'go', endpointId: 'go-1', label: '样例癸', provider: 'opencode-go', state: 'ok', at: T0 - 10 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例子', provider: 'opencode-go', state: 'refused', at: T0 - 11 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例丑', provider: 'opencode-go', state: 'unknown', at: T0 - 12 * 60_000 },
  { route: 'go', endpointId: 'go-1', label: '样例寅', provider: 'opencode-go', state: 'failed', at: T0 - 13 * 60_000 },
]

/** 视图故意打乱顺序，面板仍须按时间从新到旧排列。 */
const SHUFFLED_RECEIPTS = [8, 0, 12, 4, 10, 2, 6, 11, 1, 9, 3, 7, 5].map(i => RECEIPTS[i]!)

const labelsOf = (records: Receipt[]) => records.map(r => r.label)

const squash = (s: string | null | undefined) => (s ?? '').replace(/[\s\u3000]+/g, ' ').trim()

function receiptList(panel: HTMLElement): HTMLElement {
  const list = panel.querySelector<HTMLElement>('[data-sfl="receipts"]')
  expect(list, '面板里应有本会话请求记录').toBeTruthy()
  return list!
}

function rowTexts(panel: HTMLElement): string[] {
  return [...receiptList(panel).querySelectorAll<HTMLElement>('li')].map(row => squash(visibleText(row)))
}

function shownLabels(panel: HTMLElement): (string | undefined)[] {
  return rowTexts(panel).map(text => RECEIPTS.find(r => text.includes(r.label))?.label)
}

function control(panel: HTMLElement, name: string): HTMLElement {
  const el = panel.querySelector<HTMLButtonElement>(`button[data-sfl="${name}"]`)
  expect(el, `缺少控件 ${name}`).toBeTruthy()
  return el!
}

async function openList() {
  const dock = await mountDock(container, makeView({ receipts: SHUFFLED_RECEIPTS }))
  await click(dock.trigger())
  const panel = dock.panel()
  expect(panel).toBeTruthy()
  return { dock, panel: panel! }
}

type Dock = Awaited<ReturnType<typeof mountDock>>

function expectLocalOnly(dock: Dock, panel: HTMLElement, sentAtOpen: number): void {
  expect(panel.isConnected).toBe(true)
  expect(panel.getAttribute('data-sfl-page')).toBe('main')
  expect(dock.sent.slice(sentAtOpen)).toEqual([])
  expect(dock.sent.filter(cmd => cmd.kind !== 'read' && cmd.kind !== 'refresh')).toEqual([])
}

describe('最近的请求 · 展开与筛选', () => {
  it('13 条记录默认按时间只显示最新 10 条，数量如实，点击展开后显示全部 13 条', async () => {
    const { dock, panel } = await openList()
    const sentAtOpen = dock.sent.length

    const newestTen = labelsOf(RECEIPTS.slice(0, 10))
    const oldestThree = labelsOf(RECEIPTS.slice(10))
    expect(shownLabels(panel)).toEqual(newestTen)
    expect(rowTexts(panel)).toHaveLength(10)

    const list = receiptList(panel)
    const defaultText = squash(visibleText(list))
    expect(defaultText).toMatch(/(?:显示|列出|当前)[^\d]{0,4}10\b|10\s*\/\s*13\b/)
    expect(defaultText).toMatch(/(?:\/\s*13\b|(?:共|总|全部|还有|剩余)[^\d]{0,4}(?:13|3)\b|13\s*条|3\s*条)/)
    for (const label of oldestThree) expect(defaultText).not.toContain(label)

    const more = control(panel, 'receipt-more')
    await click(more)

    expect(shownLabels(panel)).toEqual(labelsOf(RECEIPTS))
    expect(rowTexts(panel)).toHaveLength(13)
    const expandedText = squash(visibleText(receiptList(panel)))
    expect(expandedText).toMatch(/(?:显示|列出|当前)[^\d]{0,4}13\b|13\s*\/\s*13\b|13\s*条|显示全部/)
    expectLocalOnly(dock, panel, sentAtOpen)
  })

  it('只看异常会找出较早被默认截掉的被拒绝、结果未知、失败、未发出，不含取消、在跑与已完成', async () => {
    const { dock, panel } = await openList()
    const sentAtOpen = dock.sent.length

    const defaultLabels = shownLabels(panel)
    expect(defaultLabels).not.toContain('样例子')
    expect(defaultLabels).not.toContain('样例丑')
    expect(defaultLabels).not.toContain('样例寅')

    await click(control(panel, 'receipt-filter-issues'))

    const issueLabels = ['样例辛', '样例子', '样例丑', '样例寅']
    expect(shownLabels(panel)).toEqual(issueLabels)
    const texts = rowTexts(panel)
    expect(texts).toHaveLength(4)

    const expectedStates: [string, string][] = [
      ['样例辛', '未发出'],
      ['样例子', '被拒绝'],
      ['样例丑', '结果未知'],
      ['样例寅', '失败'],
    ]
    for (const [label, state] of expectedStates) {
      const row = texts.find(text => text.includes(label))
      expect(row, `异常筛选里缺少 ${label}`).toBeTruthy()
      expect(row).toContain(state)
      expect(row).not.toMatch(/已取消|在跑|已完成/)
    }

    expect(texts.join(' ')).not.toMatch(/已取消|在跑|已完成/)

    await click(control(panel, 'receipt-filter-all'))
    expect(shownLabels(panel)).toEqual(labelsOf(RECEIPTS.slice(0, 10)))
    expectLocalOnly(dock, panel, sentAtOpen)
  })

  it('只看主请求会过滤辅助的标题与摘要，保留全部主请求', async () => {
    const { dock, panel } = await openList()
    const sentAtOpen = dock.sent.length

    await click(control(panel, 'receipt-filter-main'))

    const mainLabels = labelsOf(RECEIPTS.filter(r => !r.auxiliary && !r.purpose))
    expect(mainLabels).toHaveLength(10)
    expect(shownLabels(panel)).toEqual(mainLabels)

    const texts = rowTexts(panel)
    const joined = texts.join('\n')
    for (const label of ['样例丙', '样例己', '样例壬']) expect(joined).not.toContain(label)
    for (const label of mainLabels) expect(joined).toContain(label)
    expect(joined).not.toMatch(/辅助·(?:标题|摘要)/)
    expect(receiptList(panel).querySelectorAll('[data-sfl-aux="true"]')).toHaveLength(0)

    await click(control(panel, 'receipt-filter-all'))
    expect(shownLabels(panel)).toEqual(labelsOf(RECEIPTS.slice(0, 10)))
    expectLocalOnly(dock, panel, sentAtOpen)
  })

  it('没有辅助或异常的普通记录不增加操作', async () => {
    const dock = await mountDock(container, makeView({ receipts: [RECEIPTS[0]!] }))
    await click(dock.trigger())
    expect(receiptList(dock.panel()!).querySelector('button')).toBeNull()
    expect(shownLabels(dock.panel()!)).toEqual(['样例甲'])
  })

  it('迟到的唯一异常解决后仍能看见全部，刷新不重新发出请求', async () => {
    const sample = [RECEIPTS[0]!, RECEIPTS[11]!]
    const dock = await mountDock(container, makeView({ receipts: sample }))
    await click(dock.trigger())
    const panel = dock.panel()!
    const issues = control(panel, 'receipt-filter-issues')
    await click(issues)
    expect(issues.getAttribute('aria-pressed')).toEqual('true')
    expect(shownLabels(panel)).toEqual(['样例丑'])
    dock.setView(makeView({ receipts: sample.map(row => ({ ...row, state: 'ok' })) }))
    const n = dock.sent.length
    await click(control(panel, 'refresh'))
    if (!rowTexts(panel).length) {
      const list = receiptList(panel)
      expect(squash(visibleText(list))).toMatch(/没有|暂无|无异常|已解决|已恢复/)
      await click(control(panel, 'receipt-filter-all'))
    }
    expect(shownLabels(panel)).toEqual(['样例甲','样例丑'])
    expect(dock.sent.slice(n).every(cmd => cmd.kind==='read' || cmd.kind==='refresh')).toBe(true)
  })
})
