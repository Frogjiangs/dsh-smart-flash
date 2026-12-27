// @vitest-environment jsdom
/** Wave 0 第一把锁 · INV-10 / INV-11 黑盒不变量（真实 UI 组件 ↔ 真实 Host 状态贯通 + 去黑箱驾驶舱）。
 *
 * 只测结构化 data-sfl / ARIA / 数值 / 语义行为与真实 Host 持久化，禁止脆弱中文长文案断言。
 * - INV-10：SharePolicy 拒绝回滚与停用账号配置保留；管理页单号/多号/总上限重载一致；
 *           零会话冷启动（sessionId === undefined）不卡死；默认删除账号不误删 DSH 底层密钥。
 * - INV-11：主面板可见区（剔除 .sfl-sr / sr-only / 折叠 details 正文）直出分流模式、
 *           真实在跑/上限、2× 峰时标记与账号挂 0 原因/实测速度。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { validateEndpoints, type EndpointConfig, type EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, isOfficialBalanceRoute } from '../../../subscription/channels.ts'
import { AccountDialogHost, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client.tsx'
import type { LiveCommand, LiveGroupSpeed, LiveMeter, LiveStatus, LiveView } from '../../../subscription/contracts.ts'
import { doubleNow } from '../../../subscription/double-hours.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, offIn, type Seat } from '../../../subscription/lines.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { cleanups, click, iso, mountDock, setViewport, tick } from '../subscription-ui/fixture.tsx'

const PEAK_T0 = Date.UTC(2026, 11, 22, 2, 30, 0) // 周二 02:30 UTC：Go 2× 峰时窗口，Ollama 1× 平价
const CALM_T0 = Date.UTC(2026, 11, 22, 20, 0, 0) // 周二 20:00 UTC：Go / Ollama 均非峰时

const PROVIDERS = [
  { id: 'opencode-go', name: 'OpenCode Go', route: 'go' },
  { id: 'opencode-go-2', name: 'OpenCode Go 2', route: 'go' },
  { id: 'opencode-go-3', name: 'OpenCode Go 3', route: 'go' },
  { id: 'opencode-go-4', name: 'OpenCode Go 4', route: 'go' },
  { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' },
  { id: 'deepseek', name: 'DeepSeek', route: 'deepseek-api' },
] as const

const temps: string[] = []
const asyncCleanups: Array<() => Promise<unknown>> = []
let container: HTMLDivElement

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(CALM_T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  for (const fn of asyncCleanups.splice(0).reverse()) await fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await tick() })
  }
}

function setTextInput(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  act(() => {
    input.focus()
    desc.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function blurInput(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.blur()
    await tick()
  })
}

async function setRangeInput(input: HTMLInputElement, value: number): Promise<void> {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  await act(async () => {
    input.focus()
    desc.set!.call(input, String(value))
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    input.dispatchEvent(new Event('pointerup', { bubbles: true }))
    input.blur()
    await tick()
  })
}

/** 仅保留主面板用户真正可见的 DOM（剥离 .sfl-sr / .sr-only / hidden / 折叠 details 正文）。 */
function visibleMainClone(el: Element): Element {
  const copy = el.cloneNode(true) as Element
  copy.querySelectorAll('.sfl-sr, .sr-only, [data-sfl-sr], [hidden]').forEach(n => n.remove())
  copy.querySelectorAll('details:not([open])').forEach(det => {
    for (const child of [...det.children]) {
      if (child.tagName.toLowerCase() !== 'summary') child.remove()
    }
  })
  return copy
}

function visibleMainText(el: Element): string {
  return (visibleMainClone(el).textContent ?? '').replace(/\s+/g, ' ').trim()
}

function goMeter(now: number, rolling: number, weekly: number, monthly: number, over: Partial<LiveMeter> = {}): LiveMeter {
  return {
    eligible: rolling < 100 && weekly < 100 && monthly < 100,
    checkedAt: now - 5_000,
    windows: [
      { key: 'rolling', percent: rolling, resetsAt: iso(now + 3 * 3_600_000), status: rolling >= 100 ? 'rate-limited' : 'ok' },
      { key: 'weekly', percent: weekly, resetsAt: iso(now + 48 * 3_600_000), status: weekly >= 100 ? 'rate-limited' : 'ok' },
      { key: 'monthly', percent: monthly, resetsAt: iso(now + 240 * 3_600_000), status: monthly >= 100 ? 'rate-limited' : 'ok' },
    ],
    ...over,
  }
}

function ollamaMeter(now: number, includedUsd: number, allowanceUsd = 20): LiveMeter {
  return { eligible: includedUsd >= 1, checkedAt: now - 5_000, includedUsd, allowanceUsd }
}

interface RealHostOptions {
  plan?: EndpointPlan
  dir?: string
  meters?: Readonly<Record<string, LiveMeter>>
  beforeCmd?: (cmd: LiveCommand) => void | Promise<void>
  patchView?: (view: LiveViewExt) => LiveViewExt
}

function defaultThreeSubPlan(goBEnabled = true): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-a', route: 'go', label: 'Go A', limit: 3 },
      { id: 'go-b', route: 'go', label: 'Go B', limit: 3 },
      { id: 'ollama-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: 'Official', limit: 4 },
    ],
    endpoints: [
      { id: 'go-a-ep', label: 'Go A', route: 'go', group: 'go-a', limit: 3, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-b-ep', label: 'Go B', route: 'go', group: 'go-b', limit: 3, enabled: goBEnabled, providerRef: 'opencode-go-2' },
      { id: 'ollama-1-ep', label: 'Ollama 1', route: 'ollama', group: 'ollama-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      { id: 'deepseek-api-1', label: 'Official', route: 'deepseek-api', group: 'deepseek-api-main', limit: 4, enabled: false, providerRef: 'deepseek' },
    ],
  }
}

function createRealHost(opts: RealHostOptions = {}) {
  const plan = opts.plan ?? defaultThreeSubPlan(true)
  const dbPath = opts.dir ? join(opts.dir, 'endpoints.sqlite') : ':memory:'
  const store = new LocalEndpointStore(dbPath, plan)
  const target = (ep: EndpointConfig) => ({
    route: ep.route,
    provider: ep.providerRef ?? DEFAULT_REGISTRY.get(ep.route)?.defaultProvider ?? ep.route,
    model: 'deepseek-v4.1-flash',
    baseURL: 'https://example.invalid',
  })
  const lines = new Lines({
    store,
    registry: DEFAULT_REGISTRY,
    target,
    ...(opts.dir ? {
      file: join(opts.dir, 'lines.json'),
      modesFile: join(opts.dir, 'limit-modes.json'),
      sharePolicyFile: join(opts.dir, 'share-policy.json'),
    } : {}),
    check: async ep => {
      const m = opts.meters?.[ep.group] ?? opts.meters?.[ep.id]
      return {
        ...target(ep),
        account: ep.id,
        ...(m ?? (isOfficialBalanceRoute(ep.route)
          ? { eligible: false, checkedAt: Date.now(), reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 }
          : { eligible: true, checkedAt: Date.now(), quotaUnknown: true })),
      } as never
    },
  })
  const close = () => {
    lines.dispose()
    store.close()
  }
  cleanups.push(close)

  const viewOf = (sid: string): LiveViewExt => {
    const base = {
      ...lines.view(sid),
      providers: [...PROVIDERS],
      projection: { active: undefined, lastDispatch: undefined, lastReceipt: undefined, auxiliary: undefined, waiting: undefined },
    } as unknown as LiveViewExt
    return opts.patchView ? opts.patchView(base) : base
  }

  const handle = async (sid: string, cmd: LiveCommand): Promise<LiveViewExt> => {
    await opts.beforeCmd?.(cmd)
    switch (cmd.kind) {
      case 'read':
        break
      case 'pick':
        lines.pick(sid, cmd.value, 'user')
        break
      case 'changePlan': {
        // 与 subscription/index.ts:1100 对齐：显式改 group.limit 时同步锁定 fixedGroups
        const fixedGroups = 'group' in cmd.change && 'limit' in cmd.change.set ? [cmd.change.group] : undefined
        lines.save(validateEndpoints(changePlan(lines.endpointPlan(), cmd.change)), false, fixedGroups)
        break
      }
      case 'setMonthlyResetDay':
        lines.setMonthlyResetDay(cmd.groupId, cmd.monthlyResetDay)
        break
      case 'setLimitMode':
        lines.setLimitMode(cmd.groupId, cmd.mode, cmd.limit)
        break
      case 'setTotalLimit':
        lines.setTotalLimit(cmd.limit)
        break
      case 'setSharePolicy':
        lines.setSharePolicy(cmd.policy)
        break
      case 'setOfficial': {
        if (!cmd.on) {
          if (lines.isOfficialEnabled() || lines.officialOffPending()) lines.save(offIn(lines.endpointPlan()), true)
          break
        }
        const inForce = lines.endpointPlan()
        const rows = inForce.endpoints.filter(e => isOfficialBalanceRoute(e.route))
        const row = cmd.id === undefined ? rows[0] : rows.find(e => e.id === cmd.id)
        if (!row) throw Error('official row missing')
        if (!(row.enabled && row.paidApproved === true && lines.isOfficialEnabled())) {
          lines.save({ ...inForce, endpoints: inForce.endpoints.map(e => e.id === row.id ? { ...e, enabled: true } : e) }, true)
        }
        break
      }
      default:
        break
    }
    return viewOf(sid)
  }

  return { store, lines, viewOf, handle, close }
}

async function openManagePanel(
  host: ReturnType<typeof createRealHost>,
  sid = 'sess-lock',
) {
  const dock = await mountDock(container, host.viewOf(sid), {
    id: sid,
    handler: cmd => host.handle(sid, cmd),
  })
  await click(dock.trigger())
  await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  await settle()
  return { dock, panel: () => dock.panel()! }
}

// ============================================================================
// INV-10 · 统一保存语义、失败回滚、账号级上限与零会话冷启动
// ============================================================================

describe('INV-10 · 统一保存语义、失败回滚与零会话冷启动', () => {
  it('10.1a SharePolicy 切换模式遇后端 reject 时，UI 必须回滚恢复后端真实模式', async () => {
    let rejectCount = 0
    const host1 = createRealHost({
      beforeCmd: cmd => {
        if (cmd.kind === 'setSharePolicy') {
          rejectCount++
          throw new Error('disk write failed')
        }
      },
    })
    host1.lines.setSharePolicy({
      mode: 'balance',
      weights: { 'go-a': 60, 'go-b': 40, 'ollama-1': 50 },
      order: ['go-a', 'go-b', 'ollama-1'],
    })

    const { dock: d1, panel: p1 } = await openManagePanel(host1, 'sess-10-1a-mode')
    const balanceRadio = p1().querySelector<HTMLButtonElement>('[data-sfl-share-mode="balance"]')!
    const ratioRadio = p1().querySelector<HTMLButtonElement>('[data-sfl-share-mode="ratio"]')!
    expect(balanceRadio.getAttribute('aria-checked')).toBe('true')
    expect(ratioRadio.getAttribute('aria-checked')).toBe('false')

    await click(ratioRadio)
    await settle()

    expect(rejectCount).toBe(1)
    expect(host1.lines.view('sess-10-1a-mode').sharePolicy.mode).toBe('balance')
    expect(p1().querySelector('[data-sfl="share-error"], [role="alert"]')).not.toBeNull()
    // 必先红 on 0.4.70：UI 不得停留在未生效的 ratio 假态
    expect(balanceRadio.getAttribute('aria-checked')).toBe('true')
    expect(ratioRadio.getAttribute('aria-checked')).toBe('false')
    expect(p1().querySelector('[data-sfl="share-accounts"]')?.getAttribute('data-sfl-mode')).toBe('balance')
    d1.unmount()
  })

  it('10.1b SharePolicy 改比例滑块遇后端 reject 时，UI 滑块必须回滚恢复后端真实权重', async () => {
    let sliderRejects = 0
    const host2 = createRealHost({
      beforeCmd: cmd => {
        if (cmd.kind === 'setSharePolicy') {
          sliderRejects++
          throw new Error('disk write failed')
        }
      },
    })
    host2.lines.setSharePolicy({
      mode: 'ratio',
      weights: { 'go-a': 60, 'go-b': 40, 'ollama-1': 50 },
      order: ['go-a', 'go-b', 'ollama-1'],
    })

    const { dock: d2, panel: p2 } = await openManagePanel(host2, 'sess-10-1b-slider')
    const slider = p2().querySelector<HTMLInputElement>('[data-sfl-share-slider="go-a"]')!
    expect(slider.value).toBe('60')

    await setRangeInput(slider, 90)
    await settle()

    expect(sliderRejects).toBeGreaterThanOrEqual(1)
    expect(host2.lines.view('sess-10-1b-slider').sharePolicy.weights['go-a']).toBe(60)
    // 必先红 on 0.4.70：滑块必须回滚为后端真实值 60
    expect(p2().querySelector<HTMLInputElement>('[data-sfl-share-slider="go-a"]')?.value).toBe('60')
    d2.unmount()
  })

  it('10.1c 修改 SharePolicy 时不得静默清空暂时停用账号的既有比例与排序配置', async () => {
    // go-b 暂时停用，但后端已保存其自定义权重 90 与排位 #1
    const host = createRealHost({ plan: defaultThreeSubPlan(false) })
    host.lines.setSharePolicy({
      mode: 'ratio',
      weights: { 'go-a': 60, 'go-b': 90, 'ollama-1': 40 },
      order: ['go-b', 'go-a', 'ollama-1'],
    })

    const { dock, panel } = await openManagePanel(host, 'sess-10-1b')
    const goASlider = panel().querySelector<HTMLInputElement>('[data-sfl-share-slider="go-a"]')!
    expect(goASlider.value).toBe('60')

    await setRangeInput(goASlider, 80)
    await settle()

    const after = host.lines.view('sess-10-1b').sharePolicy
    expect(after.weights['go-a']).toBe(80)
    // 必先红 on 0.4.70：停用账号 go-b 的历史权重与排序绝不可被静默擦除
    expect(after.weights['go-b']).toBe(90)
    expect(after.order).toContain('go-b')

    // 重新启用 go-b 并重挂管理页后，其比例滑块应完整恢复 90
    dock.unmount()
    const currentPlan = host.lines.endpointPlan()
    host.lines.save(validateEndpoints(changePlan(currentPlan, { key: 'go-b-ep', set: { enabled: true } })))
    const { dock: remounted, panel: p2 } = await openManagePanel(host, 'sess-10-1b')
    expect(p2().querySelector<HTMLInputElement>('[data-sfl-share-slider="go-b"]')?.value).toBe('90')
    remounted.unmount()
  })

  it('10.2a 管理页改单号上限与总上限后，经真实持久化重载与重挂展示真实生效上限（无 UI 写静态旧值而运行态撕裂）', async () => {
    const dir = makeTempDir('sf-inv10-reload-')
    // 预置 lines.json：go-a 经向下保护阀收紧至 2，而 SQLite 存盘 ep.limit 仍为静态 5（验证 UI 不得把陈旧静态值 5 当作已生效值展示）
    writeFileSync(join(dir, 'lines.json'), JSON.stringify({
      version: 1,
      lines: { 'go-a-ep': { limit: 2 }, 'ollama-1-ep': { limit: 3 } },
    }))
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-a', route: 'go', label: 'Go A', limit: 5 },
        { id: 'ollama-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-a-ep', label: 'Go A', route: 'go', group: 'go-a', limit: 5, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1-ep', label: 'Ollama 1', route: 'ollama', group: 'ollama-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }

    const host1 = createRealHost({ dir, plan })
    expect(host1.lines.view('sess-10-2a').groups.find(g => g.id === 'go-a')?.limit).toBe(2)

    const { dock: d1, panel: p1 } = await openManagePanel(host1, 'sess-10-2a')
    const goEdit = p1().querySelector<HTMLElement>('[data-sfl-group-edit="go-a"]')!
    await click(goEdit.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    const limitIn = goEdit.querySelector<HTMLInputElement>('[data-sfl-field="g:go-a:limit"]')!
    // auto 且运行态为 2 时，绝不误把陈旧静态值 5 当作已生效值展示
    expect(limitIn.value).not.toBe('5')

    // 显式设定 go-a 上限为 3，总上限为 4
    setTextInput(limitIn, '3')
    await blurInput(limitIn)
    const adv = p1().querySelector<HTMLDetailsElement>('[data-sfl="advanced-concurrency"]')
    if (adv) adv.open = true
    const totalIn = p1().querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')!
    setTextInput(totalIn, '4')
    await blurInput(totalIn)
    await settle()

    // 彻底卸载 UI 与 Host 实例，模拟重启 DSH 后从磁盘冷重载
    d1.unmount()
    host1.close()

    const host2 = createRealHost({ dir, plan })
    const reloadedView = host2.viewOf('sess-10-2a')
    expect(reloadedView.groups.find(g => g.id === 'go-a')).toMatchObject({ limit: 3, limitMode: 'fixed' })
    expect(reloadedView.endpoints.find(e => e.id === 'go-a-ep')).toMatchObject({ limit: 3, groupLimit: 3 })
    expect(reloadedView.capacity.userTotalLimit).toBe(4)
    expect(reloadedView.capacity.totalEffectiveLimit).toBe(4)

    // 重挂 Dock：主面板与管理页均必须与后端真实生效上限 3 / 总上限 4 完全一致
    const d2 = await mountDock(container, reloadedView, {
      id: 'sess-10-2a',
      handler: cmd => host2.handle('sess-10-2a', cmd),
    })
    await click(d2.trigger())
    await settle()
    const mainVis = visibleMainText(d2.panel()!)
    expect(mainVis).toMatch(/(?:\/|最多)\s*4\b/)
    expect(mainVis).not.toMatch(/(?:\/|最多)\s*(?:8|11)\b/)

    await click(d2.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    await settle()
    const goEdit2 = d2.panel()!.querySelector<HTMLElement>('[data-sfl-group-edit="go-a"]')!
    await click(goEdit2.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    expect(goEdit2.querySelector<HTMLInputElement>('[data-sfl-field="g:go-a:limit"]')?.value).toBe('3')
    const adv2 = d2.panel()!.querySelector<HTMLDetailsElement>('[data-sfl="advanced-concurrency"]')
    if (adv2) adv2.open = true
    expect(d2.panel()!.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')?.value).toBe('4')
    d2.unmount()
  })

  it('10.2b 多密钥账号固定上限为 3 后重载不得翻倍为 6/12（ACCOUNT_LEVEL_CAP）', async () => {
    const dir = makeTempDir('sf-inv10-multikey-')
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-multi', route: 'go', label: 'Go Multi', limit: 3 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama Off', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-k1', label: 'Key 1', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-k2', label: 'Key 2', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'ollama-1', label: 'Ollama Off', route: 'ollama', group: 'ollama-main', limit: 3, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }

    const host1 = createRealHost({ dir, plan })
    const { dock: d1, panel: p1 } = await openManagePanel(host1, 'sess-10-2b')
    const adv = p1().querySelector<HTMLDetailsElement>('[data-sfl="advanced-concurrency"]')
    if (adv) adv.open = true
    const grpDet = p1().querySelector<HTMLDetailsElement>('[data-sfl-group-limit="go-multi"]')!
    grpDet.open = true
    const fixedIn = grpDet.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    setTextInput(fixedIn, '3')
    await click(grpDet.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    await settle()

    d1.unmount()
    host1.close()

    const host2 = createRealHost({ dir, plan })
    const v2 = host2.viewOf('sess-10-2b')
    // 必先红 on 0.4.70：2 把密钥固定为 3 时，账号级生效上限必须保持 3，绝不翻倍成 6
    expect(v2.groups.find(g => g.id === 'go-multi')?.limit).toBe(3)
    expect(v2.capacity.totalEffectiveLimit).toBe(3)

    const { dock: d2, panel: p2 } = await openManagePanel(host2, 'sess-10-2b')
    const adv2 = p2().querySelector<HTMLDetailsElement>('[data-sfl="advanced-concurrency"]')
    if (adv2) adv2.open = true
    const grpDet2 = p2().querySelector<HTMLDetailsElement>('[data-sfl-group-limit="go-multi"]')!
    grpDet2.open = true
    expect(grpDet2.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')?.value).toBe('3')
    await click(grpDet2.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    await settle()
    expect(host2.viewOf('sess-10-2b').groups.find(g => g.id === 'go-multi')?.limit).toBe(3)
    d2.unmount()
  })

  it('10.3a 零会话冷启动（currentDock === undefined）打开设置管理入口不得卡死', async () => {
    const host = createRealHost()
    const sent: LiveCommand[] = []
    const coldHub: SettingsHub = {
      currentDock: () => undefined,
      subscribe: () => () => {},
      registerDock: () => () => {},
      call: async (_sessionId, command) => {
        sent.push(command)
        return host.handle('', command)
      },
    }

    const mount = document.createElement('div')
    container.append(mount)
    const root: Root = createRoot(mount)
    cleanups.push(() => { act(() => root.unmount()); mount.remove() })

    await act(async () => {
      root.render(<SettingsInfo hub={coldHub} />)
      await tick()
    })
    await settle()

    // 必先红 on 0.4.70：无活跃会话时不能只渲染 settings-unavailable 死胡同，必须提供可操作的管理入口/配置控件
    expect(mount.querySelector('[data-sfl="settings-unavailable"]')).toBeNull()
    const actionable = mount.querySelector(
      '[data-sfl="settings-open-endpoints"], [data-sfl="endpoints"], [data-sfl="endpoint-editor"], [data-sfl="total-limit-input"], [data-sfl="share-policy"]',
    )
    expect(actionable).not.toBeNull()
  })

  it('10.3b 真实 Host RPC 零会话冷启动（sessionId === undefined）修改配置命令必须正常发出并生效', async () => {
    const host = await hostFixture(call => textReply(call.body.model))
    asyncCleanups.push(() => host.close())
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)

    // 刻意不调用 host.create()：此时宿主内 0 个活跃会话（sessionId === undefined 冷启动）
    const reply = await host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId: undefined, command: { kind: 'setTotalLimit', limit: 4 } },
    }) as LiveView

    // 必先红 on 0.4.70：src/remote.ts 与 subscription/index.ts 会因无会话抛错卡死
    expect(reply.capacity.userTotalLimit).toBe(4)

    const reread = await host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId: undefined, command: { kind: 'read' } },
    }) as LiveView
    expect(reread.capacity.userTotalLimit).toBe(4)
  }, 30_000)

  it('10.4 管理页「删除账号」默认动作仅移出 Smart Flash，绝不误删 DSH 底层提供商配置与 API 密钥', async () => {
    const dshCredentials = new Map<string, string>([
      ['OPENCODE_GO_API_KEY', 'sk-keep-go-1'],
      ['OPENCODE_GO_2_API_KEY', 'sk-keep-go-2'],
    ])
    const dshProviders: Record<string, { apiKeyEnv: string }> = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
      'opencode-go-2': { apiKeyEnv: 'OPENCODE_GO_2_API_KEY' },
    }
    const unsetSpy = vi.fn(async (ref: string) => {
      dshCredentials.delete(ref)
      return { ok: true as const, value: null }
    })
    const mutateSpy = vi.fn(async (_ns: string, ops: unknown[]) => {
      for (const op of ops as Array<{ op: string; path: string[] }>) {
        if (op.op === 'unset' && op.path[0] === 'providers') delete dshProviders[op.path[1]!]
      }
      return { ok: true as const, value: {} }
    })
    const accountsApi: AccountsApi = {
      remotes: {
        settings: {
          describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers: { ...dshProviders } } }] } }),
          mutate: mutateSpy,
        },
        credentials: {
          set: async (ref, val) => { dshCredentials.set(ref, val); return { ok: true, value: null } },
          unset: unsetSpy,
        },
        llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      },
      host: async () => ({}),
    }

    const hostMount = document.createElement('div')
    container.append(hostMount)
    const accRoot: Root = createRoot(hostMount)
    cleanups.push(() => { act(() => accRoot.unmount()); hostMount.remove() })
    await act(async () => { accRoot.render(<AccountDialogHost api={accountsApi} />); await tick() })

    const host = createRealHost({ plan: defaultThreeSubPlan(true) })
    const { dock, panel } = await openManagePanel(host, 'sess-10-4')
    const goBEdit = panel().querySelector<HTMLElement>('[data-sfl-group-edit="go-b"]')!
    await click(goBEdit.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    await click(goBEdit.querySelector<HTMLButtonElement>('[data-sfl="remove-endpoint"]')!)

    // 若确认区存在“同时删除 DSH 密钥/配置”可选复选框，默认绝不可勾选
    const ask = goBEdit.querySelector<HTMLElement>('[data-sfl="ask-remove"]')!
    expect(ask).not.toBeNull()
    for (const cb of ask.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
      expect(cb.checked).toBe(false)
    }

    await click(ask.querySelector<HTMLButtonElement>('[data-sfl="remove-yes"]')!)
    await settle()

    // 账号已从 Smart Flash 移除，但 DSH 底层配置与 API 密钥 100% 完好
    expect(host.lines.endpointPlan().groups.some(g => g.id === 'go-b')).toBe(false)
    expect(host.lines.endpointPlan().endpoints.some(e => e.id === 'go-b-ep')).toBe(false)
    expect(unsetSpy).not.toHaveBeenCalled()
    expect(mutateSpy).not.toHaveBeenCalled()
    expect(dshCredentials.get('OPENCODE_GO_2_API_KEY')).toBe('sk-keep-go-2')
    expect(dshProviders['opencode-go-2']).toEqual({ apiKeyEnv: 'OPENCODE_GO_2_API_KEY' })
    dock.unmount()
  })
})

// ============================================================================
// INV-11 · 去黑箱可见性不变量（零 <SrOnly> 隐藏关键决策信息）
// ============================================================================

function cockpitPlan(): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-busy', route: 'go', label: 'Go Busy', limit: 3 },
      { id: 'go-rate', route: 'go', label: 'Go Rate', limit: 2 },
      { id: 'go-slow', route: 'go', label: 'Go Slow', limit: 2 },
      { id: 'go-exhausted', route: 'go', label: 'Go Exhausted', limit: 2 },
      { id: 'ollama-low', route: 'ollama', label: 'Ollama Low', limit: 3 },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
    ],
    endpoints: [
      { id: 'go-busy-ep', label: 'Go Busy', route: 'go', group: 'go-busy', limit: 3, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-rate-ep', label: 'Go Rate', route: 'go', group: 'go-rate', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'go-slow-ep', label: 'Go Slow', route: 'go', group: 'go-slow', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
      { id: 'go-exhausted-ep', label: 'Go Exhausted', route: 'go', group: 'go-exhausted', limit: 2, enabled: true, providerRef: 'opencode-go-4' },
      { id: 'ollama-low-ep', label: 'Ollama Low', route: 'ollama', group: 'ollama-low', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
    ],
  }
}

async function mountCockpitHost(now: number, shareMode: 'balance' | 'ratio' | 'order') {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const meters: Record<string, LiveMeter> = {
    'go-busy': goMeter(now, 25, 35, 35),
    'go-rate': goMeter(now, 20, 20, 20),
    'go-slow': goMeter(now, 20, 30, 30),
    'go-exhausted': goMeter(now, 100, 40, 40, { eligible: false }),
    'ollama-low': ollamaMeter(now, 2.0, 20), // 剩余 10%（低余量）
  }
  const slowSpeed: LiveGroupSpeed = {
    ttftMs: 6_500, estMs: 14_000, tokPerSec: 18, samples: 8, updatedAt: now - 5_000,
    ready: true, quality: 'degraded', qualityReason: 'ttft',
  }
  const fastSpeed: LiveGroupSpeed = {
    ttftMs: 700, estMs: 1_900, tokPerSec: 120, samples: 8, updatedAt: now - 5_000,
    ready: true, quality: 'ok',
  }
  const rateStatus: LiveStatus = { kind: 'rate', until: now + 60_000, source: 'provider' }

  const host = createRealHost({
    plan: cockpitPlan(),
    meters,
    patchView: v => {
      // 注入真实运行态：go-rate 429 冷却中，go-slow 3× 降速/降权，ollama-low 极速但低余量
      const endpoints = v.endpoints.map(e => {
        if (e.id === 'go-rate-ep') return { ...e, state: 'cooldown' as const, status: rateStatus, checkState: 'cooldown' as const, retryAtMs: now + 60_000 }
        return e
      })
      const accounts = (v.accounts ?? []).map(a => {
        if (a.group === 'go-rate') return { ...a, status: rateStatus, usable: false }
        return a
      })
      const groups = v.groups.map(g => {
        if (g.id === 'go-slow') return { ...g, speed: slowSpeed }
        if (g.id === 'ollama-low') return { ...g, speed: fastSpeed }
        return g
      })
      return { ...v, endpoints, accounts, groups }
    },
  })

  await host.lines.refresh(new AbortController().signal)
  host.lines.setSharePolicy({
    mode: shareMode,
    weights: { 'go-busy': 70, 'go-rate': 10, 'go-slow': 0, 'go-exhausted': 10, 'ollama-low': 10 },
    order: ['go-busy', 'ollama-low', 'go-rate', 'go-slow', 'go-exhausted'],
  })

  // 用真实 Lines 持有一个 go-busy 在跑槽位（inFlight = 1 / 3）
  host.lines.pick('sess-busy-hold', 'go', 'user')
  const seat: Seat = await host.lines.acquire('sess-busy-hold', new AbortController().signal, undefined, undefined, {
    excludeEndpoints: ['go-rate-ep', 'go-slow-ep', 'go-exhausted-ep'],
  })
  cleanups.push(() => {
    try { seat.finish({ state: 'cancelled' }) } catch { /* already closed */ }
  })

  const dock = await mountDock(container, host.viewOf('sess-cockpit'), {
    id: 'sess-cockpit',
    handler: cmd => host.handle('sess-cockpit', cmd),
  })
  await click(dock.trigger())
  await settle()
  return { host, dock, panel: () => dock.panel()! }
}

describe('INV-11 · 去黑箱可见性不变量（零 <SrOnly> 隐藏关键决策信息）', () => {
  it('11.1 当前分流策略必须在主面板可见区直接呈现，严禁只藏在 <SrOnly> 里', async () => {
    const c1 = await mountCockpitHost(PEAK_T0, 'balance')
    const visBalance = visibleMainClone(c1.panel())
    const textBalance = visibleMainText(c1.panel())
    const policyMarker = visBalance.querySelector(
      '[data-sfl="share-mode"], [data-sfl="cockpit-policy"], [data-sfl="policy-pill"], [data-sfl-share-mode]',
    )
    c1.dock.unmount()

    const c2 = await mountCockpitHost(PEAK_T0, 'order')
    const textOrder = visibleMainText(c2.panel())
    c2.dock.unmount()

    // 必先红 on 0.4.70：分流策略不得只藏在 .sfl-sr 中，既需结构化可见徽章，切换模式也必须产生可见变化
    expect(policyMarker).not.toBeNull()
    expect(textOrder).not.toBe(textBalance)
  })

  it('11.2 2× 峰时窗口内主面板可见区必须显式标注 2× 峰时标记，非峰时不误报', async () => {
    expect(doubleNow('go', PEAK_T0)).toBe(true)
    expect(doubleNow('ollama', PEAK_T0)).toBe(false)
    expect(doubleNow('go', CALM_T0)).toBe(false)
    expect(doubleNow('ollama', CALM_T0)).toBe(false)

    // 峰时窗口：可见区必须读出 2× 标记
    const peak = await mountCockpitHost(PEAK_T0, 'balance')
    const peakRoot = visibleMainClone(peak.panel())
    const peakText = visibleMainText(peak.panel())
    const hasPeakBadge = peakRoot.querySelector(
      '[data-sfl="peak-badge"], [data-sfl-peak="2"], [data-sfl-peak="true"], [data-sfl-multiplier="2"]',
    ) !== null || /2\s*[×xX]/.test(peakText)
    peak.dock.unmount()
    // 必先红 on 0.4.70：前端对 doubleNow 零引用、主面板 0 处 2× 展示
    expect(hasPeakBadge).toBe(true)

    // 非峰时窗口：绝不误报 2× 峰时
    const calm = await mountCockpitHost(CALM_T0, 'balance')
    const calmRoot = visibleMainClone(calm.panel())
    const calmText = visibleMainText(calm.panel())
    const hasFalsePeak = calmRoot.querySelector(
      '[data-sfl="peak-badge"], [data-sfl-peak="2"], [data-sfl-peak="true"], [data-sfl-multiplier="2"]',
    ) !== null || /2\s*[×xX]/.test(calmText)
    calm.dock.unmount()
    expect(hasFalsePeak).toBe(false)
  })

  it('11.3 主面板可见区必须直接呈现账号级真实在跑/上限，且全局可用上限剔除限流/耗尽死账号', async () => {
    const { dock, panel } = await mountCockpitHost(PEAK_T0, 'balance')
    const vis = visibleMainClone(panel())

    // 账号行 go-busy（在跑 1、上限 3）：主面板可见行本身必须直接呈现 1/3（而非藏进折叠 details 或省掉分母）
    const busyRow = vis.querySelector('[data-sfl-account="go-busy"], [data-sfl-group="go-busy"]')
    expect(busyRow).not.toBeNull()
    const busyText = (busyRow!.textContent ?? '').replace(/\s+/g, ' ').trim()
    const hasAccountCap = /\b1\s*\/\s*3\b/.test(busyText)
      || (busyRow!.querySelector('[data-sfl-inflight="1"][data-sfl-limit="3"]') !== null)
      || (busyRow!.getAttribute('data-sfl-inflight') === '1' && busyRow!.getAttribute('data-sfl-limit') === '3')
    // 必先红 on 0.4.70：QuotaBlock 只写“在跑 1 条”，无分母 /3
    expect(hasAccountCap).toBe(true)

    // 全局可用上限：go-busy(3) + go-slow(2) + ollama-low(3) = 8；冷却 go-rate(2) 与耗尽 go-exhausted(2) 绝不计入可用分母 12
    const fullVisText = (vis.textContent ?? '').replace(/\s+/g, ' ').trim()
    expect(fullVisText).not.toMatch(/\b1\s*\/\s*(?:最多\s*)?12\b/)
    dock.unmount()
  })

  it('11.4 挂 0 账号（限流/慢速降权/低余量/耗尽）必须在主面板账号行可见区直接展示未接单原因或实时速度', async () => {
    const { dock, panel } = await mountCockpitHost(PEAK_T0, 'ratio')
    const vis = visibleMainClone(panel())

    const rowOf = (id: string) => vis.querySelector<HTMLElement>(`[data-sfl-account="${id}"], [data-sfl-group="${id}"]`)
    const reasonNode = (row: Element) => row.querySelector(
      '[data-sfl="idle-reason"], [data-sfl-idle-reason], [data-sfl="account-word"], [data-sfl-quality="degraded"], [data-sfl="account-speed"], [data-sfl-speed]',
    )

    // 1. 限流中（go-rate）
    const rateRow = rowOf('go-rate')
    expect(rateRow).not.toBeNull()
    expect(rateRow!.getAttribute('data-kind') === 'lim' || reasonNode(rateRow!) !== null).toBe(true)

    // 2. 已耗尽（go-exhausted）
    const outRow = rowOf('go-exhausted')
    expect(outRow).not.toBeNull()
    expect(outRow!.getAttribute('data-kind') === 'out' || reasonNode(outRow!) !== null).toBe(true)

    // 3. 低余量（ollama-low）
    const lowRow = rowOf('ollama-low')
    expect(lowRow).not.toBeNull()
    expect(lowRow!.getAttribute('data-kind') === 'low' || reasonNode(lowRow!) !== null).toBe(true)

    // 4. 慢速降权 / 权重 0 挂 0（go-slow）：必先红 on 0.4.70（主面板零原因、零 TTFT/TPS，速度仅藏在 SrOnly 或管理页深处）
    const slowRow = rowOf('go-slow')
    expect(slowRow).not.toBeNull()
    const slowText = (slowRow!.textContent ?? '').replace(/\s+/g, ' ').trim()
    const slowExplained = reasonNode(slowRow!) !== null
      || /6\.5\s*s|18\s*(?:tok\/s|t\/s)/i.test(slowText)
    expect(slowExplained).toBe(true)

    dock.unmount()
  })
})
