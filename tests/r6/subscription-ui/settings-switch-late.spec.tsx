// @vitest-environment jsdom
/**
 * 0.4.22 · 设置页切线路跨会话归属（真实 SettingsInfo，纯内存假宿主，不触网/不读写真实会话）：
 * - 正：在 A 会话的设置卡点切线路，宿主尚未确认时已转到 B 且 B 读取完成；A 的迟到成功不得覆盖 B 的
 *   当前选路与按钮选中态，不得把成功提示弹到 B，也不能让 A 的未完成请求继续禁用 B 的快捷按钮。
 * - 正：A 的切线路迟到失败同样不得在 B 上弹「未能切换」提示，B 仍保持自己的显示和可操作按钮。
 * - 负：旧会话 A 的读取迟到时，现有 load 的 reqSeq 保护会丢弃它，B 的显示/按钮不受影响。
 * - 负：A 的切线路在切到 B 之前已完成时，A 的成功提示正常出现，切到 B 后清掉并按 B 显示。
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client.tsx'
import { T0, cleanups, click, deferred, goUsed, makeView, ollamaLeft, setViewport, tick, visibleText } from './fixture.tsx'
import { served } from './served.ts'

type View = ReturnType<typeof makeView>
type Command = Parameters<SettingsHub['call']>[1]
type Dock = NonNullable<ReturnType<SettingsHub['currentDock']>>

/** 只实现公开 SettingsHub 的内存假宿主：currentDock/subscribe/registerDock 与 apply() 一致，call 只记录并返回内存视图。 */
function memoryHub(respond: (sessionId: string, command: Command) => View | Promise<View>) {
  const docks = new Map<string, Dock>()
  const listeners = new Set<() => void>()
  const calls: { sessionId: string; command: Command }[] = []
  const notify = () => { for (const listener of listeners) listener() }
  const hub: SettingsHub = {
    currentDock: () => {
      let last: Dock | undefined
      for (const item of docks.values()) last = item
      return last
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    registerDock: (sessionId, open) => {
      const entry: Dock = { sessionId, open }
      docks.delete(sessionId)
      docks.set(sessionId, entry)
      notify()
      return () => {
        if (docks.get(sessionId) === entry) {
          docks.delete(sessionId)
          notify()
        }
      }
    },
    call: async (sessionId, command) => {
      calls.push({ sessionId, command })
      return served(await respond(sessionId, command))
    },
  }
  return { hub, calls, mount: (sessionId: string) => hub.registerDock(sessionId, () => {}) }
}

const A_START = () => makeView({
  pick: 'auto',
  meters: { go: goUsed(10, 10, 10), ollama: ollamaLeft(18.5, 20) },
})
const A_AFTER_GO = () => makeView({
  pick: 'go',
  meters: { go: goUsed(10, 10, 10), ollama: ollamaLeft(18.5, 20) },
})
const B_VIEW = () => makeView({
  pick: 'ollama',
  meters: { go: goUsed(80, 70, 60), ollama: ollamaLeft(4, 20) },
})

const pickButtons = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>('[data-sfl="settings-pick-btn"]')]
const pickButton = (host: HTMLElement, pick: string) =>
  host.querySelector<HTMLButtonElement>(`[data-sfl="settings-pick-btn"][data-sfl-pick="${pick}"]`)!
const shownPick = (host: HTMLElement) =>
  visibleText(host.querySelector<HTMLElement>('[data-sfl="settings-live"]')!).replace(/\s+/g, ' ')
const feedback = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-sfl="settings-feedback"]')

async function renderSettings(hub: SettingsHub): Promise<HTMLElement> {
  const host = document.createElement('div')
  container.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(<SettingsInfo hub={hub} />)
    await tick()
  })
  return host
}

async function switchToB(host: HTMLElement, leaveA: () => void, h: ReturnType<typeof memoryHub>): Promise<void> {
  const card = host.querySelector<HTMLElement>('[data-sfl="settings-live"]')!
  await act(async () => {
    leaveA()
    h.mount('sess-B')
    await tick()
  })
  // 切会话只更新同一挂载实例的 dock 状态，没有卸载再重建设置卡。
  expect(card.isConnected, '切换会话后原设置卡应仍在同一挂载实例中').toBe(true)
  expect(host.querySelector('[data-sfl="settings-live"]'), '设置卡 DOM 节点应在切会话后复用').toBe(card)
  expect(h.calls).toContainEqual({ sessionId: 'sess-B', command: { kind: 'read' } })
}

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

describe('SettingsInfo · 切线路跨会话迟到结果归属', () => {
  it('正：A 的切线路迟到成功，不覆盖 B 的显示/按钮选中态，不在 B 弹 A 的提示，也不占住 B 的按钮', async () => {
    const pending = deferred<View>()
    const h = memoryHub((sessionId, command) => {
      if (sessionId === 'sess-A') {
        if (command.kind === 'read') return A_START()
        if (command.kind === 'pick' && command.value === 'go') return pending.promise
      }
      if (sessionId === 'sess-B' && command.kind === 'read') return B_VIEW()
      throw new Error(`unexpected ${sessionId} ${JSON.stringify(command)}`)
    })
    const leaveA = h.mount('sess-A')
    const host = await renderSettings(h.hub)
    expect(shownPick(host)).toContain('当前选路：自动')

    await click(pickButton(host, 'go'))
    expect(h.calls).toContainEqual({ sessionId: 'sess-A', command: { kind: 'pick', value: 'go' } })
    expect(pickButton(host, 'ollama').disabled, 'A 等待确认期间按钮禁用是当前会话的正常等待态').toBe(true)

    await switchToB(host, leaveA, h)
    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect.soft(
      pickButtons(host).map(button => button.disabled),
      'B 已读取完成，A 的未完成切换不应继续禁用 B 的快捷按钮',
    ).toEqual([false, false, false])

    await act(async () => {
      pending.resolve(A_AFTER_GO())
      await tick()
    })

    expect.soft(shownPick(host), 'A 的迟到视图不能覆盖 B 的当前选路').toContain('当前选路：Ollama Cloud')
    expect.soft(pickButton(host, 'ollama').getAttribute('aria-pressed'), 'B 的按钮选中态应仍指向 B 的 Ollama 选路').toBe('true')
    expect.soft(pickButton(host, 'go').getAttribute('aria-pressed'), '不能把 A 选中的 Go 点亮在 B 上').toBe('false')
    expect.soft(feedback(host), '不能在 B 的设置卡上弹 A 的「已切换」提示').toBeNull()
    expect.soft(pickButtons(host).map(button => button.disabled)).toEqual([false, false, false])
    expect(h.calls.filter(call => call.sessionId === 'sess-B'), '迟到结果不能向 B 发任何额外命令').toEqual([
      { sessionId: 'sess-B', command: { kind: 'read' } },
    ])
  })

  it('正：A 的切线路迟到失败，不在 B 上弹「未能切换」提示，B 的按钮仍可用', async () => {
    const pending = deferred<View>()
    const h = memoryHub((sessionId, command) => {
      if (sessionId === 'sess-A') {
        if (command.kind === 'read') return A_START()
        if (command.kind === 'pick' && command.value === 'go') return pending.promise
      }
      if (sessionId === 'sess-B' && command.kind === 'read') return B_VIEW()
      throw new Error(`unexpected ${sessionId} ${JSON.stringify(command)}`)
    })
    const leaveA = h.mount('sess-A')
    const host = await renderSettings(h.hub)
    await click(pickButton(host, 'go'))

    await switchToB(host, leaveA, h)
    expect.soft(
      pickButtons(host).map(button => button.disabled),
      'B 已读取完成，A 的未完成切换不应继续禁用 B 的快捷按钮',
    ).toEqual([false, false, false])

    await act(async () => {
      pending.reject(new Error('宿主确认超时'))
      await tick()
    })

    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect(pickButton(host, 'ollama').getAttribute('aria-pressed')).toBe('true')
    expect(feedback(host), 'A 的失败结果不能在 B 的设置卡上弹提示').toBeNull()
    expect(pickButtons(host).map(button => button.disabled)).toEqual([false, false, false])
  })

  it('等待 B 时不展示 A 的选路，旧会话的结束不提前解锁 B 的操作', async () => {
    const a = deferred<View>(), b = deferred<View>(), readB = deferred<View>()
    const h = memoryHub((id, cmd) => {
      if (id==='sess-A') return cmd.kind==='read' ? A_START() : a.promise
      if (id==='sess-B') return cmd.kind==='read' ? readB.promise : b.promise
      throw new Error('unexpected session')
    })
    const leave = h.mount('sess-A')
    const host = await renderSettings(h.hub)
    await click(pickButton(host, 'go'))
    await switchToB(host, leave, h)
    expect.soft(shownPick(host)).toContain('正在读取当前会话')
    expect.soft(pickButtons(host)).toHaveLength(0)
    await act(async () => { readB.resolve(B_VIEW()); await tick() })
    await click(pickButton(host, 'auto'))
    expect(h.calls.at(-1)).toEqual({sessionId:'sess-B', command:{kind:'pick',value:'auto'}})
    await act(async () => { a.resolve(A_AFTER_GO()); await tick() })
    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect(pickButtons(host).every(button=>button.disabled)).toBe(true)
    expect(feedback(host)).toBeNull()
    await act(async () => { b.resolve({...B_VIEW(),pick:'auto'}); await tick() })
    expect(shownPick(host)).toContain('当前选路：自动')
    expect(pickButtons(host).every(button=>!button.disabled)).toBe(true)
    expect(h.calls).toHaveLength(4)
  })

  it('负：旧会话 A 的读取迟到，现有 reqSeq 保护丢弃它，B 的显示和按钮仍属于 B', async () => {
    const oldRead = deferred<View>()
    const h = memoryHub((sessionId, command) => {
      if (sessionId === 'sess-A' && command.kind === 'read') return oldRead.promise
      if (sessionId === 'sess-B' && command.kind === 'read') return B_VIEW()
      throw new Error(`unexpected ${sessionId} ${JSON.stringify(command)}`)
    })
    const leaveA = h.mount('sess-A')
    const host = await renderSettings(h.hub)
    expect(visibleText(host)).toContain('正在读取当前会话的订阅线路状态')

    await switchToB(host, leaveA, h)
    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect(pickButtons(host).map(button => button.disabled)).toEqual([false, false, false])

    await act(async () => {
      oldRead.resolve(A_START())
      await tick()
    })

    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect(pickButton(host, 'ollama').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-sfl="settings-host-error"]')).toBeNull()
    expect(feedback(host)).toBeNull()
    expect(pickButtons(host).map(button => button.disabled)).toEqual([false, false, false])
  })

  it('负：A 的切线路先完成再切到 B，A 的成功提示正常显示，切到 B 后清掉并显示 B', async () => {
    const h = memoryHub((sessionId, command) => {
      if (sessionId === 'sess-A') {
        if (command.kind === 'read') return A_START()
        if (command.kind === 'pick' && command.value === 'go') return A_AFTER_GO()
      }
      if (sessionId === 'sess-B' && command.kind === 'read') return B_VIEW()
      throw new Error(`unexpected ${sessionId} ${JSON.stringify(command)}`)
    })
    const leaveA = h.mount('sess-A')
    const host = await renderSettings(h.hub)
    await click(pickButton(host, 'go'))
    await act(async () => { await tick() })

    expect(shownPick(host)).toContain('当前选路：OpenCode Go')
    expect(visibleText(feedback(host)!)).toContain('已切换当前会话的下次选路为「OpenCode Go」')

    await switchToB(host, leaveA, h)
    expect(shownPick(host)).toContain('当前选路：Ollama Cloud')
    expect(feedback(host), '切到 B 后不保留 A 的切换提示').toBeNull()
    expect(pickButton(host, 'ollama').getAttribute('aria-pressed')).toBe('true')
    expect(pickButtons(host).map(button => button.disabled)).toEqual([false, false, false])
  })
})
