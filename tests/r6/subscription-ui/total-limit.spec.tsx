// @vitest-environment jsdom
/** 0.2.26 · 总并行路数上限 UI 控件（自动 / 快捷预设 / 自定义输入 / 校验 / 拓扑显示）。 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import { T0, cleanups, click, makeView, mountDock, setViewport } from './fixture.tsx'

function setVal(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  act(() => {
    desc.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1282, 822)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('总并行路数上限控件', () => {
  it('支持快捷预设 2/4/6、自定义输入、非法值报错、切回自动，并在主面板拓扑中反映已设上限', async () => {
    let cur = makeView({
      groups: [
        { id: 'go-main', route: 'go', label: '默认账号', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
        { id: 'ollama-main', route: 'ollama', label: '默认账号', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      ],
      capacity: {
        totalLimit: 12,
        totalEffectiveLimit: 5,
        totalInFlight: 0,
        routes: {
          go: { effectiveLimit: 2, configuredLimit: 2, safetyLimit: 8, inFlight: 0 },
          ollama: { effectiveLimit: 3, configuredLimit: 3, safetyLimit: 8, inFlight: 0 },
        },
      },
    })
    const commands: LiveCommand[] = []
    const d = await mountDock(container, cur, {
      handler(cmd: LiveCommand) {
        commands.push(cmd)
        if (cmd.kind === 'setTotalLimit') {
          const cap = cur.capacity!
          cur = {
            ...cur,
            capacity: {
              ...cap,
              ...(cmd.limit === null ? { userTotalLimit: undefined } : { userTotalLimit: cmd.limit }),
              totalEffectiveLimit: cmd.limit === null ? 5 : Math.min(5, cmd.limit),
            },
          }
          if (cmd.limit === null) delete cur.capacity!.userTotalLimit
          return cur
        }
        return cur
      },
    })
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    // 0.6.0：总上限直接顶置在管理页最上面露出，不用先展开旧高级区
    const ctrl = p.querySelector<HTMLElement>('[data-sfl="manage-total-limit"] [data-sfl="total-limit-control"]')!
    expect(ctrl).not.toBeNull()
    expect(ctrl.closest('details')).toBeNull()
    expect(ctrl.querySelector('[data-sfl="total-limit-summary"]')?.textContent).toContain('自动')

    // Click preset 4 路
    await click(ctrl.querySelector<HTMLButtonElement>('[data-sfl-total-preset="4"]')!)
    expect(commands.at(-1)).toEqual({ kind: 'setTotalLimit', limit: 4 })
    expect(ctrl.querySelector('[data-sfl="total-limit-summary"]')?.textContent).toContain('最多同时 4 条')

    // Invalid custom values (0, a fraction, past the technical bound) -> inline alert error, no command sent
    const input = ctrl.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')!
    for (const bad of ['0', '1.5', '10001']) {
      setVal(input, bad)
      const countBefore = commands.length
      await click(ctrl.querySelector<HTMLButtonElement>('[data-sfl="total-limit-apply"]')!)
      expect(commands.length, bad).toBe(countBefore)
      expect(ctrl.querySelector('[data-sfl="total-limit-error"]')?.getAttribute('role'), bad).toBe('alert')
      expect(ctrl.querySelector('[data-sfl="total-limit-error"]')?.textContent, bad).toContain('正整数')
    }

    // 0.3.0: no cap of its own -> 50 is taken as it is (it used to be refused past 12)
    setVal(input, '50')
    await click(ctrl.querySelector<HTMLButtonElement>('[data-sfl="total-limit-apply"]')!)
    expect(commands.at(-1)).toEqual({ kind: 'setTotalLimit', limit: 50 })
    expect(ctrl.querySelector('[data-sfl="total-limit-summary"]')?.textContent).toContain('最多同时 50 条')

    // Valid custom value 3 -> sends setTotalLimit: 3
    setVal(input, '3')
    await click(ctrl.querySelector<HTMLButtonElement>('[data-sfl="total-limit-apply"]')!)
    expect(commands.at(-1)).toEqual({ kind: 'setTotalLimit', limit: 3 })
    expect(ctrl.querySelector('[data-sfl="total-limit-summary"]')?.textContent).toContain('最多同时 3 条')

    // Go back to main panel and check topology displays userTotalLimit
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    const capDet = p.querySelector<HTMLDetailsElement>('[data-sfl="capacity-section"] details')
    if (capDet) capDet.open = true
    expect(p.querySelector('[data-sfl="total-cap"]')?.textContent).toContain('合计上限设为 3 条')

    // Switch back to endpoints and reset to 自动
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const adv2 = p.querySelector<HTMLElement>('[data-sfl="manage-total-limit"]')!
    await click(adv2.querySelector<HTMLButtonElement>('[data-sfl="total-limit-auto"]')!)
    expect(commands.at(-1)).toEqual({ kind: 'setTotalLimit', limit: null })
    expect(adv2.querySelector('[data-sfl="total-limit-summary"]')?.textContent).toContain('自动')
  })
})
