// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanups, click, defaultPlan, makeView, mountDock, setViewport, statusesOf } from './fixture.tsx'

describe('keep-awake UI', () => {
  let container: HTMLDivElement

  beforeEach(() => {
    setViewport(1280, 800)
    document.body.innerHTML = ''
    container = document.createElement('div')
    document.body.append(container)
  })
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
    document.body.innerHTML = ''
  })

  it('says nothing on the main panel while blocking sleep works, busy or idle (0.4.30)', async () => {
    const busyEps = statusesOf(defaultPlan(), { 'go-1': { inFlight: 1, groupInFlight: 1 } })
    const dock = await mountDock(container, makeView({ endpoints: busyEps, keepAwake: { enabled: true, state: 'active' } }))
    await click(dock.trigger())
    const panel = dock.panel()!
    expect(panel.textContent).not.toContain('睡眠')
    expect(panel.querySelector('[data-sfl="keep-awake-failed"]')).toBeNull()
    dock.unmount()

    const idleDock = await mountDock(container, makeView({ keepAwake: { enabled: true, state: 'idle' } }))
    await click(idleDock.trigger())
    const idlePanel = idleDock.panel()!
    expect(idlePanel.textContent).not.toContain('睡眠')
    expect(idlePanel.querySelector('[data-sfl="keep-awake-failed"]')).toBeNull()
  })

  it('shows exact fallback notice when blocking sleep failed', async () => {
    const dock = await mountDock(container, makeView({ keepAwake: { enabled: true, state: 'failed' } }))
    await click(dock.trigger())
    const panel = dock.panel()!
    expect(panel.querySelector('[data-sfl="keep-awake-failed"]')?.textContent)
      .toContain('没能拦住电脑睡眠，请到 Windows 设置里改睡眠时间')
  })

  it('renders switch at the bottom of 管理线路和账号 and toggles keep-awake immediately', async () => {
    const busyEps = statusesOf(defaultPlan(), { 'go-1': { inFlight: 1, groupInFlight: 1 } })
    const dock = await mountDock(
      container,
      makeView({ endpoints: busyEps, keepAwake: { enabled: true, state: 'active' } }),
      {
        handler(cmd, current) {
          if (cmd.kind === 'setKeepAwake') {
            return { ...current, keepAwake: { enabled: cmd.enabled, state: cmd.enabled ? 'active' : 'idle' } }
          }
          return current
        },
      },
    )
    await click(dock.trigger())
    const panel = dock.panel()!
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)

    const section = panel.querySelector<HTMLElement>('[data-sfl="keep-awake-section"]')!
    expect(section).not.toBeNull()
    expect(section.textContent).toContain('干活时不让电脑睡着')
    expect(section.textContent).toContain('正在拦着电脑自动睡眠')

    const sw = section.querySelector<HTMLButtonElement>('button[role="switch"]')!
    expect(sw.getAttribute('aria-checked')).toBe('true')

    await click(sw)
    expect(dock.sent.some(c => c.kind === 'setKeepAwake' && c.enabled === false)).toBe(true)
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(section.textContent).toContain('已关闭')
  })

  it('shows battery explanation and exact failure copy inside 管理线路和账号', async () => {
    const dock = await mountDock(container, makeView({ keepAwake: { enabled: true, state: 'battery' } }))
    await click(dock.trigger())
    const panel = dock.panel()!
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const section = panel.querySelector<HTMLElement>('[data-sfl="keep-awake-section"]')!
    expect(section.textContent).toContain('电池')
    dock.unmount()

    const dockFail = await mountDock(container, makeView({ keepAwake: { enabled: true, state: 'failed' } }))
    await click(dockFail.trigger())
    const panelFail = dockFail.panel()!
    await click(panelFail.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const sectionFail = panelFail.querySelector<HTMLElement>('[data-sfl="keep-awake-section"]')!
    expect(sectionFail.textContent).toContain('没能拦住电脑睡眠，请到 Windows 设置里改睡眠时间')
  })
})
