// @vitest-environment jsdom
/** 0.4.70 · 单账号上限锁死/清空回自动、总上限失焦保存与管理页顶部摘要、实测速度与降速质量展示。
 * 先红后绿：改 UI 前失败，改完后全绿。 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client.tsx'
import type { LiveCommand, LiveGroupSpeed } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, deferred, key, makeView, mountDock, planWithOfficial, poll, setViewport, statusesOf, tick, visibleText } from './fixture.tsx'
import { served } from './served.ts'

function setVal(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  act(() => {
    input.focus()
    desc.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function blur(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.blur()
    await tick()
  })
}

function makeRichView(opts: {
  goMode?: 'auto' | 'fixed'
  goPlanLimit?: number
  goLiveLimit?: number
  userTotalLimit?: number
  inFlight?: number
  speed?: LiveGroupSpeed
} = {}): LiveViewExt {
  const base = planWithOfficial(false)
  const goPlanLimit = opts.goPlanLimit ?? 3
  const goLiveLimit = opts.goLiveLimit ?? (opts.goMode === 'fixed' ? goPlanLimit : 8)
  const goMode = opts.goMode ?? 'auto'
  const endpointPlan = {
    ...base,
    groups: base.groups.map(g => g.id === 'go-main' ? { ...g, limit: goPlanLimit } : g),
    endpoints: base.endpoints.map(e => e.id === 'go-1' ? { ...e, limit: goPlanLimit } : e),
  }
  const inFlight = opts.inFlight ?? 0
  const endpoints = statusesOf(endpointPlan, {
    'go-1': { limit: goLiveLimit, groupLimit: goLiveLimit, limitMode: goMode, inFlight, groupInFlight: inFlight },
    'ollama-1': { limit: 3, groupLimit: 3, limitMode: 'auto' },
    'deepseek-api-1': { limit: 4, groupLimit: 4, limitMode: 'fixed' },
  })
  const totalLimit = goLiveLimit + 3
  return makeView({
    endpointPlan,
    endpoints,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: goLiveLimit, limitSource: goMode === 'fixed' ? 'user' : 'learned', limitMode: goMode, inFlight, ...(opts.speed ? { speed: opts.speed } : {}) },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'default', limitMode: 'fixed', inFlight: 0 },
    ],
    capacity: {
      totalLimit,
      totalInFlight: inFlight,
      totalEffectiveLimit: opts.userTotalLimit === undefined ? totalLimit : Math.min(totalLimit, opts.userTotalLimit),
      ...(opts.userTotalLimit === undefined ? {} : { userTotalLimit: opts.userTotalLimit }),
    },
  })
}

async function openManage(container: HTMLDivElement, initial: LiveViewExt, onCmd?: (cmd: LiveCommand, cur: LiveViewExt) => LiveViewExt) {
  const d = await mountDock(container, initial, { handler: (cmd, cur) => onCmd ? onCmd(cmd, cur) : cur })
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return { d, panel: () => d.panel()! }
}

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('0.4.70 · 账号展开区「最多同时」统一入口与真实状态展示', () => {
  it('auto 模式下绝不误显示过期数字 3，明确展示自动状态和当前生效路数；填入正整数锁定 fixed，留空清空切回 auto', async () => {
    const initial = makeRichView({ goMode: 'auto', goPlanLimit: 3, goLiveLimit: 8 })
    const { d, panel } = await openManage(container, initial, (cmd, cur) => {
      if (cmd.kind === 'changePlan' && 'group' in cmd.change && 'limit' in cmd.change.set) {
        const n = cmd.change.set.limit
        return makeRichView({ goMode: 'fixed', goPlanLimit: n, goLiveLimit: n })
      }
      if (cmd.kind === 'setLimitMode' && cmd.groupId === 'go-main') {
        const n = cmd.limit ?? 3
        return makeRichView({ goMode: cmd.mode, goPlanLimit: n, goLiveLimit: cmd.mode === 'fixed' ? n : 3 })
      }
      return cur
    })

    const goGroup = panel().querySelector<HTMLElement>('[data-sfl-group-edit="go-main"]')!
    await click(goGroup.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    const limitInput = goGroup.querySelector<HTMLInputElement>('[data-sfl-field="g:go-main:limit"]')!
    const goBox = goGroup.querySelector<HTMLElement>('[data-sfl-group-limit="go-main"]')!
    const pressed = (mode: 'auto' | 'fixed') => goBox.querySelector(`[data-sfl="mode-${mode}"]`)!.getAttribute('aria-pressed')
    const lastWrite = () => d.sent.filter(c => c.kind !== 'read').at(-1)

    // 0.6.0：auto 模式框里写当前生效的 8（绝不误显示方案里过期的 3），靠亮着的「自动」说明是自动定的
    expect(limitInput.value).toBe('8')
    expect(limitInput.value).not.toBe('3')
    expect(pressed('auto')).toBe('true')
    expect(pressed('fixed')).toBe('false')
    expect(limitInput.placeholder).toContain('自动')
    expect(goGroup.textContent).toContain('自动调整（当前 8 条）')

    // 填入正整数 3 并失焦 -> 账号上限统一走 setLimitMode，转为 fixed 显示 3
    setVal(limitInput, '3')
    await blur(limitInput)
    expect(d.sent.filter(c => c.kind === 'changePlan')).toEqual([])
    expect(d.sent.some(c => c.kind === 'setLimitMode' && c.groupId === 'go-main' && c.mode === 'fixed' && c.limit === 3)).toBe(true)
    expect(limitInput.value).toBe('3')
    expect(pressed('fixed')).toBe('true')
    expect(pressed('auto')).toBe('false')
    expect(goGroup.textContent).toContain('已固定')

    // 留空清空并失焦 -> 发送 setLimitMode('go-main', 'auto') 恢复自动模式；框里写自动算出的当前数（这里服务回 3）
    setVal(limitInput, '')
    await blur(limitInput)
    expect(lastWrite()).toEqual({ kind: 'setLimitMode', groupId: 'go-main', mode: 'auto' })
    expect(limitInput.value).toBe('3')
    expect(pressed('auto')).toBe('true')
    expect(pressed('fixed')).toBe('false')
    expect(limitInput.placeholder).toContain('自动')

    // 官方余额始终 fixed：显示数字 4，且清空报错不切回 auto
    const dsGroup = panel().querySelector<HTMLElement>('[data-sfl-group-edit="deepseek-api-main"]')!
    await click(dsGroup.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
    const dsInput = dsGroup.querySelector<HTMLInputElement>('[data-sfl-field="g:deepseek-api-main:limit"]')!
    expect(dsInput.value).toBe('4')
    const countBefore = d.sent.length
    setVal(dsInput, '')
    await blur(dsInput)
    expect(d.sent.length).toBe(countBefore)
    expect(dsInput.getAttribute('aria-invalid')).toBe('true')
  })
})

describe('没有活跃会话的设置页 · 自动 3 条，删掉再填 3', () => {
  it.each([
    { action: '刷新', enter: true, exit: '留在框里', pin: true },
    { action: '保存合计', enter: true, exit: '失焦', pin: true },
    { action: '刷新', enter: true, exit: 'Esc', pin: false },
    { action: '刷新', enter: false, exit: '失焦', pin: false },
  ])('$action 期间回车=$enter，$exit，固定=$pin', async ({ action, enter, exit, pin }) => {
    const pending = deferred<void>(), sent: LiveCommand[] = []
    const hub: SettingsHub = {
      currentDock: () => undefined, subscribe: () => () => {}, registerDock: () => () => {},
      call: async (_, cmd) => {
        sent.push(cmd)
        if (cmd.kind === 'refresh' || cmd.kind === 'setTotalLimit') await pending.promise
        if (cmd.kind === 'setLimitMode') return served(makeRichView({ goMode: cmd.mode, goLiveLimit: cmd.limit ?? 3 }))
        return served(makeRichView({ goLiveLimit: cmd.kind === 'refresh' ? 4 : 3 }))
      },
    }
    const root = createRoot(container)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => { root.render(<SettingsInfo hub={hub} />); await tick() })
    const group = container.querySelector<HTMLElement>('[data-sfl-group-limit="go-main"]')!
    await click(group.querySelector<HTMLElement>('summary')!)
    const input = group.querySelector<HTMLInputElement>('input')!
    expect(input.value).toBe('3')
    // Chrome 中按住按钮，Tab 到上限框重填，再松开鼠标触发 click。普通先失焦再点击不会走到这里。
    setVal(input, '')
    setVal(input, '3')
    await click(container.querySelector<HTMLElement>(action === '刷新' ? '[data-sfl="settings-refresh"]' : '[data-sfl-total-preset="6"]')!)
    expect(input.readOnly).toBe(true)
    expect(document.activeElement).toBe(input)
    if (enter) key(input, 'Enter')
    if (exit === '失焦') await blur(input)
    if (exit === 'Esc') key(input, 'Escape')
    expect(sent.map(c => c.kind)).toEqual(['read', action === '刷新' ? 'refresh' : 'setTotalLimit'])
    await act(async () => { pending.resolve(); await tick() })
    expect(input.readOnly).toBe(false)
    expect(sent.filter(c => c.kind === 'setLimitMode')).toEqual(pin ? [{ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 3 }] : [])
    expect(group.querySelector('[data-sfl="mode-fixed"]')!.getAttribute('aria-pressed')).toBe(String(pin))
    expect(input.value).toBe(pin ? '3' : '4')
  })
})

describe('管理页编辑期间自动刷新', () => {
  it.each(['返回', '点外面关闭'])('自动上限恰好追到手填值，%s后再进仍是固定值', async exit => {
    const { d, panel } = await openManage(container, makeRichView({ goLiveLimit: 3 }), (cmd, cur) =>
      cmd.kind === 'setLimitMode' ? makeRichView({ goMode: cmd.mode, goLiveLimit: cmd.limit }) : cur)
    const group = () => panel().querySelector<HTMLElement>('[data-sfl-group-limit="go-main"]')!
    const input = () => group().querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    await click(group().querySelector<HTMLElement>('summary')!)
    expect(input().value).toBe('3')
    setVal(input(), '4')
    d.setView(makeRichView({ goLiveLimit: 4 }))
    await poll(T0 + 6000)
    expect(group().querySelector('[data-sfl="limit-mode-hint"]')!.textContent).toContain('当前 4 条')
    expect(input().value).toBe('4')
    if (exit === '返回') {
      await blur(input())
      await click(panel().querySelector<HTMLElement>('[data-sfl="back"]')!)
    } else {
      await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); await tick() })
      expect(d.panel()).toBeNull()
      await click(d.trigger())
    }
    await click(panel().querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    expect.soft(d.sent.filter(c => c.kind === 'setLimitMode')).toEqual([{ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 4 }])
    expect.soft(group().querySelector('[data-sfl="mode-fixed"]')!.getAttribute('aria-pressed')).toBe('true')
    expect(input().value).toBe('4')
  })

  it('改回打字前的数，刷新后离开仍交给自动调整', async () => {
    const { d, panel } = await openManage(container, makeRichView({ goLiveLimit: 3 }))
    const group = panel().querySelector<HTMLElement>('[data-sfl-group-limit="go-main"]')!
    await click(group.querySelector<HTMLElement>('summary')!)
    const input = group.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    setVal(input, '5')
    d.setView(makeRichView({ goLiveLimit: 4 }))
    await poll(T0 + 6000)
    expect(input.value).toBe('5')
    setVal(input, '3')
    await blur(input)
    expect(d.sent.filter(c => c.kind === 'setLimitMode')).toEqual([])
    expect(input.value).toBe('4')
  })

  it('按住比例调节键时刷新，松开后关闭再进只存一次新比例', async () => {
    const initial = makeRichView()
    const { d, panel } = await openManage(container, {
      ...initial, sharePolicy: { mode: 'ratio', weights: { 'go-main': 50 }, order: [], counts: {} },
    }, (cmd, cur) => cmd.kind === 'setSharePolicy'
      ? { ...cur, sharePolicy: { mode: cmd.policy.mode, weights: cmd.policy.weights ?? {}, order: cmd.policy.order ?? [], counts: {} } }
      : cur)
    const slider = () => panel().querySelector<HTMLInputElement>('[data-sfl-share-slider="go-main"]')!
    act(() => slider().focus())
    key(slider(), 'ArrowRight')
    d.setView({ ...d.current(), ...makeRichView({ inFlight: 1 }) })
    await poll(T0 + 6000)
    expect(panel().querySelector('[data-sfl="total-limit-running"]')!.textContent).toContain('在跑 1 /')
    expect(slider().value).toBe('60')
    expect(d.sent.filter(c => c.kind === 'setSharePolicy')).toHaveLength(0)
    await act(async () => { slider().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true })); await tick() })
    await click(d.trigger())
    expect(d.panel()).toBeNull()
    await click(d.trigger())
    await click(panel().querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    expect(d.sent.filter(c => c.kind === 'setSharePolicy')).toHaveLength(1)
    expect(slider().value).toBe('60')
  })
})

describe('0.4.70 · 高级并发区失焦自动应用与管理页顶部总上限摘要', () => {
  it('所有账号合计与固定上限输入框支持失焦自动保存，且管理页顶部清晰显示已设总上限', async () => {
    const initial = makeRichView({ goMode: 'auto', goLiveLimit: 6, userTotalLimit: 4, inFlight: 2 })
    const { d, panel } = await openManage(container, initial, (cmd, cur) => {
      if (cmd.kind === 'setTotalLimit') {
        return makeRichView({ goMode: 'auto', goLiveLimit: 6, userTotalLimit: cmd.limit ?? undefined, inFlight: 2 })
      }
      if (cmd.kind === 'setLimitMode') {
        return makeRichView({ goMode: cmd.mode, goPlanLimit: cmd.limit ?? 6, goLiveLimit: cmd.limit ?? 6, userTotalLimit: cur.capacity.userTotalLimit, inFlight: 2 })
      }
      return cur
    })

    // 管理页顶部摘要显示当前已生效的总上限与在跑数
    const banner = panel().querySelector<HTMLElement>('[data-sfl="manage-total-limit"]')
    expect(banner).not.toBeNull()
    expect(visibleText(banner!)).toContain('所有账号合计')
    expect(visibleText(banner!)).toContain('在跑 2 / 4')
    expect(visibleText(banner!)).toContain('已设总上限')

    // 0.6.0：总上限顶置在管理页最上面，不用先展开旧高级区；改了失焦自动生效（无需再点「应用」）
    const lastWrite = () => d.sent.filter(c => c.kind !== 'read').at(-1)
    const totalIn = banner!.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')!
    expect(totalIn.closest('[data-sfl="advanced-concurrency"]')).toBeNull()
    setVal(totalIn, '5')
    await blur(totalIn)
    expect(lastWrite()).toEqual({ kind: 'setTotalLimit', limit: 5 })

    // 清空总上限并失焦 -> 自动切回不限（null）；顶部那块留在原位，改为亮着「自动」
    setVal(totalIn, '')
    await blur(totalIn)
    expect(lastWrite()).toEqual({ kind: 'setTotalLimit', limit: null })
    const top = panel().querySelector<HTMLElement>('[data-sfl="manage-total-limit"]')!
    expect(top).not.toBeNull()
    expect(top.querySelector('[data-sfl="total-limit-auto"]')!.getAttribute('aria-pressed')).toBe('true')
    expect(visibleText(top)).not.toContain('已设总上限')

    // 账号卡里的上限框填数字后失焦自动生效（无需再点「固定」）
    const goDet = panel().querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    goDet.open = true
    const fixedIn = goDet.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    setVal(fixedIn, '3')
    await blur(fixedIn)
    expect(lastWrite()).toEqual({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 3 })
  })
})

describe('0.4.70 · 实测速度与并发质量透明展示', () => {
  it('展示实测 TTFT + tok/s，以及高并发降速/排队自动收紧提示', async () => {
    const viewOk = makeRichView({
      goMode: 'auto', goLiveLimit: 4,
      speed: { ttftMs: 1_200, estMs: 3_400, tokPerSec: 230, samples: 6, updatedAt: T0 - 5_000, ready: true, quality: 'ok' },
    })
    const { d: d1, panel: p1 } = await openManage(container, viewOk)
    // 0.6.0：实测速度与降速提示跟着账号卡里的上限控件走，不在旧高级区
    const goDet1 = p1().querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    goDet1.open = true
    expect(goDet1.querySelector('[data-sfl="limit-speed"]')?.textContent).toContain('1.2s')
    expect(goDet1.querySelector('[data-sfl="limit-speed"]')?.textContent).toContain('单路 230 tok/s')
    expect(goDet1.querySelector('[data-sfl="limit-quality"]')).toBeNull()
    d1.unmount()

    const viewTps = makeRichView({
      goMode: 'auto', goLiveLimit: 3,
      speed: { ttftMs: 1_500, estMs: 7_200, tokPerSec: 65, samples: 9, updatedAt: T0 - 5_000, ready: true, quality: 'degraded', qualityReason: 'tps' },
    })
    const { d: d2, panel: p2 } = await openManage(container, viewTps)
    // 0.6.0：实测速度与降速提示跟着账号卡里的上限控件走，不在旧高级区
    const goDet2 = p2().querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    goDet2.open = true
    expect(goDet2.querySelector('[data-sfl="limit-speed"]')?.textContent).toContain('65 tok/s')
    expect(goDet2.querySelector('[data-sfl="limit-quality"]')?.textContent).toContain('降速')
    expect(goDet2.querySelector('[data-sfl="limit-quality"]')?.textContent).toContain('自动收紧并发')
    d2.unmount()

    const viewTtft = makeRichView({
      goMode: 'auto', goLiveLimit: 2,
      speed: { ttftMs: 6_400, estMs: 9_800, tokPerSec: 180, samples: 9, updatedAt: T0 - 5_000, ready: true, quality: 'degraded', qualityReason: 'ttft' },
    })
    const { d: d3, panel: p3 } = await openManage(container, viewTtft)
    // 0.6.0：实测速度与降速提示跟着账号卡里的上限控件走，不在旧高级区
    const goDet3 = p3().querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    goDet3.open = true
    expect(goDet3.querySelector('[data-sfl="limit-speed"]')?.textContent).toContain('6.4s')
    expect(goDet3.querySelector('[data-sfl="limit-quality"]')?.textContent).toContain('排队')
    expect(goDet3.querySelector('[data-sfl="limit-quality"]')?.textContent).toContain('自动收紧并发')
    d3.unmount()
  })
})
