// @vitest-environment jsdom
/** AddAccountDialog & SettingsInfo UX 回归：输入错误态、状态条语义分级、未接入按钮主次、选路分段条与单号故障下一步提示。 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client-settings.tsx'
import { GO_CHAT } from '../../../subscription/native.mjs'
import { T0, cleanups, click, defaultPlan, goUsed, makeView, ollamaLeft, setViewport, statusesOf, tick, visibleText } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const KEY = 'sk-' + 'test-ui-accounts-0001'
const MISSING = { eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' } as never
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await tick() }) }

function fakeAccountsApi(over: {
  providers?: Record<string, unknown>
  bind?: () => unknown
} = {}): AccountsApi {
  let revision = 1
  const providers = structuredClone(over.providers ?? {}) as Record<string, unknown>
  return {
    remotes: {
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(providers) } }] } }),
        mutate: async (_ns, ops) => {
          for (const op of ops as { op: string; path: string[]; value?: unknown }[]) {
            if (op.op === 'set') providers[op.path[1]!] = op.value
            else delete providers[op.path[1]!]
          }
          revision++
          return { ok: true, value: {} }
        },
      },
      credentials: { set: async () => ({ ok: true, value: null }) },
      llm: {
        listConfigurableProviders: async () => ({
          ok: true,
          value: [
            { provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai' },
            ...Object.keys(providers).filter(p => p !== 'opencode-go').map(p => ({ provider: p, displayName: p, settingsNs: 'llm-pi-ai' })),
          ],
        }),
      },
    },
    host: async cmd => {
      const c = cmd as { kind: string }
      if (c.kind === 'accountCatalog') return { models: [{ id: 'deepseek-v4.1-flash', api: 'openai-completions', baseURL: GO_CHAT }] }
      return over.bind ? over.bind() : { endpointId: 'go-1', verified: true }
    },
  }
}

let host: HTMLDivElement, root: Root
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('AddAccountDialog · 错误态聚焦、结果状态条分级与窄窗样式契约', () => {
  it('空密钥提交标红输入框与 bad 状态条，重贴 401 拒绝后切换重贴占位符，通过后切为 ok 状态条', async () => {
    const replies = [{ endpointId: 'go-1', verified: false, reason: 'SERVICE_HTTP_401' }, { endpointId: 'go-1', verified: true }]
    const api = fakeAccountsApi({ bind: () => replies.shift() })
    await act(async () => { root.render(<AccountDialogHost api={api} subscriptions />) })
    await act(async () => { expect(openAddAccount('opencode-go')).toBe(true) })
    await settle()

    const dlg = () => document.querySelector<HTMLElement>('[data-sfl="add-account-dialog"]')!
    const keyBox = () => dlg().querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
    const status = () => dlg().querySelector<HTMLElement>('[data-sfl="acc-status"]')!

    await click(dlg().querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!)
    await settle()
    expect(keyBox().getAttribute('aria-invalid')).toBe('true')
    expect(status().getAttribute('data-tone')).toBe('bad')

    await act(async () => {
      keyBox().value = 'sk-wrong-key-0001'
      keyBox().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(dlg().querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!)
    await settle()
    expect(keyBox().getAttribute('aria-invalid')).toBe('true')
    expect(keyBox().placeholder).toBe('重新粘贴正确的密钥')
    expect(status().getAttribute('data-tone')).toBe('bad')
    expect(dlg().querySelector('[data-sfl="acc-discard"]')).not.toBeNull()

    await act(async () => { keyBox().value = KEY })
    await click(dlg().querySelector<HTMLButtonElement>('[data-sfl="acc-retry-key"]')!)
    await settle()
    expect(keyBox().getAttribute('aria-invalid')).toBeNull()
    expect(status().getAttribute('data-tone')).toBe('ok')
  })

  it('第二账号重名标红名称框；断网/额度未知和额度用完的完成态标 warn 状态条，订阅被拒（402/403）标 bad', async () => {
    for (const reply of [
      { endpointId: 'go-2', verified: false, reason: 'fetch failed' },
      { endpointId: 'go-2', verified: true, reason: 'QUOTA_LOW' },
      { endpointId: 'go-2', verified: false, reason: 'SERVICE_HTTP_402', tone: 'bad' },
      { endpointId: 'go-2', verified: false, reason: 'SERVICE_HTTP_403', tone: 'bad' },
    ] as { endpointId: string; verified: boolean; reason: string; tone?: string }[]) {
      const api = fakeAccountsApi({
        providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } },
        bind: () => reply,
      })
      await act(async () => { root.render(<AccountDialogHost api={api} subscriptions />) })
      await act(async () => { expect(openAddAccount('opencode-go')).toBe(true) })
      await settle()

      const dlg = document.querySelector<HTMLElement>('[data-sfl="add-account-dialog"]')!
      const nameBox = dlg.querySelector<HTMLInputElement>('[data-sfl="acc-name"]')!
      const setName = async (v: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameBox, v)
          nameBox.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await settle()
      }
      await setName('OpenCode Go')
      expect(nameBox.getAttribute('aria-invalid')).toBe('true')
      await setName('OpenCode Go 2')
      expect(nameBox.getAttribute('aria-invalid')).toBeNull()

      await act(async () => { dlg.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!.value = KEY })
      await click(dlg.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!)
      await settle()
      expect(dlg.querySelector('[data-sfl="acc-status"]')?.getAttribute('data-tone')).toBe(reply.tone ?? 'warn')

      act(() => root.unmount())
      root = createRoot(host)
    }
  })

  it('client.css 声明了撤销按钮语义色、360px 三按钮主动作独占整行与状态条分级规则', () => {
    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
    expect(css).toContain('.sfl-acc-btn[data-sfl="acc-discard"]:not(:disabled)')
    expect(css).toContain('.sfl-acc-foot:has([data-sfl="acc-discard"])>.sfl-acc-primary{flex:1 0 100%}')
    // 弹窗里的结果、本会话的提示、排队说明是同一种提示条，只写一处。
    expect(css).toContain('.sfl :is(.sfl-fact-hint,.sfl-acc-status,[data-sfl="waiting"]),.sfl-pending-notice{')
  })
})

describe('SettingsInfo · 按钮主次、选路分段条与单号故障下一步', () => {
  async function mountSettings(view: ReturnType<typeof makeView>, hasDock = true) {
    const dock = hasDock ? { sessionId: 'sess-s', open: vi.fn() } : undefined
    const hub: SettingsHub = {
      currentDock: () => dock,
      subscribe: () => () => {},
      registerDock: () => () => {},
      call: async () => served(view),
    }
    await act(async () => {
      root.render(<SettingsInfo hub={hub} />)
      await tick()
    })
    await settle()
    return host
  }

  it('未接入任何订阅时，「加账号」是唯一主按钮，「打开线路面板」降为次按钮，并给出一步引导', async () => {
    const view = makeView({ meters: { go: MISSING, ollama: MISSING } })
    await mountSettings(view, true)
    const addBtn = host.querySelector<HTMLButtonElement>('[data-sfl="settings-add-account"]')!
    const panelBtn = host.querySelector<HTMLButtonElement>('[data-sfl="settings-open-panel"]')!
    expect(addBtn.classList.contains('sfl-btn-primary')).toBe(true)
    expect(panelBtn.classList.contains('sfl-btn-primary')).toBe(false)
    expect(host.querySelector('[data-sfl="settings-empty-hint"]')?.textContent).toContain('加账号')
  })

  it('无活跃会话且未接入时默认折叠冷启动空配置，点击「管理线路和账号」可展开', async () => {
    const view = makeView({ meters: { go: MISSING, ollama: MISSING } })
    await mountSettings(view, false)
    expect(host.querySelector('[data-sfl="settings-add-account"]')?.classList.contains('sfl-btn-primary')).toBe(true)
    expect(host.querySelector('[data-sfl="settings-cold-manage"]')).toBeNull()
    await click(host.querySelector<HTMLButtonElement>('[data-sfl="settings-open-endpoints"]')!)
    expect(host.querySelector('[data-sfl="settings-cold-manage"]')).not.toBeNull()
  })

  it('已接入时「本会话选路」位于分段条且不误挂主按钮类；单号密钥无效/待更新附带不含 %/$ 的下一步指引', async () => {
    const basePlan = defaultPlan()
    const staleGo = goUsed(24, 10, 10, { checkedAt: T0 - 180_000, eligible: false, stale: true })
    const badOllama = { ...ollamaLeft(12, 20), checkedAt: T0 - 180_000, eligible: false, stale: true }
    const view = makeView({
      endpointPlan: basePlan,
      endpoints: statusesOf(basePlan, { 'ollama-1': { state: 'cooldown', checkState: 'fail', reason: 'HTTP_401' } }),
      meters: { go: staleGo, ollama: badOllama },
      accounts: [
        { route: 'go', group: 'go-main', label: 'Go 单号', meter: staleGo, limit: 2, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama 单号', meter: badOllama, limit: 3, limitSource: 'default', inFlight: 0, usable: false },
      ],
    })
    await mountSettings(view, true)

    expect(host.querySelector('[data-sfl="settings-open-panel"]')?.classList.contains('sfl-btn-primary')).toBe(true)
    const seg = host.querySelector('.sfl-settings-seg')!
    expect(seg).not.toBeNull()
    const pickBtns = [...seg.querySelectorAll<HTMLButtonElement>('[data-sfl="settings-pick-btn"]')]
    expect(pickBtns.length).toBeGreaterThanOrEqual(3)
    expect(pickBtns.every(b => !b.classList.contains('sfl-btn-primary'))).toBe(true)

    const rows = [...host.querySelectorAll<HTMLElement>('li.sfl-settings-route')]
    const goRow = rows.find(r => r.querySelector('b')?.textContent === 'OpenCode Go')!
    const olRow = rows.find(r => r.querySelector('b')?.textContent === 'Ollama Cloud')!
    expect(visibleText(goRow)).toContain('刷新用量')
    expect(visibleText(goRow)).not.toMatch(/[%$]/)
    expect(visibleText(olRow)).toContain('设置 → 模型')
    expect(visibleText(olRow)).not.toMatch(/[%$]/)
  })
})
