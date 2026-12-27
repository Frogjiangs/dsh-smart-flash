// @vitest-environment jsdom
/** 0.4.10 · 设置页 SettingsInfo 多账号：
 * 1. 同一条 Go 线路两个账号的最紧周期和剩余各不相同，账号名称后要读出各自对应的周期与数值；
 * 2. 同线路一个账号凭据失效（仍带旧读数）时，该账号不能只写剩余百分比而藏掉失效状态，健康兄弟仍显示自己的读数。 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { SettingsInfo } from '../../../subscription/client.tsx'
import { T0, acct, cleanups, defaultPlan, goUsed, makeView, ollamaLeft, plan3, setViewport, statusesOf, tick, visibleText } from './fixture.tsx'
import {served} from './served.ts'

const basePlan = defaultPlan()
/** 同一条 Go 线路有两个账号组，保留默认方案里的 Ollama 线。 */
const PLAN: EndpointPlan = {
  revision: 3,
  groups: [
    { id: 'go-a', route: 'go', label: 'Go 主号', limit: 2 },
    { id: 'go-b', route: 'go', label: 'Go 备用号', limit: 2 },
    ...basePlan.groups.filter(g => g.route === 'ollama'),
  ],
  endpoints: [
    { id: 'go-a-1', label: 'Go 主号', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
    { id: 'go-b-1', label: 'Go 备用号', route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
    ...basePlan.endpoints.filter(e => e.route === 'ollama'),
  ],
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

/** 只挂载 SettingsInfo；假 hub 直接返回内存里的 LiveView，不触碰 Host、网络、账号或会话。 */
async function mountSettings(view: ReturnType<typeof makeView>): Promise<HTMLElement> {
  const host = document.createElement('div')
  container.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const dock = { sessionId: 'sess-settings', open: () => {} }
  const hub = {
    currentDock: () => dock,
    subscribe: () => () => {},
    registerDock: () => () => {},
    call: async () => served(view),
  }
  await act(async () => {
    root.render(<SettingsInfo hub={hub} />)
    await tick()
  })
  return host
}

function fact(host: HTMLElement, name: string): string {
  const row = [...host.querySelectorAll<HTMLElement>('[data-sfl="settings-account"]')]
    .find(li => li.querySelector('.sfl-settings-acct')?.textContent === name)
  if (!row) throw new Error('找不到账号 ' + name)
  return visibleText(row).replace(name, '').replace(/\s+/g, '')
}

describe('SettingsInfo · 多账号设置卡', () => {
  it('同一线路两个账号各在自己的名称后写出不同周期和对应剩余', async () => {
    const v = makeView({
      endpointPlan: PLAN,
      endpoints: statusesOf(PLAN),
      accounts: [
        acct('go', 'go-a', 'Go 主号', goUsed(24, 10, 10)), // 余 76 / 90 / 90%：最紧 5 小时 76%
        acct('go', 'go-b', 'Go 备用号', goUsed(10, 20, 10)), // 余 90 / 80 / 90%：最紧 本周 80%
      ],
    })
    const host = await mountSettings(v)
    const main = fact(host, 'Go 主号')
    const backup = fact(host, 'Go 备用号')

    expect(main, `主号段：${main}`).toMatch(/5小时[^0-9%]*76%/)
    expect(backup, `备用号段：${backup}`).toMatch(/本周[^0-9%]*80%/)
  })

  it('密钥失效时隐藏旧百分比，健康账号仍显示自己的周期读数', async () => {
    const BAD_KEY = '密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
    const badMeter = {
      ...goUsed(37, 15, 5),
      checkedAt: T0 - 180_000,
      eligible: false,
      stale: true,
      reason: '额度读数已过期，派工前会重新查询',
    }
    const v = makeView({
      endpointPlan: PLAN,
      endpoints: statusesOf(PLAN, { 'go-a-1': { state: 'cooldown', checkState: 'fail', reason: BAD_KEY } }),
      accounts: [
        acct('go', 'go-a', 'Go 主号', badMeter, { usable: false }),
        acct('go', 'go-b', 'Go 备用号', goUsed(10, 20, 10)),
      ],
    })
    const host = await mountSettings(v)
    const bad = fact(host, 'Go 主号')
    const ok = fact(host, 'Go 备用号')

    expect(bad, `失效号段：${bad}`).toMatch(/密钥无效|凭据(?:失效|无效)|Key无效|401|已删除/)
    expect(bad, `失效号段：${bad}`).not.toContain('%')
    expect(ok, `健康号段：${ok}`).toMatch(/本周[^0-9%]*80%/)
  })
})

function routeRow(host: HTMLElement, name: string): HTMLElement {
  const row = [...host.querySelectorAll<HTMLElement>('li.sfl-settings-route')]
    .find(li => li.querySelector('b')?.textContent === name)
  if (!row) throw new Error('找不到线路 ' + name)
  return row
}

function routeFact(host: HTMLElement, name: string): string {
  return visibleText(routeRow(host, name)).replace(/\s+/g, '')
}

describe('SettingsInfo · 单账号与金额读数', () => {
  it('单号认证失败与读数过期时各只写诊断，不展示旧 $ 或百分比', async () => {
    const oldGo = goUsed(24, 10, 10, {
      checkedAt: T0 - 180_000,
      eligible: false,
      stale: true,
      reason: '额度读数已过期，派工前会重新查询',
    })
    const oldOllama = {
      ...ollamaLeft(12, 20),
      checkedAt: T0 - 180_000,
      eligible: false,
      stale: true,
      reason: '额度读数已过期，派工前会重新查询',
    }
    const v = makeView({
      endpointPlan: basePlan,
      endpoints: statusesOf(basePlan, {
        'go-1': { state: 'cooldown', checkState: 'fail', reason: 'HTTP_401' },
      }),
      meters: { go: oldGo, ollama: oldOllama },
      accounts: [
        acct('go', 'go-main', 'Go 单号', oldGo, { usable: false }),
        acct('ollama', 'ollama-main', 'Ollama 单号', oldOllama, { usable: false }),
      ],
    })
    const host = await mountSettings(v)
    const go = routeFact(host, 'OpenCode Go')
    const ollama = routeFact(host, 'Ollama Cloud')

    expect(go, `Go 线：${go}`).toContain('密钥无效')
    expect(go, `Go 线：${go}`).not.toMatch(/[%$]/)
    expect(ollama, `Ollama 线：${ollama}`).toContain('待更新')
    expect(ollama, `Ollama 线：${ollama}`).not.toMatch(/[%$]/)
  })

  it('单号健康仍显示百分比，读数齐全的真实用尽仍显示 0%', async () => {
    const healthyGo = goUsed(25, 10, 10)
    const spentOllama = ollamaLeft(0, 20)
    const v = makeView({
      endpointPlan: basePlan,
      meters: { go: healthyGo, ollama: spentOllama },
      accounts: [
        acct('go', 'go-main', 'Go 健康号', healthyGo),
        acct('ollama', 'ollama-main', 'Ollama 用完号', spentOllama, { usable: false }),
      ],
    })
    const host = await mountSettings(v)
    const go = routeFact(host, 'OpenCode Go')
    const ollama = routeFact(host, 'Ollama Cloud')

    expect(go, `Go 线：${go}`).toContain('可用')
    expect(go, `Go 线：${go}`).toMatch(/5小时[^0-9%]*75%/)
    expect(ollama, `Ollama 线：${ollama}`).toContain('额度用完')
    expect(ollama, `Ollama 线：${ollama}`).toContain('0%')
  })

  it('两个 Ollama 号：无分母号只读金额不造百分比，另一个过期只写待刷新', async () => {
    const plan = plan3()
    const noDenominator = { eligible: true, checkedAt: T0 - 5_000, includedUsd: 18.5 }
    const expired = {
      ...ollamaLeft(12, 20),
      checkedAt: T0 - 180_000,
      eligible: false,
      stale: true,
      reason: '额度读数已过期，派工前会重新查询',
    }
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      accounts: [
        acct('ollama', 'ol-1', 'Ollama 1', noDenominator),
        acct('ollama', 'ol-2', 'Ollama 2', expired, { usable: false }),
      ],
    })
    const host = await mountSettings(v)
    const ollama = routeRow(host, 'Ollama Cloud')
    const amountOnly = fact(ollama, 'Ollama 1')
    const stale = fact(ollama, 'Ollama 2')

    expect(amountOnly, `Ollama 1：${amountOnly}`).toContain('$18.50')
    expect(amountOnly, `Ollama 1：${amountOnly}`).not.toContain('%')
    expect(amountOnly, `Ollama 1：${amountOnly}`).not.toMatch(/\/\s*\$/)
    expect(stale, `Ollama 2：${stale}`).toContain('待更新')
    expect(stale, `Ollama 2：${stale}`).not.toMatch(/[%$]/)
  })
})
