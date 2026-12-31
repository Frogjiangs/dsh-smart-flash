// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { QuotaWaitLine } from '../../../subscription/client-pending.tsx'
import { type LiveReceiptExt, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { cleanups, click, makeView, mountDock, T0 } from '../subscription-ui/fixture.tsx'

let root: Root | undefined
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(T0); setLocale('zh') })
afterEach(() => {
  for (const close of cleanups.splice(0)) act(() => close())
  act(() => root?.unmount()); root = undefined; document.body.innerHTML = ''
  vi.restoreAllMocks(); resetLocaleForTests()
})

const limited = { tokenLimit: 'output', output: 1 } as const
const row = (patch: Partial<LiveReceiptExt> = {}, order = 1): LiveReceiptExt => ({
  route: 'go', endpointId: 'go-1', label: 'Go', provider: 'opencode-go', at: T0 - 1_000 + order * 20,
  sentAt: T0 - 1_000 + order * 20, endedAt: T0 - 995 + order * 20, localSequence: order,
  state: 'ok', input: 10, output: 2, ...patch,
})
async function show(receipts: LiveReceiptExt[], other: Partial<LiveViewExt> = {}) {
  const notice = document.createElement('div'), dock = document.createElement('div')
  document.body.append(notice, dock)
  root = createRoot(notice)
  await act(async () => root!.render(<QuotaWaitLine id="one" readOnly={false}/>))
  const live = await mountDock(dock, makeView({ receipts, ...other }), { id: 'one' })
  await click(live.trigger())
  const panel = live.panel()!
  expect(panel).toBeTruthy()
  return {
    notice: notice.textContent, last: panel.querySelector('[data-sfl="last-used"]')?.textContent,
    rows: [...panel.querySelectorAll('[data-sfl="receipt-row"]')].map(r => r.textContent),
    stats: panel.querySelector('[data-sfl="session-metrics"]')?.textContent,
  }
}

it.each(['zh', 'en'] as const)('distinguishes the last reply from the measured requests (%s)', async lang => {
  setLocale(lang)
  const p = await show([row(), row(limited, 2)])
  const label = lang === 'zh' ? /输出上限/ : /Output limit/i
  expect(p.notice).toMatch(lang === 'zh' ? /1 个 token.*输出上限.*新开对话/ : /1 token.*output limit.*new chat/i)
  expect(p.last).toMatch(label)
  expect(p.rows[0]).toMatch(label)
  expect(p.rows[1]).not.toMatch(label)
  expect(p.stats).toMatch(lang === 'zh' ? /其中 1 条达到输出上限/ : /1 reached the output limit/i)
  expect(p.stats).toContain('20')
})
it.each(['zh', 'en'] as const)('gives the actual reason for a context rejection (%s)', async lang => {
  setLocale(lang)
  const p = await show([row({ state: 'refused', refusal: 'request', tokenLimit: 'context', output: undefined })])
  const reason = lang === 'zh' ? /超出上下文窗口/ : /context window/i
  expect(p.rows[0]).toMatch(reason)
  expect(p.last).toMatch(reason)
  expect(p.last).not.toMatch(/请求有误|invalid request/i)
  expect(p.notice).toBe('')
})
it('does not infer overflow from an ordinary invalid request', async () => {
  const p = await show([row({ state: 'refused', refusal: 'request', output: undefined })])
  expect(p.last).toMatch(/请求有误/)
  expect(p.rows[0]).toMatch(/请求有误/)
  expect(p.notice).toBe('')
})
it('does not suggest resending while the next dispatch has no outcome', async () => {
  const r = row(limited)
  const sent = { route: r.route, endpointId: r.endpointId, provider: r.provider, model: '', admittedAt: r.at }
  const projection = { lastReceipt: { ...sent, state: 'ok', input: 10, output: 1 }, lastDispatch: { ...sent, admittedAt: T0 } } as const
  const p = await show([r], { projection })
  expect(p.last).toMatch(/输出上限/)
  expect(p.notice).toBe('')
})
it('keeps the existing loss alert ahead of the single token hint', async () => {
  const p = await show([row(limited)], { leftOut: { when: 'next', messages: 2, chars: 503_000 } })
  expect(p.notice).toMatch(/2 条消息/)
  expect(p.notice).not.toMatch(/1 个 token/)
  expect(p.rows[0]).toMatch(/输出上限/)
})
it('keeps an official receipt and payment reason visible', async () => {
  const p = await show([row({ ...limited, route: OFFICIAL_BALANCE_ROUTE, endpointId: 'deepseek-api-1', provider: 'deepseek', label: 'DeepSeek', balancePick: 'full' })])
  expect(p.rows[0]).toMatch(/官方余额.*输出上限.*订阅没有可用空位/)
})
it.each([
  ['normal one-token answer', [row({ output: 1 })]],
  ['normal answer after compaction', [row(limited), row({}, 2)]],
  ['the next turn has started', [row(limited), row({ state: 'pending' }, 2)]],
  ['only an auxiliary send was limited', [row(), row({ ...limited, auxiliary: true }, 2)]],
  ['user stopped the next turn', [row(limited), row({ state: 'cancelled' }, 2)]],
  ['the limited send was cancelled', [row({ ...limited, state: 'cancelled' })]],
  ['a later main send did not go out', [row(limited), row({ state: 'unsent' }, 2)]],
  ['the count is absent', [row({ tokenLimit: 'output', output: undefined })]],
  ['a longer response ran to its configured cap', [row({ tokenLimit: 'output', output: 2_000 })]],
  ['two simultaneous receipts cannot be told apart', [row(limited), row({ output: 1 })]],
] as const)('does not show a single-token warning for %s', async (_, records) => {
  expect((await show([...records])).notice).toBe('')
})
it('does not hide the main reply when a title succeeds', async () => {
  const p = await show([row(limited), row({ auxiliary: true }, 2)])
  expect(p.notice).toMatch(/1 个 token/)
})
