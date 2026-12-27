// @vitest-environment jsdom
/**
 * 0.4.35 keys 复核：等待提示读屏播报（不吵也不漏）、线路详情长标签窄屏可折行。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asLiveView } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, makeView, mountDock, poll, setViewport } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(320, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const CAPACITY = { reason: 'capacity', route: 'ollama', since: T0 - 10_000 }
const DETAIL = { position: 1, ahead: 0, waitsFor: { endpointId: 'ollama-1', until: T0 + 40_000 } }
const viewOf = (projection?: object) => asLiveView(makeView({
  ...(projection ? { projection: projection as never } : {}),
  meters: {
    go: { eligible: true, checkedAt: T0 - 10_000, windows: [{ key: '5h', percent: 20, status: 'ok' }] },
    ollama: { eligible: true, checkedAt: T0 - 10_000, includedUsd: 20, allowanceUsd: 50 },
  },
}))

describe('keys-0435 · 等待提示读屏与窄屏长标签', () => {
  it('等待提示有独立且常驻的 role="status"，进入等待会播报，但秒数跳动时不跟着变（不吵）', async () => {
    const d = await mountDock(container, viewOf())
    await click(d.trigger())
    const live = d.panel()!.querySelector<HTMLElement>('[data-sfl="waiting-live"]')
    expect(live).not.toBeNull()
    expect(live!.getAttribute('role')).toBe('status')
    expect(live!.textContent).toBe('')

    // 进入排队：header 状态仍是「用量读于…」(mute)，但 waiting-live 必须播报稳定语义。
    d.setView(viewOf({ waiting: CAPACITY, waitDetail: DETAIL }))
    await poll(T0 + 5_000)
    const first = live!.textContent!
    expect(first).toContain('正在排队')
    expect(first).toMatch(/。到 \d\d:\d\d:\d\d 还没空位，就换有空位的订阅$/)
    expect(first).not.toMatch(/已等/)

    // 同一场等待又过了 10 秒：visible [data-sfl="waiting"] 在走秒，waiting-live 文本不变，不打扰读屏。
    await poll(T0 + 15_000)
    expect(d.panel()!.querySelector('[data-sfl="waiting"]')!.textContent).toContain('已等 25 秒')
    expect(live!.textContent).toBe(first)

    // 切到等额度：原因变了，重新播报一次；同样是同一节点。
    d.setView(viewOf({ waiting: { reason: 'quota_reset', route: 'go', since: T0 }, waitDetail: { position: 1 } }))
    await poll(T0 + 20_000)
    expect(d.panel()!.querySelector('[data-sfl="waiting-live"]')).toBe(live)
    expect(live!.textContent).toContain('OpenCode Go 额度用完')
    expect(live!.textContent).not.toMatch(/已等/)

    // 等待结束：清空。
    d.setView(viewOf())
    await poll(T0 + 25_000)
    expect(live!.textContent).toBe('')
  })

  it('线路详情里的长状态标签允许在 320px 窄窗折行，不被 nowrap 挤出卡片', () => {
    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
    expect(css).toMatch(/\.sfl-topo-parent\s+\.sfl-tag\{[^}]*white-space:normal/)
  })
})
