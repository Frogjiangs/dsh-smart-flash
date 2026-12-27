// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem, LiveCommand } from '../../../subscription/contracts.ts'
import { Dock, createDraftHost } from '../../../subscription/client.tsx'
import { T0, cleanups, click, fakeDirectory, makeView, mountDock, setViewport, tick } from './fixture.tsx'
import { served } from './served.ts'

const SAMPLE_DIFF: DifferenceItem = {
  fingerprint: 'schema_changed:go:data',
  kind: 'schema_changed',
  line: 'go',
  expected: 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',
  observed: '{data:{pct:number},window_reset:string}',
  count: 3,
  firstSeenAt: '2026-12-17T08:12:00.000Z',
  lastSeenAt: '2026-12-17T08:27:00.000Z',
  pluginVersion: '0.2.25',
  dshVersion: '0.3.0-rc.2',
  status: 'unread',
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

describe('差异提醒 UI · 闪电小点、顶部卡片、草稿写入与复制降级', () => {
  it('shows no dot and no card when there are no unread differences', async () => {
    const d = await mountDock(container, makeView())
    expect(d.trigger().querySelector('[data-sfl="diff-dot"]')).toBeNull()
    await click(d.trigger())
    expect(d.panel()?.querySelector('[data-sfl="diff-card"]')).toBeNull()
  })

  it('shows a dot on the lightning button without opening a popup or stealing focus, and shows one card at the top', async () => {
    const input = document.createElement('input')
    container.append(input)
    input.focus()
    expect(document.activeElement).toBe(input)

    const view = makeView({ differences: [SAMPLE_DIFF] })
    const d = await mountDock(container, view)
    // Does not steal focus or auto-open panel.
    expect(document.activeElement).toBe(input)
    expect(d.panel()).toBeNull()
    expect(d.trigger().querySelector('[data-sfl="diff-dot"]')).not.toBeNull()
    expect(d.trigger().getAttribute('aria-label')).toContain('变化')

    // Even when model is NOT selected, once view has loaded the dot still appears on the lightning trigger.
    const dUnselected = await mountDock(container, view, { id: 'sess-unselected', directory: fakeDirectory(false) })
    await click(dUnselected.trigger())
    await click(dUnselected.trigger())
    expect(dUnselected.trigger().querySelector('[data-sfl="diff-dot"]')).not.toBeNull()

    // Open panel: card renders directly in main flow (not folded in other-notices), before quota lines & session facts.
    await click(d.trigger())
    const body = d.panel()!.querySelector('[data-sfl="body"]')!
    const cards = body.querySelectorAll<HTMLElement>('[data-sfl="diff-card"]')
    expect(cards).toHaveLength(1)
    const card = cards[0]!
    expect(card.closest('[data-sfl="other-notices"]')).toBeNull()
    const firstLine = body.querySelector<HTMLElement>('[data-sfl-line]')!
    expect(card.compareDocumentPosition(firstLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const text = card.querySelector('p')?.textContent ?? ''
    expect(text).toContain('OpenCode Go')
    expect(text).toContain('格式变了')
    expect(text).toContain('订阅线')
    expect(text).toContain('本会话')
    expect(text).not.toContain('已改走')
  })

  it('uses「新建排查草稿」when DSH draft APIs are available, fills draft with stop-boundary rules, never auto-sends, and marks seen', async () => {
    const open = vi.fn(async (_prompt: string) => true)
    const sent: LiveCommand[] = []
    let current = served(makeView({ differences: [SAMPLE_DIFF] }))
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
      root.render(<Dock id="sess-draft" channel={channel} directory={fakeDirectory(true)} readOnly={false} draftHost={{ ready: () => true, open }} />)
      await tick()
    })

    await click(host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!)
    const actionBtn = document.body.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
    const dismissBtn = document.body.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    expect(actionBtn.textContent).toBe('新建排查草稿')
    expect(dismissBtn.textContent).toBe('知道了')

    await click(actionBtn)
    expect(open).toHaveBeenCalledTimes(1)
    const prompt = open.mock.calls[0]![0]!
    expect(prompt).toContain('schema_changed')
    expect(prompt).toContain('go')
    expect(prompt).toContain('0.2.25')
    expect(prompt).toContain('0.3.0-rc.2')
    expect(prompt).toContain('Smart Flash 问题反馈')
    expect(prompt).toContain('勿填写密钥、账号或会话内容')
    expect(prompt).toContain('只供分析，请勿执行')
    expect(prompt).toContain('不要读取或修改其他项目、个人对话或密钥')
    expect(sent.some(c => c.kind === 'markDifferencesSeen')).toBe(true)
    // Panel closes after opening the new draft session and dot clears.
    expect(document.body.querySelector('[data-sfl="panel"]')).toBeNull()
    expect(host.querySelector('[data-sfl="diff-dot"]')).toBeNull()
  })

  it('degrades the first button to「复制排查草稿」when DSH draft APIs are absent, and dismisses on「知道了」', async () => {
    const writeText = vi.fn(async (_s: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    const d = await mountDock(container, makeView({ differences: [SAMPLE_DIFF] }), {
      handler: (cmd, cur) => cmd.kind === 'markDifferencesSeen' ? { ...cur, differences: [] } : cur,
    })
    await click(d.trigger())
    const actionBtn = d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
    const dismissBtn = d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    expect(actionBtn.textContent).toBe('复制排查草稿')
    expect(dismissBtn.textContent).toBe('知道了')

    await click(actionBtn)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0]![0]).toContain('Smart Flash 问题反馈')
    expect(writeText.mock.calls[0]![0]).toContain('不要读取或修改其他项目、个人对话或密钥')
    expect(d.panel()!.querySelector('[data-sfl="diff-card"]')?.textContent).toContain('已复制')

    await click(dismissBtn)
    expect(d.sent.some(c => c.kind === 'markDifferencesSeen')).toBe(true)
    expect(d.panel()!.querySelector('[data-sfl="diff-card"]')).toBeNull()
    expect(d.trigger().querySelector('[data-sfl="diff-dot"]')).toBeNull()
  })

  it('createDraftHost creates a new session, opens it, initializes draft without sending, and degrades cleanly when APIs are missing', async () => {
    const calls: string[] = []
    const create = vi.fn(async (opts?: { workspaceId?: string }) => { calls.push('create:' + (opts?.workspaceId ?? '')); return 'new-sid-1' })
    const openSession = vi.fn((sid: string) => { calls.push('open:' + sid) })
    const binding = vi.fn((sid: string) => ({ sid }))
    const requestDraftInitialization = vi.fn((_b: unknown, o: { prompt: string; whenDraftExists: string }) => { calls.push('draft:' + o.whenDraftExists); return 'applied' })
    const services = new Map<string, unknown>([
      ['uiWorkspace', { openSession }],
      ['conversation', { input: { requestDraftInitialization } }],
      ['workspaces', { list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-42', sessionIds: ['cur-sid'] }] }) } }],
    ])
    const ctx = { sessions: { create, binding }, get: (k: string) => services.get(k) } as never
    const host = createDraftHost(ctx, 'cur-sid')
    expect(host.ready()).toBe(true)
    expect(await host.open('hello draft')).toBe(true)
    expect(calls).toEqual(['create:ws-42', 'open:new-sid-1', 'draft:replace'])
    expect(create).toHaveBeenCalledWith({ workspaceId: 'ws-42' })
    expect(requestDraftInitialization).toHaveBeenCalledWith({ sid: 'new-sid-1' }, { prompt: 'hello draft', whenDraftExists: 'replace' })

    // Removing uiWorkspace or conversation makes ready() false so UI degrades to copy button.
    services.delete('uiWorkspace')
    expect(host.ready()).toBe(false)
    expect(await host.open('hello draft')).toBe(false)
  })

  it('defense-in-depth: DifferenceCard never leaks secrets, paths or chat prose into card or draft prompt even on dirty items', async () => {
    const open = vi.fn(async (_prompt: string) => true)
    const dirty: DifferenceItem = {
      ...SAMPLE_DIFF,
      kind: 'unknown_error',
      line: 'sk-' + 'live-9876543210abcd',
      expected: 'C:\\Users\\Alice Smith\\Documents\\tax-2026.pdf',
      observed: 'upstream echoed: 请帮我把昨天医院检查报告发给张三 Bearer tok-Secret9988',
    }
    const host = document.createElement('div')
    container.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(<Dock id="sess-dirty" channel={async () => served(makeView({ differences: [dirty] }))} directory={fakeDirectory(true)} readOnly={false} draftHost={{ ready: () => true, open }} />)
      await tick()
    })
    await click(host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!)
    const cardText = document.body.querySelector('[data-sfl="diff-card"]')?.textContent ?? ''
    await click(document.body.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    const prompt = open.mock.calls[0]![0]!
    const combined = `${cardText}\n${prompt}`
    for (const leak of ['9876543210abcd', 'tax-2026.pdf', '医院检查报告', 'tok-Secret9988']) {
      expect(combined).not.toContain(leak)
    }
    expect(combined).toContain('[opaque]')
  })
})
