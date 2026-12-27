// @vitest-environment jsdom
/** 0.3.21 · rc.3 未验证版本注入 host_api_changed / line=deepseek-account：
 *  账号线的兼容说明与草稿影响句讲清 DSH 登录账号、官方余额、兼容待确认、只用订阅无需开官方；
 *  不把这条记录说成整个 DSH 接口变了。其它 line/kind、指代与多条计数保持原样。 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem, LiveCommand, LiveMeter } from '../../../subscription/contracts.ts'
import { Dock } from '../../../subscription/client.tsx'
import { T0, cleanups, click, fakeDirectory, makeView, mountDock, setViewport, tick } from './fixture.tsx'
import { served } from './served.ts'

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

const missing = () => ({ eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' }) as unknown as LiveMeter
/** 原始 rc.3 首装无配置：没有接入来源，官方余额路由也不存在（关着）。 */
const freshView = (differences: DifferenceItem[]) =>
  served(makeView({ pick: 'auto', meters: { go: missing(), ollama: missing() }, differences }))

function expectAccountCompatNote(text: string): void {
  expect(text).toMatch(/DSH[^。；\n]{0,10}登录[^。；\n]{0,4}账号/)
  expect(text).toContain('官方余额')
  expect(text).toMatch(/还不确定[^。；\n]{0,30}能不能用/)
  expect(text).toMatch(/只用订阅[^。；\n]{0,4}不用管/)
  expect(text).not.toMatch(/DSH 有变化|请更新 Smart Flash|更新插件/)
  expect(text).not.toMatch(/已(?:经)?(?:登录|开启|启用|打开|改走|切线|切到)|发生(?:了)?消费|全部功能不可用|所有功能不可用/)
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

async function openCardAndCopy(view: ReturnType<typeof makeView>) {
  const writeText = mockClipboard()
  const d = await mountDock(container, view)
  await click(d.trigger())
  const card = d.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
  const shown = card.querySelector('p')?.textContent ?? ''
  const before = d.sent.length
  await click(card.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
  expect(writeText).toHaveBeenCalledTimes(1)
  const draft = writeText.mock.calls[0]![0]!
  // 只写本地剪贴板：不触发宿主命令、不自动发单、不改开关或选路。
  expect(d.sent).toHaveLength(before)
  expect(d.sent.filter(c => c.kind !== 'read' && c.kind !== 'refresh')).toEqual([])
  return { d, shown, draft }
}

describe('账号线兼容说明 · rc.3 未配置首屏', () => {
  it('面板影响说明与草稿影响句都说清账号兼容待确认、只用订阅无需开官方；草稿仍带 [opaque] 数据行', async () => {
    const { d, shown, draft } = await openCardAndCopy(freshView([ACCT_DIFF]))
    expectAccountCompatNote(shown)
    expectAccountCompatNote(draft)
    expect(draft).toContain('host_api_changed')
    expect(draft).toContain('deepseek-account')
    expect(draft).toMatch(/预期结果\s*\[opaque\]/)
    expect(draft).toMatch(/实际结果\s*\[opaque\]/)
    expect(d.sent.some(c => c.kind === 'setOfficial' || c.kind === 'changePlan' || c.kind === 'pick')).toBe(false)
  })

  it('新建本地排查草稿时传给 open 的文本同样合规，只发已读确认、不碰开关', async () => {
    const open = vi.fn(async (_prompt: string) => true)
    let current = freshView([ACCT_DIFF])
    const sent: LiveCommand[] = []
    const channel = vi.fn(async (cmd: LiveCommand) => {
      sent.push(cmd)
      if (cmd.kind === 'markDifferencesSeen') current = { ...current, differences: [] }
      return current
    })
    const host = document.createElement('div')
    container.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(<Dock id="sess-rc3-account" channel={channel} directory={fakeDirectory(true)} readOnly={false} draftHost={{ ready: () => true, open }} />)
      await tick()
    })
    await click(host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!)
    const card = document.body.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expectAccountCompatNote(card.querySelector('p')?.textContent ?? '')
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(open).toHaveBeenCalledTimes(1)
    const prompt = open.mock.calls[0]![0]!
    expectAccountCompatNote(prompt)
    expect(prompt).toMatch(/预期结果\s*\[opaque\]/)
    expect(prompt).toMatch(/实际结果\s*\[opaque\]/)
    const kinds = sent.map(c => c.kind)
    expect(kinds).toContain('markDifferencesSeen')
    expect(kinds.filter(k => k !== 'read' && k !== 'refresh' && k !== 'markDifferencesSeen')).toEqual([])
    expect(sent.some(c => c.kind === 'setOfficial' || c.kind === 'changePlan' || c.kind === 'pick')).toBe(false)
  })

  it('多条时首条为账号线：折叠汇总保留「共 N 项」，两项各自独立展示与复制草稿', async () => {
    const other = diffOf({
      kind: 'schema_changed',
      line: 'go',
      expected: 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',
      observed: '{data:{pct:number},window_reset:string}',
      count: 3,
    })
    const writeText = mockClipboard()
    const d = await mountDock(container, makeView({ pick: 'go', differences: [ACCT_DIFF, other] }))
    await click(d.trigger())
    const card = d.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(card.querySelector('[data-sfl="diff-list"] > summary')?.textContent).toMatch(/共\s*2\s*项/)
    expect(card.textContent).toContain('草稿只包含对应这一项')
    const items = [...card.querySelectorAll<HTMLElement>('[data-sfl="diff-item"]')]
    expect(items).toHaveLength(2)

    const before = d.sent.length
    expectAccountCompatNote(items[0]!.querySelector('p')?.textContent ?? '')
    await click(items[0]!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(writeText).toHaveBeenCalledTimes(1)
    const draft1 = writeText.mock.calls[0]![0]!
    expectAccountCompatNote(draft1)
    expect(draft1).toContain('host_api_changed')
    expect(draft1).toContain('deepseek-account')
    expect(draft1).toMatch(/预期结果\s*\[opaque\]/)
    expect(draft1).toMatch(/实际结果\s*\[opaque\]/)
    expect(draft1).not.toContain('schema_changed')

    const secondText = items[1]!.querySelector('p')?.textContent ?? ''
    expect(secondText).toContain('OpenCode Go')
    expect(secondText).not.toMatch(/登录账号|还不确定|只用订阅/)
    await click(items[1]!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(writeText).toHaveBeenCalledTimes(2)
    const draft2 = writeText.mock.calls[1]![0]!
    expect(draft2).toContain('schema_changed')
    expect(draft2).toMatch(/线路\s+go（schema_changed）/)
    expect(draft2).not.toMatch(/登录账号|还不确定|只用订阅/)
    expect(d.sent).toHaveLength(before)
    expect(d.sent.filter(c => c.kind !== 'read' && c.kind !== 'refresh')).toEqual([])
  })

  it('其它 host_api_changed（line=dsh）仍保留通用 DSH 接口提示，不套用账号兼容说法', async () => {
    const dsh = diffOf({ kind: 'host_api_changed', line: 'dsh', expected: 'ctx.settings.describe -> array', observed: 'object{...}' })
    const { shown, draft } = await openCardAndCopy(makeView({ differences: [dsh] }))
    expect(shown).toContain('DSH 有变化')
    expect(shown).not.toContain('ctx.settings.describe')
    expect(shown).toMatch(/请更新插件/)
    expect(shown).not.toMatch(/登录账号|还不确定|只用订阅/)
    expect(draft).toContain('DSH 有变化')
    expect(draft).toContain('\n预期结果　ctx.settings.describe -> array\n实际结果　')
    expect(draft).toMatch(/请更新插件/)
    expect(draft).not.toMatch(/登录账号|还不确定|只用订阅/)
  })

  it('其它类型与指代不变：schema_changed/go 仍称 OpenCode Go、保留次数与其它订阅线去向提示', async () => {
    const schema = diffOf({
      kind: 'schema_changed',
      line: 'go',
      expected: 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',
      observed: '{data:{pct:number},window_reset:string}',
      count: 3,
    })
    const { shown, draft } = await openCardAndCopy(makeView({ pick: 'go', differences: [schema] }))
    expect(shown).toContain('OpenCode Go')
    expect(shown).toMatch(/返回格式变了|格式变了/)
    expect(shown).toMatch(/已\s*3\s*次/)
    expect(shown).toMatch(/订阅线/)
    expect(shown).toMatch(/本会话/)
    expect(shown).not.toMatch(/登录账号|还不确定|只用订阅/)
    expect(draft).toContain('OpenCode Go')
    expect(draft).toContain('schema_changed')
    expect(draft).not.toMatch(/登录账号|还不确定|只用订阅/)
  })
})
