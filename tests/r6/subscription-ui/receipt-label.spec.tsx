// @vitest-environment jsdom
/**
 * 0.3.17 · 主面板回执与思考强度文案回归（真实 Dock/面板，纯内存视图）：
 * - 在跑 / 上次回答 / 最近的请求里，DeepSeek 官方余额保留 DeepSeek 身份、官方标记和不同账号名，但不再相邻重复。
 * - 非官方线路不冒用官方标记；未发出的官方回执不当成已走官方（含 projection 只有 lastDispatch 没有 lastReceipt）。
 * - 默认思考说明显示为「思考：线路默认」，原文可从 title 或读屏文本查到；降档等其它说明仍完整可见。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, defaultPlan, iso, makeView, mountDock, setViewport, statusesOf, visibleText } from './fixture.tsx'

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

function officialView(opts: { on?: boolean; label?: string; receipts?: Receipt[]; projection?: LiveViewExt['projection'] } = {}): LiveViewExt {
  const on = opts.on ?? true
  const label = opts.label ?? 'DeepSeek 官方余额'
  const base = defaultPlan()
  const endpointPlan: EndpointPlan = {
    ...base,
    groups: [...base.groups, { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4 }],
    endpoints: [
      ...base.endpoints,
      { id: 'deepseek-api-1', label, route: 'deepseek-api', group: 'deepseek-api-main', limit: 4, enabled: on, ...(on ? { paidApproved: true } : {}), providerRef: 'deepseek' },
    ],
  }
  const dsStatus = on
    ? { state: 'ready' as const, checkState: 'ok' as const, inFlight: 0, groupInFlight: 0 }
    : { state: 'disabled' as const, checkState: 'off' as const, reason: '接入点已停用' }
  return makeView({
    endpointPlan,
    endpoints: statusesOf(endpointPlan, { 'deepseek-api-1': dsStatus }),
    pick: 'auto',
    providers: [{ id: 'deepseek', name: 'DeepSeek 官方余额', route: 'deepseek-api' }],
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'default', limitMode: 'fixed', inFlight: 0 },
    ],
    channels: [
      { id: 'go', name: 'OpenCode Go', shortName: 'Go', defaultProvider: 'opencode-go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
      { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', defaultProvider: 'ollama-cloud', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
      { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', defaultProvider: 'deepseek', billing: 'payg', quota: 'deepseek', enabled: on, autoEnrolled: false, limit: 4, limitSource: 'default' },
    ],
    meters: {
      go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 20, resetsAt: iso(T0 + 3_600_000), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
      ...(on ? { 'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, balanceCny: 86.2 } } : {}),
    },
    receipts: (opts.receipts ?? []) as LiveViewExt['receipts'],
    ...(opts.projection ? { projection: opts.projection } : {}),
  })
}

const squash = (s: string | null | undefined) => (s ?? '').replace(/[\s\u3000]+/g, ' ').trim()
const occurrences = (text: string, word: string) => text.split(word).length - 1

/** 官方回执/句子：保留 DeepSeek 身份和且仅一处官方标记；不接受相邻重复的「官方余额 官方余额」。 */
function expectOfficialOnce(el: Element | null | undefined, extras: string[] = []): string {
  expect(el).toBeTruthy()
  const text = squash(el?.textContent)
  expect(text).toContain('DeepSeek')
  expect(text).toContain('官方')
  // A zero count on subscription rows is informative only if real badges are observable.
  expect(el!.querySelectorAll('[data-sfl="official-badge"], [data-sfl="receipt-official"]')).toHaveLength(1)
  expect(occurrences(text, '官方'), `官方标记重复：${text}`).toBe(1)
  expect(text).not.toMatch(/官方(?:余额)?[\s\u3000]*[·・,，:：\-–—]?[\s\u3000]*官方/)
  for (const extra of extras) expect(text).toContain(extra)
  return text
}

/** 可见文本（不含 .sfl-sr），加上 title / aria-label / aria-describedby 指向的读屏原文。 */
function accessibleText(el: Element): string {
  const bits: string[] = [el.textContent ?? '']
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
  return bits.join(' ')
}

const EFFORT_DEFAULT = '思考：这条线路不能选强度，用它的默认值'
/** 0.4.36 及以前存下的写法。 */
const EFFORT_DEFAULT_OLD = '思考：按这条线路自己的默认（它不能指定思考强度）'
const EFFORT_SHORT = '思考：线路默认'
const EFFORT_DOWN = '思考：降到高（你选的是“最高”，这条线路最高只有“高”）'
const EFFORT_MISSING = '思考：高（这条线路没有“低”）'
const EFFORT_PAYG = '思考：不指定强度（这条线路按用量扣费，免得多扣钱）'

describe('最近的请求只计面板里列出来的记录', () => {
  async function open(receipts: Receipt[]) {
    const dock = await mountDock(container, makeView({ receipts }))
    await click(dock.trigger())
    return dock.panel()!
  }

  it('缺用量时未发出、在跑不写 token 未报告或 0，已完成仍写未报告；0、部分值、缓存照常显示', async () => {
    const panel = await open([
      { route: 'go', endpointId: 'go-1', label: '未发线路', provider: 'opencode-go', state: 'unsent', at: T0 - 1_000 },
      { route: 'go', endpointId: 'go-1', label: '排队线路', provider: 'opencode-go', state: 'pending', at: T0 - 2_000 },
      { route: 'go', endpointId: 'go-1', label: '流式线路', provider: 'opencode-go', state: 'running', at: T0 - 3_000 },
      { route: 'go', endpointId: 'go-1', label: '零值线路', provider: 'opencode-go', state: 'ok', at: T0 - 4_000, input: 0, output: 0 },
      { route: 'go', endpointId: 'go-1', label: '部分线路', provider: 'opencode-go', state: 'ok', at: T0 - 5_000, input: 1200 },
      { route: 'go', endpointId: 'go-1', label: '缓存线路', provider: 'opencode-go', state: 'ok', at: T0 - 6_000, input: 14200, output: 860, cacheRead: 13632 },
      { route: 'go', endpointId: 'go-1', label: '未上报线路', provider: 'opencode-go', state: 'ok', at: T0 - 7_000 },
    ])
    const rows = [...panel.querySelectorAll('[data-sfl="receipts"] li')].map(row => squash(visibleText(row)))
    expect(rows).toHaveLength(7)
    for (const row of rows.slice(0, 3)) expect(row).not.toMatch(/token|未报告|[入出] 0/)
    expect(rows[0]).toMatch(/未发出$/)
    expect(rows[1]).toMatch(/在跑$/)
    expect(rows[2]).toContain('在跑')
    expect(rows[3]).toContain('输入 0 · 输出 0')
    expect(rows[4]).toContain('输入 1,200 · 输出 —')
    expect(rows[5]).toContain('输入 14,200（缓存 96%）· 输出 860')
    expect(rows[6]).toMatch(/已完成.*没收到用量/)
  })

  it('打乱的 13 条只显示最新 10 条', async () => {
    const label = (n: number) => '样例记录 ' + String(n).padStart(2, '0')
    const panel = await open([9,1,13,4,11,2,7,12,5,10,3,8,6].map(n => ({
      route: 'go', endpointId: 'go-1', label: label(n), provider: 'opencode-go', state: 'ok', at: T0 - n * 1000,
    })))
    const list = panel.querySelector('[data-sfl="receipts"]')!
    const rows = [...list.querySelectorAll('li')]
    expect(rows).toHaveLength(10)
    rows.forEach((row,i) => expect(visibleText(row)).toContain(label(i+1)))
    expect(visibleText(list)).toContain('显示 10 条')
    // “订阅答完了 13 条”是上面那句统计；列表自己不说 13 条。
    expect(visibleText(list).replace('订阅答完了 13 条，','')).not.toContain('13 条')
  })

  it('仍能区分辅助、未发出和最近的主回答', async () => {
    const receipts: Receipt[] = [
      { route: 'go', endpointId: 'go-1', label: '未发线路', provider: 'opencode-go', state: 'unsent', at: T0 - 2_000 },
      { route: 'ollama', endpointId: 'ollama-1', label: '主回答线路', provider: 'ollama-cloud', state: 'ok', at: T0 - 3_000, input: 31, output: 9 },
      { route: 'go', endpointId: 'go-1', label: '辅助标题线路', provider: 'opencode-go', state: 'pending', at: T0 - 1_000, purpose: 'title', auxiliary: true, input: 12, output: 4 },
    ]
    const panel = await open(receipts)
    const rows = [...panel.querySelectorAll('[data-sfl="receipts"] li')].map(visibleText)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatch(/标题、摘要等 · OpenCode Go · 辅助标题线路.*在跑/)
    expect(rows[1]).toContain('未发出')
    expect(rows[2]).toContain('已完成')
    expect(visibleText(panel.querySelector('[data-sfl="last-used"]')!)).toContain('主回答线路')
    expect(visibleText(panel.querySelector('[data-sfl="in-flight"]')!)).not.toContain('正在用')
  })

  it('空列表不增加条数或账单说明', async () => {
    const panel = await open([])
    // 0.6.0：标题一直在（「最近请求」跳到这里），没有记录时不写条数、不画列表。
    const list = panel.querySelector('[data-sfl="receipts"]')!
    expect(visibleText(list)).toBe('最近的请求')
    expect(list.querySelector('ol, li')).toBeNull()
    expect(visibleText(panel.querySelector('[data-sfl="session-facts"]')!)).not.toMatch(/账单|0 条/)
  })
})

describe('主面板回执标签与思考说明文案', () => {
  it('在跑、上次回答与最近请求里的 DeepSeek 官方余额只出现一次，并保留官方标记与身份；关掉开关后的旧回执也一样', async () => {
    const receipts: Receipt[] = [
      { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'pending', at: T0 - 1_000 },
      { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'ok', at: T0 - 5_000, input: 56, output: 1907 },
      { route: 'ollama', endpointId: 'ollama-1', label: 'Ollama', provider: 'ollama-cloud', state: 'ok', at: T0 - 9_000, input: 20, output: 5 },
      { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'ok', at: T0 - 11_000, auxiliary: true, purpose: 'title' },
    ]
    const d = await mountDock(container, officialView({ receipts }))
    await click(d.trigger())
    const p = d.panel()!
    expectOfficialOnce(p.querySelector('[data-sfl="in-flight"]'), ['正在用'])
    expectOfficialOnce(p.querySelector('[data-sfl="last-used"]'), ['上次回答', '已完成'])
    const rows = [...p.querySelectorAll('[data-sfl="receipts"] li')]
    expect(rows).toHaveLength(4)
    expectOfficialOnce(rows[0], ['在跑'])
    expectOfficialOnce(rows[1], ['已完成'])
    expect(squash(rows[2]?.textContent)).toContain('Ollama Cloud')
    expect(squash(rows[2]?.textContent)).not.toContain('官方')
    expectOfficialOnce(rows[3], ['标题、摘要等', '已完成'])
    d.unmount()

    const off = await mountDock(container, officialView({
      on: false,
      receipts: [{ route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'ok', at: T0 - 5_000, input: 56, output: 1907 }],
    }))
    await click(off.trigger())
    const op = off.panel()!
    expectOfficialOnce(op.querySelector('[data-sfl="last-used"]'), ['已完成'])
    expectOfficialOnce(op.querySelector('[data-sfl="receipts"] li'))
  })

  it('不同账号名保留各自账号名与 DeepSeek 身份，官方标记仍只出现一次', async () => {
    const receipts: Receipt[] = [
      { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: '工作号', provider: 'deepseek', state: 'pending', at: T0 - 1_000 },
      { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: '备用号', provider: 'deepseek', state: 'ok', at: T0 - 5_000, input: 56, output: 30 },
    ]
    const d = await mountDock(container, officialView({ label: '工作号', receipts }))
    await click(d.trigger())
    const p = d.panel()!
    expectOfficialOnce(p.querySelector('[data-sfl="in-flight"]'), ['工作号'])
    expectOfficialOnce(p.querySelector('[data-sfl="last-used"]'), ['备用号'])
    const rows = [...p.querySelectorAll('[data-sfl="receipts"] li')]
    expect(rows).toHaveLength(2)
    expectOfficialOnce(rows[0], ['工作号'])
    expectOfficialOnce(rows[1], ['备用号', '已完成'])
  })

  it('非官方线路不冒用官方余额标记', async () => {
    const d = await mountDock(container, makeView({
      receipts: [
        { route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go', state: 'pending', at: T0 - 1_000 },
        { route: 'ollama', endpointId: 'ollama-1', label: 'Ollama 主接入', provider: 'ollama-cloud', state: 'ok', at: T0 - 5_000, input: 30, output: 8 },
      ],
    }))
    await click(d.trigger())
    const p = d.panel()!
    const facts = p.querySelector('[data-sfl="session-facts"]')!
    expect(facts.querySelectorAll('[data-sfl="official-badge"], [data-sfl="receipt-official"]')).toHaveLength(0)
    expect([...facts.querySelectorAll('.sfl-tag')].map(n => squash(n.textContent)).filter(t => t.includes('官方'))).toEqual([])
    expect(squash(facts.textContent)).not.toContain('官方')
    expect(squash(p.querySelector('[data-sfl="in-flight"]')?.textContent)).toContain('OpenCode Go')
    expect(squash(p.querySelector('[data-sfl="last-used"]')?.textContent)).toContain('Ollama Cloud')
    const rows = [...p.querySelectorAll('[data-sfl="receipts"] li')]
    expect(rows).toHaveLength(2)
    expect(squash(rows[0]?.textContent)).toContain('Go 主接入')
    expect(squash(rows[1]?.textContent)).toContain('Ollama 主接入')
  })

  it('未发出的 DeepSeek 官方余额回执不标成已付费，也不冒充上次回答', async () => {
    const unsent: Receipt = { route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'unsent', at: T0 - 1_000 }
    const d = await mountDock(container, officialView({
      receipts: [unsent],
      // 真实投影：admitted 后本地未发出会留下 lastDispatch，但没有 lastReceipt，也没有 active。
      projection: { lastDispatch: { route: 'deepseek-api', endpointId: 'deepseek-api-1', provider: 'deepseek', model: 'deepseek-flash', admittedAt: T0 - 1_000 } },
    }))
    await click(d.trigger())
    const p = d.panel()!
    const facts = p.querySelector('[data-sfl="session-facts"]')!
    expect(facts.querySelectorAll('[data-sfl="official-badge"], [data-sfl="receipt-official"]')).toHaveLength(0)
    expect([...facts.querySelectorAll('.sfl-tag')].map(n => squash(n.textContent)).filter(t => t.includes('官方'))).toEqual([])

    const row = p.querySelector('[data-sfl="receipts"] li')!
    const rowTags = [...row.querySelectorAll('.sfl-tag')].map(n => squash(n.textContent))
    expect(squash(row.textContent)).toContain('未发出')
    expect(rowTags).toContain('未发出')
    expect(rowTags.filter(t => t.includes('官方'))).toEqual([])

    const lastUsed = p.querySelector('[data-sfl="last-used"]')
    if (lastUsed) {
      expect(squash(lastUsed.textContent)).toContain('未发出')
      expect(lastUsed.querySelector('[data-sfl="official-badge"]')).toBeNull()
    }
  })

  it('辅助尝试未发出时只留原记录，上一笔已完成的订阅回答仍可见', async () => {
    const d = await mountDock(container, officialView({
      projection: {
        lastReceipt: { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: 'flash', admittedAt: T0 - 5000, state: 'ok', input: 25, output: 17 },
        auxiliary: { lastDispatch: { route: 'deepseek-api', endpointId: 'deepseek-api-1', provider: 'deepseek', model: 'flash', admittedAt: T0 - 1000 } },
      },
      receipts: [{ route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'unsent', at: T0 - 1000, purpose: 'title', auxiliary: true }],
    }))
    await click(d.trigger())
    const p = d.panel()!
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('上次回答 OpenCode Go')
    expect(p.querySelector('[data-sfl="auxiliary"]')).toBeNull()
    expect(p.querySelector('[data-sfl="receipts"] li')?.textContent).toContain('未发出')
    expect(p.querySelector('[data-sfl="session-facts"]')?.textContent).not.toContain('官方余额')
  })

  it.each([['现在的写法', EFFORT_DEFAULT], ['旧版存下的写法', EFFORT_DEFAULT_OLD]])('默认思考说明显示「思考：线路默认」，原文可从 title 或读屏文本查到（%s）', async (_name, effort) => {
    const d = await mountDock(container, makeView({
      receipts: [
        { route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go', state: 'pending', at: T0 - 1_000, effort },
        { route: 'ollama', endpointId: 'ollama-1', label: 'Ollama 主接入', provider: 'ollama-cloud', state: 'ok', at: T0 - 5_000, effort },
      ],
    }))
    await click(d.trigger())
    const p = d.panel()!
    for (const sel of ['[data-sfl="in-flight"]', '[data-sfl="last-used"]']) {
      const el = p.querySelector(sel)!
      const shown = squash(visibleText(el))
      expect(shown).toContain(EFFORT_SHORT)
      expect(shown).not.toContain(squash(effort))
      expect(shown).not.toMatch(/按这条线路自己的默认|不能指定思考强度|不能选强度/)
      expect(squash(accessibleText(el))).toContain(effort)
    }
  })

  it('降档、无该档、已选档位与按量线路的思考说明仍完整可见，不误删', async () => {
    const d = await mountDock(container, makeView({
      receipts: [
        { route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go', state: 'pending', at: T0 - 1_000, effort: EFFORT_MISSING },
        { route: 'ollama', endpointId: 'ollama-1', label: 'Ollama 主接入', provider: 'ollama-cloud', state: 'ok', at: T0 - 5_000, effort: EFFORT_DOWN },
      ],
    }))
    await click(d.trigger())
    const p = d.panel()!
    const inFlight = squash(visibleText(p.querySelector('[data-sfl="in-flight"]')!))
    const lastUsed = squash(visibleText(p.querySelector('[data-sfl="last-used"]')!))
    expect(inFlight).toContain(EFFORT_MISSING)
    expect(lastUsed).toContain(EFFORT_DOWN)
    expect(inFlight).not.toContain(EFFORT_SHORT)
    expect(lastUsed).not.toContain(EFFORT_SHORT)
    d.unmount()

    const d2 = await mountDock(container, makeView({
      receipts: [
        { route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go', state: 'pending', at: T0 - 1_000, effort: EFFORT_PAYG },
        { route: 'ollama', endpointId: 'ollama-1', label: 'Ollama 主接入', provider: 'ollama-cloud', state: 'ok', at: T0 - 5_000, effort: '思考：最高' },
      ],
    }))
    await click(d2.trigger())
    const p2 = d2.panel()!
    expect(squash(visibleText(p2.querySelector('[data-sfl="in-flight"]')!))).toContain(EFFORT_PAYG)
    expect(squash(visibleText(p2.querySelector('[data-sfl="last-used"]')!))).toContain('思考：最高')
  })
})
