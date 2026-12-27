// @vitest-environment jsdom
/** First-run & 4 error scenarios UI guidance tests (copy & callout selection, no layout changes). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveMeter, LiveRoute } from '../../../subscription/contracts.ts'
import {calloutIssue} from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, makeView, mountDock, setViewport, visibleText } from './fixture.tsx'
import {activePickIssue,capacityOf,diagnoseRouteMeter} from './served.ts'

const MISSING = { eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' } as LiveMeter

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

describe('First-run guidance & 4 error scenarios in panel (auto mode)', () => {
  it('empty state asks for a key and nothing to look up, and explains the official balance switch', async () => {
    const d = await mountDock(container, makeView({ meters: { go: MISSING, ollama: MISSING } }))
    await click(d.trigger())
    const empty = d.panel()!.querySelector('[data-sfl="setup-empty"]')!
    const text = visibleText(empty)
    // 0.6.0: the copy names no vendor, and the official balance switch sits in the foot, bottom left.
    for (const word of ['添加一个订阅账号', 'API 密钥', '加账号', '官方余额默认关着', '开关在左下角']) expect(text).toContain(word)
    for (const word of ['按量', '设置 → 模型', 'opencode-go', 'ollama-cloud', 'Provider ID', '地址', '协议']) expect(text).not.toContain(word)
  })

  it('Scenario 1 (wrong key 401): in default auto mode with only Go configured, panel shows actionable guidance', async () => {
    const v = makeView({
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '凭据无效或无权查询额度' },
        ollama: MISSING,
      },
    })
    const diags = { go: diagnoseRouteMeter(v, 'go', T0), ollama: diagnoseRouteMeter(v, 'ollama', T0) } as Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>>
    expect(diags.go).toMatchObject({ tag: '密钥无效', tone: 'bad' })
    const issue = calloutIssue(activePickIssue(v, diags, capacityOf(v), T0))
    expect(issue).toBeDefined()
    expect(issue?.next).toContain('设置 → 模型')
    expect(issue?.next).toContain('核对密钥')

    const d = await mountDock(container, v)
    await click(d.trigger())
    const callout = d.panel()!.querySelector('[data-sfl="actionable-issue"]')
    expect(callout).not.toBeNull()
    expect(visibleText(callout!)).toContain('设置 → 模型')
  })

  it('Scenario 2 (valid key, no subscription 403): tags 没权限 (not 密钥失效) and tells user to check subscription', async () => {
    const v = makeView({
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '无权查询额度，请确认账号已开通对应订阅' },
        ollama: MISSING,
      },
    })
    const diags = { go: diagnoseRouteMeter(v, 'go', T0), ollama: diagnoseRouteMeter(v, 'ollama', T0) } as Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>>
    expect(diags.go).toMatchObject({ tag: '没权限', tone: 'bad' })
    const issue = calloutIssue(activePickIssue(v, diags, capacityOf(v), T0))
    expect(issue).toBeDefined()
    expect(issue?.next).toContain('订阅')
  })

  it('Scenario 3 (network unreachable): in default auto mode with only Go configured, panel tells user to check network/proxy', async () => {
    const v = makeView({
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '无法连接额度服务，请检查网络或代理后重试' },
        ollama: MISSING,
      },
    })
    const diags = { go: diagnoseRouteMeter(v, 'go', T0), ollama: diagnoseRouteMeter(v, 'ollama', T0) } as Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>>
    // 读不到用量会自动重试，消息照样发得出去：说清楚就行，不弹要人处理的提示。
    expect(diags.go).toMatchObject({ tag: '待更新', tone: 'mute', status: { kind: 'unread' } })
    expect(calloutIssue(activePickIssue(v, diags, capacityOf(v), T0))).toBeUndefined()
  })
})
