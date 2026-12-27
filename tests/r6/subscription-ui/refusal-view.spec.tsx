// @vitest-environment jsdom
/**
 * 0.4.23 · 拒绝原因随本次请求保留（真实 Dock/面板，纯内存视图）：
 * - refused 回执按限定分类说明；参数类拒绝不能写成限流，线路后来的报错不能改写当次原因。
 * - 同线后来成功时，较早拒绝仍保留当时原因；主回答只看主请求，辅助请求的拒绝不串到主回答。
 * - 没有分类证据的拒绝直说原因未记录，不编造限流原因。
 * - unknown 仍先提醒核对会话回复，不自动重发。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, makeView, mountDock, setViewport, visibleText } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type BaseReceipt = LiveViewExt['receipts'][number]
/** 兼容旧版类型：refusal 先按 unknown 传入，测试本身可在旧版执行并显示失败。 */
type Receipt = Omit<BaseReceipt, 'refusal'> & {
  refusal?: unknown
  purpose?: string
  reason?: string
}
const asReceipts = (rows: Receipt[]): BaseReceipt[] => rows as unknown as BaseReceipt[]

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

const squash = (s: string | null | undefined) => (s ?? '').replace(/[\s\u3000]+/g, ' ').trim()
const textOf = (el: Element | null | undefined): string => el ? squash(visibleText(el)) : ''

/** 可见文本，加上 title / aria-label / aria-describedby 指向的读屏原文。 */
function accessibleText(el: Element | null | undefined): string {
  if (!el) return ''
  const bits: string[] = [visibleText(el)]
  const add = (n: Element) => {
    for (const attr of ['title', 'aria-label']) {
      const v = n.getAttribute(attr)
      if (v) bits.push(v)
    }
    const ids = n.getAttribute('aria-describedby')
    if (ids) for (const id of ids.split(/\s+/)) {
      const t = id ? document.getElementById(id)?.textContent : undefined
      if (t) bits.push(t)
    }
  }
  add(el)
  for (const n of el.querySelectorAll('*')) add(n)
  return squash(bits.join(' '))
}

/** 去掉「不是限流 / 并非限流 / 不能当作限流」这类否定说法后，再看是否真的声称限流。 */
function claimsRateLimit(text: string): boolean {
  return /限流|429|冷却|频繁/.test(text.replace(/(?:不是|并非|而非|而不是|不要|不能|别)[^，。；;]{0,10}限流/g, ''))
}

const REQUEST_CAUSE = /参数|输入|请求(?:本身|内容|格式|有误|无效|不对|错误|不被接受|不符合|不支持|过大|过长|超限)|内容(?:不被接受|有误|不符合|超限|过大)/
const BILLING_CAUSE = /余额|欠费|充值|付费|付款|费用|额度不足/
const UNKNOWN_CAUSE = /没记下原因/
const RATE_CAUSE = /限流|429|频繁/
const CHECK_FIRST = /请先看对话里有没有回答/

const go = (minutes: number, state: string, extra: Partial<Receipt> = {}): Receipt => ({
  route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go',
  state, at: T0 - minutes * 60_000, ...extra,
})
const ollama = (minutes: number, state: string, extra: Partial<Receipt> = {}): Receipt => ({
  route: 'ollama', endpointId: 'ollama-1', label: 'Ollama 主接入', provider: 'ollama-cloud',
  state, at: T0 - minutes * 60_000, ...extra,
})

async function open(rows: Receipt[], over: Partial<LiveViewExt> = {}) {
  const dock = await mountDock(container, makeView({ receipts: asReceipts(rows), ...over }))
  await click(dock.trigger())
  const panel = dock.panel()
  expect(panel, '应打开主面板').toBeTruthy()
  const list = panel!.querySelector<HTMLElement>('[data-sfl="receipts"]')
  const rowEls = list ? [...list.querySelectorAll<HTMLElement>('li')] : []
  const last = panel!.querySelector<HTMLElement>('[data-sfl="last-used"]')
  return {
    dock,
    panel: panel!,
    rows: rowEls.map(textOf),
    rowsAny: rowEls.map(accessibleText),
    last: textOf(last),
    lastAny: accessibleText(last),
  }
}

describe('拒绝原因随本次请求保留', () => {
  it('参数类拒绝说明请求原因，不写成限流，也不被线路后来的限流报错改写', async () => {
    const base = makeView()
    const { rows, rowsAny, last, lastAny } = await open(
      [go(1, 'refused', { refusal: 'request' })],
      { meters: { ...base.meters, go: { ...base.meters.go!, eligible: false, reason: 'RATE_LIMITED' } } },
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('被拒绝')
    expect(rows[0]).toMatch(REQUEST_CAUSE)
    expect(claimsRateLimit(rowsAny[0]!), '请求行不应把参数类拒绝说成限流').toBe(false)
    expect(last).toContain('被拒绝')
    expect(last).toMatch(REQUEST_CAUSE)
    expect(claimsRateLimit(lastAny), '最后一条拒绝的建议应沿用当次原因，而非线路后来的限流报错').toBe(false)
  })

  it('同线实际拒绝后又有成功，较早记录仍保留当时原因', async () => {
    const { rows, rowsAny, last, lastAny } = await open([
      go(1, 'ok', { input: 20, output: 8 }),
      go(5, 'refused', { refusal: 'billing' }),
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('Go 主接入')
    expect(rows[0]).toContain('已完成')
    expect(rows[0]).not.toMatch(/被拒绝|没记下原因/)
    expect(claimsRateLimit(rowsAny[0]!)).toBe(false)
    expect(rows[1]).toContain('Go 主接入')
    expect(rows[1]).toContain('被拒绝')
    expect(rows[1]).toMatch(BILLING_CAUSE)
    expect(claimsRateLimit(rowsAny[1]!)).toBe(false)
    expect(last).toContain('已完成')
    expect(last).not.toMatch(/被拒绝|没记下原因/)
    expect(claimsRateLimit(lastAny)).toBe(false)
  })

  it('辅助请求被拒绝，不冒充主回答，也不改主回答提示', async () => {
    const { rows, rowsAny, last, lastAny } = await open([
      go(1, 'refused', { refusal: 'rate', auxiliary: true, purpose: 'title' }),
      go(3, 'ok', { input: 5, output: 2 }),
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('标题、摘要等')
    expect(rows[0]).toContain('被拒绝')
    expect(rows[0]).toMatch(RATE_CAUSE)
    expect(rows[1]).toContain('已完成')
    expect(claimsRateLimit(rowsAny[1]!)).toBe(false)
    expect(last).toContain('Go 主接入')
    expect(last).toContain('已完成')
    expect(lastAny).not.toMatch(/被拒绝|标题、摘要等|没记下原因/)
    expect(claimsRateLimit(lastAny)).toBe(false)
  })

  it('辅助请求成功不顶掉主请求的拒绝，给建议仍按主请求那次原因', async () => {
    const { rows, last, lastAny } = await open([
      ollama(1, 'ok', { auxiliary: true, purpose: 'summary', input: 4, output: 1 }),
      go(3, 'refused', { refusal: 'request' }),
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('标题、摘要等')
    expect(rows[0]).toContain('已完成')
    expect(rows[1]).toContain('被拒绝')
    expect(rows[1]).toMatch(REQUEST_CAUSE)
    expect(last).toContain('Go 主接入')
    expect(last).toContain('被拒绝')
    expect(last).toMatch(REQUEST_CAUSE)
    expect(lastAny).not.toMatch(/Ollama|标题、摘要等|已完成/)
    expect(claimsRateLimit(lastAny)).toBe(false)
  })

  it('没有分类证据的拒绝直说原因未记录，不编造限流原因', async () => {
    const { rows, rowsAny, last, lastAny } = await open([ollama(1, 'refused')])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('被拒绝')
    expect(rows[0]).toMatch(UNKNOWN_CAUSE)
    expect(claimsRateLimit(rowsAny[0]!)).toBe(false)
    expect(last).toContain('被拒绝')
    expect(last).toMatch(UNKNOWN_CAUSE)
    expect(claimsRateLimit(lastAny)).toBe(false)
  })

  it('unknown 仍提醒先核对会话回复，不自动重发', async () => {
    const { dock, rows, rowsAny, last, lastAny } = await open([go(1, 'unknown')])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('结果未知')
    expect(claimsRateLimit(rowsAny[0]!)).toBe(false)
    expect(last).toContain('结果未知')
    expect(last).toMatch(CHECK_FIRST)
    expect(claimsRateLimit(lastAny)).toBe(false)
    expect(lastAny).not.toMatch(/自动重发|自动重试|将重发|已重发/)
    expect(dock.sent.every(cmd => cmd.kind === 'read' || cmd.kind === 'refresh')).toBe(true)
  })
})
