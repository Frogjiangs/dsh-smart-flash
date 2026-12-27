// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem } from '../../../subscription/contracts.ts'
import { T0, cleanups, click, defaultPlan, makeView, mountDock, setViewport, statusesOf } from './fixture.tsx'

type DiffKind = Extract<DifferenceItem['kind'], 'schema_changed' | 'unknown_error'>

function diffOf(kind: DiffKind): DifferenceItem {
  return {
    fingerprint: `${kind}:go`,
    kind,
    line: 'go',
    expected: kind === 'schema_changed' ? 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}' : 'known error code',
    observed: kind === 'schema_changed' ? '{data:{pct:number},window_reset:string}' : 'HTTP_451',
    count: 3,
    firstSeenAt: '2026-12-17T08:12:00.000Z',
    lastSeenAt: '2026-12-17T08:27:00.000Z',
    pluginVersion: '0.2.25',
    dshVersion: '0.3.0-rc.2',
    status: 'unread',
  }
}

function viewWithoutOtherLine(kind: DiffKind) {
  const plan = defaultPlan()
  const withoutOllama = {
    ...plan,
    endpoints: plan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
  }
  return makeView({
    endpointPlan: withoutOllama,
    endpoints: statusesOf(withoutOllama),
    pick: 'go',
    differences: [diffOf(kind)],
  })
}

// 卡片显示和复制出的草稿共用同一段影响说明；不能把“别的订阅线可用”写成“本会话已经切线”。
const SWITCHED_CLAIM = /(?<!是否)(?<!有没有)(?<!并非)(?<!不是)(?<!并不)(?<!不表示)(?<!不代表)(?<!不能证明)(?<!无法确认)已(?:经)?(?:改走|改线|改道|切线|切到|切换|换到|换线|改用|走别)/

function expectNoSwitchClaim(text: string): void {
  expect(text).not.toContain('活已改走')
  expect(text).not.toContain('这条线先歇着')
  expect(text).not.toMatch(SWITCHED_CLAIM)
}

function expectOtherLineGuidance(text: string): void {
  expect(text).not.toMatch(/(?:没有|无)[^。；\n]{0,12}(?:别的|其它|其他)[^。；\n]{0,6}(?:可用|能用)/)
  expect(text).toContain('订阅线')
  expect(text).toMatch(/其它|其他|别的|另有|还有/)
  expect(text).toMatch(/(?<!不)(?<!没)(?:可用|能用)/)
  expect(text).toMatch(/本会话|最近的请求/)
  expectNoSwitchClaim(text)
}

function expectNoOtherLineBoundary(text: string): void {
  expect(text).toContain('订阅线')
  expect(text).toMatch(/(?:没有|没看到|未看到|没发现|未发现|无)[^。；\n]{0,10}(?:别的|其它|其他)[^。；\n]{0,10}(?<!不)(?<!没)(?:可用|能用)/)
  expect(text).not.toMatch(/(?:所有|全部|任何)[^。；\n]{0,6}(?:线路|订阅线)[^。；\n]{0,6}(?:不可用|不能用|用不了|都不可用)/)
  expectNoSwitchClaim(text)
}

function mockClipboard() {
  const writeText = vi.fn(async (_s: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

let container: HTMLDivElement

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 800)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  container.remove()
  vi.restoreAllMocks()
})

async function openCardAndCopy(kind: DiffKind, view = makeView({ pick: 'go', differences: [diffOf(kind)] })) {
  const writeText = mockClipboard()
  const d = await mountDock(container, view)
  expect(d.trigger().getAttribute('data-sfl-pick')).toBe('go')
  await click(d.trigger())
  const card = d.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
  const shown = card.querySelector('p')?.textContent ?? ''
  const before = d.sent.length
  await click(card.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
  expect(writeText).toHaveBeenCalledTimes(1)
  const draft = writeText.mock.calls[0]![0]!
  // 复制到本地剪贴板，不触发宿主命令、不自动发送，也不替用户确认。
  expect(d.sent).toHaveLength(before)
  expect(d.panel()?.querySelector('[data-sfl="diff-card"]')).not.toBeNull()
  return { shown, draft }
}

const CASES = [
  ['schema_changed', '发来的数据格式变了'],
  ['unknown_error', '没见过的错误'],
] as const

describe('差异提醒证据边界：其它可用订阅线不等于本会话已切线', () => {
  it.each(CASES)('%s：本会话仍选原线时，提示其它订阅线可用并引导查实际去向', async (kind, phrase) => {
    const { shown, draft } = await openCardAndCopy(kind)
    expect(shown).toContain(phrase)
    expectOtherLineGuidance(shown)
    expect(draft).toContain(kind)
    expect(draft).toContain(phrase)
    expectOtherLineGuidance(draft)
  })

  it.each(CASES)('%s：没有别的可用订阅线时，卡片和草稿都只说到无其它可用订阅线', async (kind, phrase) => {
    const { shown, draft } = await openCardAndCopy(kind, viewWithoutOtherLine(kind))
    expect(shown).toContain(phrase)
    expectNoOtherLineBoundary(shown)
    expect(draft).toContain(kind)
    expect(draft).toContain(phrase)
    expectNoOtherLineBoundary(draft)
  })
})
