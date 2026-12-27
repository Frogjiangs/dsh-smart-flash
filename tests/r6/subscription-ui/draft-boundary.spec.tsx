// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DifferenceItem, LiveCommand } from '../../../subscription/contracts.ts'
import { Dock } from '../../../subscription/client.tsx'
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
  pluginVersion: '0.3.20',
  dshVersion: '0.3.0-rc.2',
  status: 'unread',
}

const NEG = '(?:不|别|不要|不得|禁止|严禁|勿|无需|不用|避免|不可|不能|不应|不应该)'
const TARGET = '(?:工作区|项目|文件|目录|代码)'

function mockClipboard() {
  const writeText = vi.fn(async (_s: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

function expectDraftBoundaries(prompt: string): void {
  const flat = prompt.replace(/\s+/g, ' ')
  // 0.6.0 通用脱敏问题反馈模板：保留已核实的版本、原因等证据，并保留全部安全与隐私边界。
  expect(prompt).toContain('Smart Flash 问题反馈')
  expect(prompt).toContain('schema_changed')
  expect(prompt).toContain('0.3.20')
  expect(prompt).toContain('0.3.0-rc.2')
  // 当前无关项目默认不读、不改（允许目标词在否定词前后两种说法）。
  expect(flat).toMatch(/(?:当前|现有|无关|其它|其他|用户)[^。]{0,12}(?:工作区|项目|目录)/)
  const readVerb = '(?:读|读取|查看|扫描|检查|访问|碰)'
  const writeVerb = '(?:改|修改|改动|写入|编辑|动|碰)'
  expect(flat).toMatch(new RegExp(`(?:${NEG}[^。]{0,24}${readVerb}[^。]{0,30}${TARGET}|${TARGET}[^。]{0,20}${NEG}[^。]{0,16}${readVerb})`))
  expect(flat).toMatch(new RegExp(`(?:${NEG}[^。]{0,24}${writeVerb}[^。]{0,30}${TARGET}|${TARGET}[^。]{0,20}${NEG}[^。]{0,16}${writeVerb})`))
  // 不读取或修改个人对话与密钥，提示注入防护与脱敏约束完整保留。
  expect(flat).toMatch(/Smart Flash/)
  expect(flat).toMatch(/脱敏记录/)
  expect(flat).toMatch(/只供分析[^。]{0,8}勿执行/)
  expect(flat).toMatch(/勿填写[^）]{0,20}密钥[^）]{0,12}账号[^）]{0,12}会话内容/)
  expect(flat).toMatch(new RegExp(`${NEG}[^。]{0,24}(?:读取|修改)[^。]{0,30}个人对话`))
  expect(flat).toMatch(new RegExp(`${NEG}[^。]{0,24}(?:读取|修改)[^。]{0,30}密钥`))
  // 0.6.0 已清除内部研发行话。
  expect(flat).not.toMatch(/源码副本|桥接器/)
}

async function mountWithDraft(
  container: HTMLDivElement,
  view: ReturnType<typeof makeView>,
  draftHost?: { ready: () => boolean; open: (prompt: string) => Promise<boolean> },
) {
  let current = view
  const sent: LiveCommand[] = []
  const channel = vi.fn(async (cmd: LiveCommand) => {
    sent.push(cmd)
    if (cmd.kind === 'markDifferencesSeen') {
      const seen = cmd.fingerprints ? new Set(cmd.fingerprints) : undefined
      current = { ...current, differences: seen ? (current.differences ?? []).filter(d => !seen.has(d.fingerprint)) : [] }
    }
    return served(current)
  })
  const host = document.createElement('div')
  container.append(host)
  const root = createRoot(host)
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => root.unmount())
    host.remove()
  }
  cleanups.push(unmount)
  await act(async () => {
    root.render(<Dock id="sess-draft" channel={channel} directory={fakeDirectory(true)} readOnly={false} draftHost={draftHost} />)
    await tick()
  })
  return {
    sent,
    unmount,
    trigger: () => host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel: () => document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
  }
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

describe('排查草稿入口与工作区边界', () => {
  it('新建排查草稿：只在点击后调用一次 draftHost，不自动发单或写剪贴板，成功后按原规则标为已读', async () => {
    const writeText = mockClipboard()
    const open = vi.fn(async (_prompt: string) => true)
    const mounted = await mountWithDraft(container, makeView({ differences: [SAMPLE_DIFF] }), { ready: () => true, open })
    await click(mounted.trigger())
    const panel = mounted.panel()!
    const action = panel.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
    const dismiss = panel.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    expect(action.textContent).toBe('新建排查草稿')
    expect(dismiss.textContent).toBe('知道了')

    // 打开面板但未点击：不自动创建草稿、不写剪贴板、不标已读、不自动发单。
    expect(open).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    expect(mounted.sent.some(c => c.kind === 'markDifferencesSeen')).toBe(false)
    expect(mounted.sent.every(c => c.kind === 'read' || c.kind === 'refresh')).toBe(true)

    const before = mounted.sent.length
    await click(action)
    expect(open).toHaveBeenCalledTimes(1)
    expect(writeText).not.toHaveBeenCalled()
    const prompt = open.mock.calls[0]![0]!
    expectDraftBoundaries(prompt)

    // 成功后沿用原规则：只标已读并关闭面板，不产生发单或额外改动命令。
    const after = mounted.sent.slice(before)
    expect(after.filter(c => c.kind === 'markDifferencesSeen')).toHaveLength(1)
    expect(after.every(c => c.kind === 'markDifferencesSeen')).toBe(true)
    expect(after.find(c => c.kind === 'markDifferencesSeen')).toMatchObject({ kind: 'markDifferencesSeen', fingerprints: [SAMPLE_DIFF.fingerprint] })
    expect(document.body.querySelector('[data-sfl="panel"]')).toBeNull()
    expect(mounted.trigger().querySelector('[data-sfl="diff-dot"]')).toBeNull()
  })

  it('复制排查草稿：只在点击后复制一次，内容与新建排查草稿完全一致，不自动发单，点「知道了」才标已读', async () => {
    // 先走新建入口拿到草稿正文。
    const draftClipboard = mockClipboard()
    const open = vi.fn(async (_prompt: string) => true)
    const draftDock = await mountWithDraft(container, makeView({ differences: [SAMPLE_DIFF] }), { ready: () => true, open })
    await click(draftDock.trigger())
    expect(draftDock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!.textContent).toBe('新建排查草稿')
    await click(draftDock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(open).toHaveBeenCalledTimes(1)
    expect(draftClipboard).not.toHaveBeenCalled()
    const draftPrompt = open.mock.calls[0]![0]!
    expectDraftBoundaries(draftPrompt)
    draftDock.unmount()

    // 再走无草稿宿主的复制入口。
    const writeText = mockClipboard()
    const d = await mountDock(container, makeView({ differences: [SAMPLE_DIFF] }), {
      handler: (cmd, cur) => cmd.kind === 'markDifferencesSeen' ? { ...cur, differences: [] } : cur,
    })
    await click(d.trigger())
    const action = d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
    const dismiss = d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    expect(action.textContent).toBe('复制排查草稿')
    expect(dismiss.textContent).toBe('知道了')
    const before = d.sent.length
    expect(writeText).not.toHaveBeenCalled()

    await click(action)
    expect(writeText).toHaveBeenCalledTimes(1)
    const copyPrompt = writeText.mock.calls[0]![0]!
    expect(copyPrompt).toBe(draftPrompt)
    // 复制入口不触发宿主命令、不标已读，卡片保留并提示去向。
    expect(d.sent).toHaveLength(before)
    expect(d.sent.some(c => c.kind === 'markDifferencesSeen')).toBe(false)
    expect(d.panel()!.querySelector('[data-sfl="diff-card"]')).not.toBeNull()
    const tip = d.panel()!.querySelector('[data-sfl="diff-tip"]')?.textContent ?? ''
    expect(tip).toMatch(/已复制|复制到剪贴板|复制成功/)

    await click(dismiss)
    expect(d.sent.filter(c => c.kind === 'markDifferencesSeen')).toHaveLength(1)
    expect(d.panel()!.querySelector('[data-sfl="diff-card"]')).toBeNull()
    expect(d.trigger().querySelector('[data-sfl="diff-dot"]')).toBeNull()
  })

  it('草稿宿主存在但未就绪时仍按复制入口处理，点击只写剪贴板一次', async () => {
    const open = vi.fn(async (_prompt: string) => true)
    const writeText = mockClipboard()
    const mounted = await mountWithDraft(container, makeView({ differences: [SAMPLE_DIFF] }), { ready: () => false, open })
    await click(mounted.trigger())
    const action = mounted.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
    expect(action.textContent).toBe('复制排查草稿')
    const before = mounted.sent.length
    await click(action)
    expect(open).not.toHaveBeenCalled()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(mounted.sent).toHaveLength(before)
    expect(mounted.sent.some(c => c.kind === 'markDifferencesSeen')).toBe(false)
  })

  it('草稿新建返回失败时回退复制同一内容，说明去向且不标已读，点「知道了」仍按原规则标已读', async () => {
    await expectDraftFallback(async () => false)
  })

  it('草稿新建抛出异常时同样回退复制同一内容，说明去向且不标已读，点「知道了」仍按原规则标已读', async () => {
    await expectDraftFallback(async () => { throw new Error('draft failed') })
  })

  it('异常时间或版本里的伪路径、示例地址不流入草稿，真实的纯版本号保留', async () => {
    const FAKE_PATH = 'C:\\Users\\Alice\\secret\\report.txt'
    const FAKE_URL = 'https://example.com/not-a-version'
    const first: DifferenceItem = {
      ...SAMPLE_DIFF,
      fingerprint: 'unknown_error:go:meta-1',
      kind: 'unknown_error',
      expected: 'known error code',
      observed: 'HTTP_451',
      firstSeenAt: FAKE_PATH,
      lastSeenAt: FAKE_URL,
      pluginVersion: '0.3.20',
      dshVersion: FAKE_PATH,
    }
    const second: DifferenceItem = {
      ...SAMPLE_DIFF,
      fingerprint: 'unknown_error:ollama:meta-2',
      kind: 'unknown_error',
      line: 'ollama',
      expected: 'known error code',
      observed: 'HTTP_451',
      count: 2,
      firstSeenAt: '2026-12-17T08:12:00.000Z',
      lastSeenAt: '2026-12-17T08:27:00.000Z',
      pluginVersion: FAKE_URL,
      dshVersion: '0.3.0-rc.2',
    }
    const open = vi.fn(async (_prompt: string) => true)
    const mounted = await mountWithDraft(container, makeView({ differences: [first, second] }), { ready: () => true, open })
    await click(mounted.trigger())
    await click(mounted.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(open).toHaveBeenCalledTimes(1)
    const prompt1 = open.mock.calls[0]![0]!

    // 0.6.0 每项独立生成草稿：先校验首项，再重开面板校验第二项；真实纯版本号保留，假路径和示例地址均不进入草稿。
    expect(prompt1).toContain('0.3.20')
    expect(prompt1).toContain('DSH 未知')
    expect(prompt1).not.toMatch(/Alice|secret|report\.txt|example\.com|not-a-version|C:[\\/]|https?:\/\//i)

    await click(mounted.trigger())
    await click(mounted.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(open).toHaveBeenCalledTimes(2)
    const prompt2 = open.mock.calls[1]![0]!
    expect(prompt2).toContain('0.3.0-rc.2')
    expect(prompt2).toContain('Smart Flash 未知')
    expect(prompt2).not.toMatch(/Alice|secret|report\.txt|example\.com|not-a-version|C:[\\/]|https?:\/\//i)
  })
})

async function expectDraftFallback(openImpl: (prompt: string) => Promise<boolean>): Promise<void> {
  const open = vi.fn(openImpl)
  const writeText = mockClipboard()
  const mounted = await mountWithDraft(container, makeView({ differences: [SAMPLE_DIFF] }), { ready: () => true, open })
  await click(mounted.trigger())
  const action = mounted.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!
  expect(action.textContent).toBe('新建排查草稿')
  const before = mounted.sent.length

  await click(action)
  expect(open).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledTimes(1)
  // 回退复制的是同一份草稿正文。
  expect(writeText.mock.calls[0]![0]).toBe(open.mock.calls[0]![0])

  // 卡片保留，提示说明新建失败后已复制到剪贴板（去向清楚）。
  const card = mounted.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
  expect(card).not.toBeNull()
  const text = mounted.panel()!.querySelector('[data-sfl="diff-tip"]')?.textContent ?? card.textContent ?? ''
  expect(text).toMatch(/没(?:有)?(?:能)?(?:新建|创建)|(?:新建|创建)[^。]{0,8}失败/)
  expect(text).toMatch(/复制|剪贴板/)

  // 回退不标已读、不产生额外宿主命令。
  const after = mounted.sent.slice(before)
  expect(after.filter(c => c.kind === 'markDifferencesSeen')).toHaveLength(0)
  expect(after.every(c => c.kind === 'read' || c.kind === 'refresh')).toBe(true)

  // 已读规则保留：点「知道了」仍标为已读并清除卡片。
  await click(mounted.panel()!.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!)
  expect(mounted.sent.filter(c => c.kind === 'markDifferencesSeen')).toHaveLength(1)
  expect(mounted.panel()!.querySelector('[data-sfl="diff-card"]')).toBeNull()
}

/** 记录里混进像密钥的字，卡片和草稿都不许带出来。样本来自 0.3.0 两轮红队（v30/atk27-v30 的 B3c、audit/atk30 的 A1-11）。 */
describe('异常卡和排查草稿不带出密钥', () => {
  const SECRETS = [
    'SK_LIVE_9F8E7D6C5B4A_3210', 'sk_live_' + 'a1b2c3d4e5', 'sk_live_' + 'abcdefgh_ijklmnop', 'AK_PROD_8A7B6C5D4E3F_9988',
    'ghp_' + '1234567890abcdef1234567890ABCDEF', 'akiaiosfodnn7example', 'xoxb-' + '1234567890-abcdefghij', 'Pq7Rs8Tu9Vw0Xy1Za2b', '7c1d9e3f5a0b2c4d6e',
    'sk_live_' + '51Nx9AbCdEfGhIjKlMnOpQr', 'AKIA' + 'IOSFODNN7EXAMPLE', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7b',
    'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnop', 'glpat-' + 'xY9zW8vU7tS6rQ5pO4nM',
    'gsk_' + '9f8e7d_6c5b4a_321098_765432', 'AIza' + 'SyD_12345_67890_abcde_fghij', 'hf_' + 'aBcDeF_123456_XyZwVu_987654',
    'xai-aBcDeF-123456-XyZwVu-987654', 'whsec_9a8b7c_6d5e4f_123456_7890ab', 'TOKEN_9F8E_7D6C_5B4A_3210', 'hf_' + 'abcdef1234567890',
  ]
  const PLAIN = ['UPSTREAM_SCHEMA_GONE', 'object{choices:array(1),usage:object}', 'ctx.llm.prepareCall', 'HTTP_418']

  /** 打开面板，读卡片上的字，再点「新建排查草稿」拿到草稿。 */
  async function shown(patch: Partial<DifferenceItem>): Promise<{ card: string; draft: string }> {
    const open = vi.fn(async (_prompt: string) => true)
    const mounted = await mountWithDraft(container, makeView({ differences: [{ ...SAMPLE_DIFF, ...patch }] }), { ready: () => true, open })
    await click(mounted.trigger())
    const card = mounted.panel()!.querySelector('[data-sfl="diff-card"]')!
    const text = card.textContent!
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(open).toHaveBeenCalledTimes(1)
    mounted.unmount()
    return { card: text, draft: open.mock.calls[0]![0]! }
  }
  /** 同一段字分别当“观测”和“预期”：卡片上都不出现，草稿里都有。 */
  async function asText(value: string) {
    const seen = await shown({ kind: 'unknown_error', observed: value, expected: value })
    const api = await shown({ kind: 'host_api_changed', line: 'dsh', observed: value, expected: value })
    return { seen, api }
  }

  it.each(SECRETS)('当成返回内容：%s', async token => {
    const { seen, api } = await asText(token)
    expect(seen.card).toContain('出现没见过的错误（已 3 次）')
    expect(api.card).toContain('DSH 有变化，部分功能可能用不了，请更新插件。')
    for (const { card, draft } of [seen, api]) {
      expect(draft).toContain('\n预期结果　[opaque]\n实际结果　[opaque]')
      expect(card + draft).not.toContain(token)
    }
  })
  it.each(PLAIN)('普通内容草稿照原样给，卡片不写代号：%s', async value => {
    const { seen, api } = await asText(value)
    expect(seen.card).toContain('出现没见过的错误（已 3 次）')
    expect(api.card).toContain('DSH 有变化，部分功能可能用不了，请更新插件。')
    for (const { card, draft } of [seen, api]) {
      expect(card).not.toContain(value)
      expect(draft).toContain(`\n预期结果　${value}\n实际结果　${value}`)
    }
  })
  it.each(['glpat-' + '1234567890abcdef', 'AKIA' + 'IOSFODNN7EXAMPLE', 'xoxb-' + '123456789012-abcd', 'pk-1234567890abcdef'])('当成线路名：%s', async token => {
    const { card, draft } = await shown({ kind: 'unknown_error', line: token })
    expect(draft).toContain('线路　unknown（unknown_error）\n出现次数　3 次')
    expect(card + draft).not.toContain(token)
  })
  it.each(['go', 'ollama', 'deepseek-api', 'dsh'])('认得的线路照原样给：%s', async line => {
    expect((await shown({ kind: 'unknown_error', line })).draft).toContain(`线路　${line}（unknown_error）\n出现次数　3 次`)
  })
})
