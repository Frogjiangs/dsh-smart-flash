// @vitest-environment jsdom
/**
 * 0.4.21 · 主面板直达异常（真实 Dock/面板，纯内存视图）：
 * - 只有成功、在跑、取消时不显示 data-sfl="jump-issues"。
 * - 多账号、超过 10 条（含默认窗口外的较早异常与辅助异常）时，直达入口显示正确异常总数；
 *   只认 refused/unknown/error/failed/unsent 五种。点击只筛选已有记录、不发宿主指令、焦点进入「最近的请求」。
 * - 全部都是异常时入口仍在，点击同样可用。
 * - 刷新补回迟到答复（unknown → ok）后计数减少，全部恢复后入口移除。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, goUsed, mountDock, setViewport, view3, visibleText } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Receipt = LiveViewExt['receipts'][number] & { purpose?: string; reason?: string }

let container: HTMLDivElement

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { queueMicrotask(() => cb(0)); return 1 })
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const squash = (s: string | null | undefined) => (s ?? '').replace(/[\s\u3000]+/g, ' ').trim()

function viewWith(receipts: Receipt[]): LiveViewExt {
  return view3({ a: goUsed(15, 25, 35), b: goUsed(20, 30, 40), c: goUsed(10, 20, 30) }, { receipts })
}

const ACCOUNTS = {
  a: { route: 'go', endpointId: 'go-a1', label: '主号', provider: 'opencode-go' },
  b: { route: 'go', endpointId: 'go-b1', label: '备用', provider: 'opencode-go-2' },
  c: { route: 'go', endpointId: 'go-c1', label: '三号', provider: 'opencode-go-3' },
  o1: { route: 'ollama', endpointId: 'ol-11', label: 'Ollama 1', provider: 'ollama-cloud' },
  o2: { route: 'ollama', endpointId: 'ol-21', label: 'Ollama 2', provider: 'ollama-cloud-2' },
} as const

const r = (acct: keyof typeof ACCOUNTS, minutes: number, state: string, extra: Partial<Receipt> = {}): Receipt =>
  ({ ...ACCOUNTS[acct], state, at: T0 - minutes * 60_000, ...extra })

async function open(receipts: Receipt[]) {
  const dock = await mountDock(container, viewWith(receipts))
  await click(dock.trigger())
  const panel = dock.panel()
  expect(panel, '应打开主面板').toBeTruthy()
  expect(panel!.getAttribute('data-sfl-page')).toBe('main')
  return { dock, panel: panel! }
}

const jumpOf = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[data-sfl="jump-issues"]')

function expectCount(el: HTMLElement, n: number): void {
  const text = squash(visibleText(el))
  expect(text, '直达入口应显示正确的异常总数').toMatch(new RegExp(`(?:^|\\D)${n}(?:\\D|$)`))
}

function receiptRows(panel: HTMLElement): string[] {
  const list = panel.querySelector<HTMLElement>('[data-sfl="receipts"]')
  expect(list, '面板里应有最近的请求').toBeTruthy()
  return [...list!.querySelectorAll<HTMLElement>('li')].map(row => squash(visibleText(row)))
}

function expectFocusReceipts(panel: HTMLElement): void {
  const active = document.activeElement as HTMLElement | null
  expect(active, '点击后焦点应进入最近的请求').toBeTruthy()
  const receipts = panel.querySelector<HTMLElement>('[data-sfl="receipts"]')
  expect(receipts!.contains(active)).toBe(true)
  const text = squash(visibleText(active!)) + ' ' + (active!.getAttribute('aria-label') ?? '')
  expect(text).toContain('最近的请求')
}

describe('主面板直达异常', () => {
  it('只有成功、在跑、取消时不显示直达异常入口', async () => {
    const { panel } = await open([
      r('a', 1, 'ok'),
      r('b', 2, 'pending'),
      r('c', 3, 'running'),
      r('o1', 4, 'cancelled'),
    ])
    expect(jumpOf(panel)).toBeNull()
  })

  it('多账号超过十条时直达入口显示全部异常总数，点击只筛选并聚焦最近的请求', async () => {
    const receipts: Receipt[] = [
      r('a', 1, 'ok'),
      r('b', 2, 'pending'),
      r('c', 3, 'ok', { auxiliary: true, purpose: 'title' }),
      r('a', 4, 'cancelled'),
      r('o2', 5, 'running'),
      r('b', 6, 'error', { auxiliary: true, purpose: 'summary', label: '辅助错误' }),
      r('c', 7, 'ok'),
      r('o1', 8, 'unsent', { label: '旧未发出' }),
      r('a', 9, 'ok', { auxiliary: true, purpose: 'title' }),
      r('b', 10, 'timeout'),
      r('c', 11, 'refused', { label: '较早拒绝' }),
      r('o1', 12, 'unknown', { label: '较早未知' }),
      r('b', 13, 'failed', { auxiliary: true, purpose: 'title', label: '较早辅助失败' }),
      r('o2', 14, 'ok'),
      r('a', 15, 'ok'),
    ]
    const { dock, panel } = await open(receipts)
    const jump = jumpOf(panel)
    expect(jump, '异常总数大于零时应显示直达入口').toBeTruthy()
    expectCount(jump!, 5)

    const before = receiptRows(panel)
    expect(before).toHaveLength(10)
    expect(before.join('\n')).not.toContain('较早拒绝')

    const sent = dock.sent.length
    await click(jump!)
    expect(dock.sent.slice(sent), '点击直达入口不应向宿主发指令').toEqual([])
    expect(panel.getAttribute('data-sfl-page')).toBe('main')

    const rows = receiptRows(panel)
    expect(rows).toHaveLength(5)
    const markers = ['辅助错误', '旧未发出', '较早拒绝', '较早未知', '较早辅助失败']
    const joined = rows.join('\n')
    for (const marker of markers) expect(joined, `筛选结果缺少 ${marker}`).toContain(marker)
    expect(markers.map(marker => rows.findIndex(row => row.includes(marker)))).toEqual([0, 1, 2, 3, 4])
    expect(rows[0]).toContain('失败')
    expect(rows[0]).toContain('标题、摘要等 · ')
    expect(rows[1]).toContain('未发出')
    expect(rows[2]).toContain('被拒绝')
    expect(rows[3]).toContain('结果未知')
    expect(rows[4]).toContain('失败')
    expect(rows[4]).toContain('标题、摘要等 · ')
    expect(joined).not.toMatch(/已完成|在跑|已取消|timeout/)
    expectFocusReceipts(panel)
  })

  it('全部记录都是异常时直达入口仍在，点击同样筛选并聚焦', async () => {
    const receipts: Receipt[] = [
      r('a', 1, 'refused'),
      r('b', 2, 'unknown', { auxiliary: true, purpose: 'title' }),
      r('c', 3, 'unsent'),
    ]
    const { dock, panel } = await open(receipts)
    const jump = jumpOf(panel)
    expect(jump, '全部都是异常时也应提供直达入口').toBeTruthy()
    expectCount(jump!, 3)

    const sent = dock.sent.length
    await click(jump!)
    expect(dock.sent.slice(sent), '点击直达入口不应向宿主发指令').toEqual([])

    const rows = receiptRows(panel)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('被拒绝')
    expect(rows[1]).toContain('结果未知')
    expect(rows[1]).toContain('标题、摘要等')
    expect(rows[2]).toContain('未发出')
    expect(rows.join('\n')).not.toMatch(/已完成|在跑|已取消/)
    expectFocusReceipts(panel)
  })

  it('刷新补回迟到答复后异常计数减少，全部恢复后入口移除', async () => {
    const base: Receipt[] = [
      r('a', 1, 'unknown'),
      r('b', 2, 'ok'),
      r('o1', 3, 'unknown'),
    ]
    const dock = await mountDock(container, viewWith(base))
    await click(dock.trigger())
    const panel = dock.panel()!
    expectCount(jumpOf(panel)!, 2)

    const refresh = () => click(panel.querySelector<HTMLButtonElement>('button[data-sfl="refresh"]')!)
    dock.setView(viewWith(base.map((row, i) => i === 0 ? { ...row, state: 'ok' } : row)))
    await refresh()
    expect(jumpOf(panel), '还有一条异常时入口仍在').toBeTruthy()
    expectCount(jumpOf(panel)!, 1)

    dock.setView(viewWith(base.map(row => ({ ...row, state: 'ok' }))))
    await refresh()
    expect(jumpOf(panel), '全部恢复后直达入口应移除').toBeNull()
  })
})
