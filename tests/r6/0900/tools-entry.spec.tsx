// @vitest-environment jsdom
/** Other coding tools, as the user finds them: a line at the foot of the panel, one click to the card, and a card that says
 * which switch is still missing instead of sending the user to accounts that are all fine. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayCard } from '../../../subscription/client-gateway.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { bindSettingsNavigation, openDshModelSettings } from '../../../subscription/client-open-settings.ts'
import { SettingsInfo } from '../../../subscription/client-settings.tsx'
import type { GatewayCommand, GatewayStatus } from '../../../subscription/gateway-contract.ts'
import { getNativeSettingsNav, openHostSettings } from '../../../subscription/settings-nav-bridge.mjs'
import { cleanups, click, key, makeView, mountDock, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const CJK = /[\u3400-\u9fff]/, MODEL = 'deepseek-v4.1-flash-1214', PAGE = 'smart-flash-live'
const OFF: GatewayStatus = { revision: 1, enabled: false, allowMeteredPools: false, phase: 'off', activeClients: 0, leases: { held: 0, active: 0, uncertain: 0 }, models: [], clients: [] }
const ON: GatewayStatus = { ...OFF, revision: 2, enabled: true, phase: 'running', port: 18432, allowMeteredPools: true, hasMeteredPool: true, models: [{ id: MODEL, wires: ['openai-chat'] }] }
const GO = { id: 'go-1', route: 'go', group: 'go-main', label: 'OpenCode Go' }
const ASKS: GatewayStatus = { ...ON, allowMeteredPools: false, models: [], errorCode: 'NO_ELIGIBLE_MODEL', meteredPoolAvailable: true, meteredPending: [GO], meteredReady: true }
const tool = (harnessId: string) => ({ clientId: harnessId, harnessId, model: MODEL, wire: 'openai-chat' as const, maskedPrefix: 'sample…' })

let box: HTMLDivElement, root: Root | undefined, stop: (() => void) | undefined
beforeEach(() => {
  box = document.createElement('div')
  document.body.append(box)
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setLocale('zh')
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  act(() => root?.unmount())
  root = undefined
  stop?.()
  stop = undefined
  document.body.replaceChildren()
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetLocaleForTests()
})
const $ = (name: string) => document.querySelector<HTMLElement>(`[data-sfl="${name}"]`)
const host = (status: GatewayStatus) => {
  const h = { status, sent: [] as GatewayCommand[], call: async (cmd: GatewayCommand): Promise<unknown> => {
    h.sent.push(cmd)
    return cmd.kind === 'gatewayTools' ? { windows: true, installed: [], cli: 'x' } : h.status
  } }
  return h
}

describe('The card', () => {
  const card = async (status: GatewayStatus) => {
    act(() => root?.unmount())
    root = createRoot(box)
    await act(async () => { root!.render(<GatewayCard call={host(status).call}/>) })
    return { tag: $('gateway-phase')!.textContent, says: $('gateway-error')?.textContent ?? '' }
  }

  it('names the switch when only that is missing, and does not send the user to accounts that are fine', async () => {
    expect(await card(ASKS)).toEqual({ tag: '还差一步', says: '打开下面「使用 OpenCode Go 和 Ollama Cloud」里的开关，就能用了。' })
    act(() => setLocale('en'))
    expect([$('gateway-phase')!.textContent, $('gateway-error')!.textContent]).toEqual(['One step left', 'Turn on the switch under “Use OpenCode Go and Ollama Cloud” below to start.'])
    setLocale('zh')
    // The switch is on already, and it is a new account that waits for its own button.
    expect(await card({ ...ASKS, allowMeteredPools: true })).toEqual({ tag: '还差一步', says: '点下面账号旁的「已关闭超额扣费，允许使用」，就能用了。' })
    // A host from before this version does not say whether the accounts have quota left.
    const { meteredReady: _, ...older } = ASKS
    expect((await card(older)).tag).toBe('还差一步')
  })

  it('still says that there is no model when the switch would not help', async () => {
    for (const status of [{ ...ASKS, meteredReady: false }, { ...ASKS, meteredPending: undefined, meteredPoolAvailable: false, hasMeteredPool: false, meteredReady: undefined }, { ...ON, models: [], errorCode: 'NO_ELIGIBLE_MODEL' as const }]) {
      const { tag, says } = await card(status)
      expect(tag).toBe('没有可用模型')
      expect(says).toMatch(/待确认.*额度用完.*「管理线路和账号」/)
      expect($('gateway-metered-hint')).toBeNull()
    }
  })

  it('can withdraw the saved choice while its key is being checked, without confirming new accounts', async () => {
    const h = host({ ...ASKS, meteredPending: undefined, meteredReady: false })
    root = createRoot(box)
    await act(async () => { root!.render(<GatewayCard call={h.call}/>) })
    expect($('gateway-phase')!.textContent).toBe('没有可用模型')
    const toggle = $('gateway-metered')!.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect($('gateway-metered')!.textContent).toContain('核对密钥')
    act(() => setLocale('en'))
    expect($('gateway-metered')!.textContent).toContain('verify')
    await click(toggle)
    expect(h.sent.filter(c => c.kind === 'setGatewayMeteredPools')).toEqual([{ kind: 'setGatewayMeteredPools', allow: false }])
  })

  it('explains the words that Claude Code puts in its own title bar, to nobody else', async () => {
    const connection = { launch: 'x', windows: true, env: 'X' } as never
    await card({ ...ON, clients: [{ ...tool('claude-code'), connection }, { ...tool('codex-cli'), connection }] })
    const of = (id: string) => document.querySelector(`[data-sfl="gateway-connected"][data-sfl-id="${id}"]`)!.textContent
    expect(of('claude-code')).toMatch(/API Usage Billing.*订阅/)
    expect(of('codex-cli')).not.toContain('API Usage Billing')
    act(() => setLocale('en'))
    expect(of('claude-code')).toMatch(/API Usage Billing.*subscription/)
  })

  it('says how long the choice is kept', async () => {
    await card(ON)
    expect($('gateway-metered')!.textContent).toContain('会记住你的选择，关掉网关后要再点一次')
    act(() => setLocale('en'))
    expect($('gateway-metered')!.textContent).toContain('Your choice is saved until you turn the gateway off')
  })

  it('says what it is for while it is off, and not once it is on', async () => {
    await card(OFF)
    expect($('gateway-about')!.textContent).toMatch(/Claude Code、Codex.*订阅.*不用官方余额/)
    act(() => setLocale('en'))
    expect($('gateway-about')!.textContent).toMatch(/Claude Code, Codex.*subscriptions.*never Official Balance/)
    expect($('gateway-card')!.textContent).not.toMatch(CJK)
    await card(ON)
    expect($('gateway-about')).toBeNull()
  })
})

describe('An account that DSH uses and other tools do not yet', () => {
  const manage = async (status: GatewayStatus, view = makeView()) => {
    for (const fn of cleanups.splice(0)) act(() => fn())
    const h = host(status), dock = await mountDock(box, view, { gateway: h.call })
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    await act(async () => {})
    return { h, dock, notes: () => [...dock.panel()?.querySelectorAll<HTMLElement>('[data-sfl="tools-pending"]') ?? []] }
  }

  it('says so on the account itself, only while the gateway runs, and leads to the card that asks', async () => {
    const open = vi.fn(async (_: { section: string }) => true)
    stop = bindSettingsNavigation(document, open)
    expect((await manage(OFF)).notes()).toEqual([])
    expect((await manage(ON)).notes()).toEqual([])
    const { dock, notes } = await manage({ ...ON, meteredPending: [GO] })
    expect(notes().map(n => [n.closest('[data-sfl-parent]')!.getAttribute('data-sfl-parent'), n.textContent])).toEqual([
      ['go', '外部工具（Claude Code 等）还不会用这个账号，要在工具卡片上再点一次同意。去确认']])
    act(() => setLocale('en'))
    expect(notes()[0]!.textContent).not.toMatch(CJK)
    await click(notes()[0]!.querySelector('button')!)
    expect(open.mock.calls[0]![0].section).toBe(PAGE)
    expect(dock.panel()).toBeNull()
  })

  it('asks again as soon as an account is switched on, not at the next poll', async () => {
    const view = makeView(), endpointPlan = structuredClone(view.endpointPlan)
    endpointPlan.endpoints.find(e => e.id === GO.id)!.enabled = false
    const { h, dock, notes } = await manage(ON, { ...view, endpointPlan })
    expect(notes()).toEqual([])
    h.status = { ...ON, revision: 3, meteredPending: [GO] }
    await click(dock.panel()!.querySelector<HTMLElement>(`[data-sfl-endpoint="${GO.id}"] [role="switch"]`)!)
    expect(notes()).toHaveLength(1)
  })
})

describe('The line at the foot of the panel', () => {
  const panel = async (status: GatewayStatus, view = makeView()) => {
    for (const fn of cleanups.splice(0)) act(() => fn())
    const h = host(status), dock = await mountDock(box, view, { gateway: h.call })
    await click(dock.trigger())
    return { h, dock, line: () => dock.panel()?.querySelector<HTMLButtonElement>('[data-sfl="panel-foot"] [data-sfl="tools-entry"]') }
  }

  it('invites while the gateway is off and tells how things stand once it runs', async () => {
    const two = [tool('claude-code'), tool('codex-cli')]
    for (const [status, zh, en, tone] of [
      [OFF, '接 Claude Code、Codex 等工具', 'Connect Claude Code, Codex and more', undefined],
      [ON, '编程工具：网关开着，还没接工具', 'Coding tools: gateway on, none connected', undefined],
      [{ ...ON, clients: two }, '编程工具：接了 2 个，现在没在用', 'Coding tools: 2 connected, none in use', undefined],
      [{ ...ON, clients: two, activeClients: 1 }, '编程工具：接了 2 个，1 个在用', 'Coding tools: 2 connected, 1 in use', undefined],
      [ASKS, '编程工具：还差一步', 'Coding tools: one step left', 'warn'],
      [{ ...ON, clients: two, models: [] }, '编程工具：没有可用模型', 'Coding tools: no eligible models', 'warn'],
      [{ ...OFF, phase: 'error', errorCode: 'PORT_IN_USE', reopens: true }, '编程工具：网关出错', 'Coding tools: gateway error', 'bad'],
    ] as const) {
      const { line } = await panel(status as GatewayStatus)
      expect([line()!.textContent, line()!.querySelector('[data-tone]')?.getAttribute('data-tone') ?? undefined]).toEqual([zh, tone])
      act(() => setLocale('en'))
      expect(line()!.textContent).toBe(en)
      act(() => setLocale('zh'))
    }
  })

  it('is not there without an account, on the accounts page, or on a host without the gateway', async () => {
    const missing = { eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' } as never
    expect((await panel(OFF, makeView({ meters: { go: missing, ollama: missing } }))).line()).toBeFalsy()
    const { dock, line } = await panel(OFF)
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    expect(line()).toBeFalsy()
    const plain = await mountDock(box, makeView())
    await click(plain.trigger())
    expect(plain.panel()!.querySelector('[data-sfl="tools-entry"]')).toBeNull()
  })

  it('opens the settings page of these tools in one click and closes the panel', async () => {
    const open = vi.fn(async (_: { section: string }) => true)
    stop = bindSettingsNavigation(document, open)
    const { dock, line } = await panel(OFF)
    await click(line()!)
    expect(open).toHaveBeenCalledOnce()
    expect(open.mock.calls[0]![0].section).toBe(PAGE)
    expect(dock.panel()).toBeNull()
  })

  it('says where it is when the page cannot be opened, and the panel stays', async () => {
    stop = bindSettingsNavigation(document, async () => false)
    const { dock, line } = await panel(OFF)
    await click(line()!)
    expect(dock.panel()!.querySelector('[data-sfl="tools-entry-manual"]')!.textContent).toBe('没能自动打开。请点左下角「更多 → 设置 → Flash 1214 · 订阅线路」。')
    expect(line()!.getAttribute('aria-busy')).toBeNull()
  })

  it('reads again while the panel is open, but only as long as the gateway runs, and the last button stays the harmless one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const off = await panel(OFF)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(off.h.sent).toHaveLength(1)
    const { h, dock, line } = await panel(ON)
    h.status = { ...ON, clients: [tool('codex-cli')], activeClients: 1 }
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    expect(line()!.textContent).toBe('编程工具：接了 1 个，1 个在用')
    const foot = [...dock.panel()!.querySelectorAll<HTMLElement>('[data-sfl="panel-foot"] button')]
    expect(foot.at(-1)!.dataset.sfl).toBe('endpoints')
    key(dock.panel()!, 'Escape')
    const n = h.sent.length
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(h.sent).toHaveLength(n)
  })
})

describe('Getting there', () => {
  it('DSH 0.4 opens our page by its name; anything it does not know is refused as before', async () => {
    const open = vi.fn()
    const ctx = { settingsNavigation: { open } }
    expect(getNativeSettingsNav(ctx)).toBeTruthy()
    expect(await openHostSettings(ctx, { section: PAGE })).toMatchObject({ ok: true, via: 'native' })
    expect(open).toHaveBeenCalledWith({ section: PAGE })
    expect((await openHostSettings(ctx, { section: 'general' as never })).ok).toBe(false)
  })

  it.each(['Flash 1214 · 订阅线路', 'Flash 1214 · Subscription Routes'])('DSH 0.3 goes through the menu to 「%s」', async label => {
    const size = () => ({ width: 120, height: 26 }) as DOMRect, pressed: string[] = []
    const button = (text: string, then?: () => void, parent: HTMLElement = document.body) => {
      const b = document.createElement('button')
      b.textContent = text
      b.getBoundingClientRect = size
      b.onclick = () => { pressed.push(text); then?.() }
      parent.append(b)
    }
    button('设置', () => {
      const dialog = document.body.appendChild(document.createElement('div'))
      dialog.setAttribute('role', 'dialog')
      button('模型', undefined, dialog)
      button(label, undefined, dialog)
    })
    expect(await openDshModelSettings(document, { page: PAGE, pollMs: 1 })).toBe(true)
    expect(pressed).toEqual(['设置', label])
  })

  it('lands on the card once it is drawn, and only when the user came for it', async () => {
    const shown: Element[] = []
    Element.prototype.scrollIntoView = function () { shown.push(this) }
    const view = served(makeView(), T0), h = host(OFF)
    const hub = { gateway: h.call, currentDock: () => undefined, subscribe: () => () => {}, registerDock: () => () => {}, call: async () => view }
    const visit = async () => {
      act(() => root?.unmount())
      root = createRoot(box)
      await act(async () => { root!.render(<SettingsInfo hub={hub as never}/>) })
    }
    await visit()
    expect(shown).toEqual([])
    stop = bindSettingsNavigation(document, async () => { await visit(); return true })
    const dock = await mountDock(box.appendChild(document.createElement('div')), makeView(), { gateway: h.call })
    await click(dock.trigger())
    box = document.body.appendChild(document.createElement('div'))
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="tools-entry"]')!)
    expect(shown).toEqual([$('gateway-card')])
    // On the card, not on its switch: Enter must not turn anything on.
    expect(document.activeElement).toBe($('gateway-card'))
    await visit()
    expect(shown).toHaveLength(1)
  })
})
