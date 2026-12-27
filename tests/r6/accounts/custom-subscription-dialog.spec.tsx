// @vitest-environment jsdom
/** 0.6.6 · AddAccountDialog 真实自定义订阅商（Command Code / Synthetic）端到端加账号闭环，以及第三方按量商严格不走 bindAccount。 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAccountCommand, type AccountCommand, type DirectoryRow } from '../../../subscription/accounts.ts'
import { createChannelRegistry, type StoredProviderProfile } from '../../../subscription/channels.ts'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { createSubscriptionReader, subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const KEY = 'sk-' + 'test-custom-dlg-01'
const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const SYN_BASE = 'https://api.synthetic.new/openai/v1'
const DEEPINFRA_BASE = 'https://api.deepinfra.com/v1/openai'
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1'
const tick = () => new Promise(r => setTimeout(r, 0))
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await tick() }) }

type Mode = 'ok' | 'offline' | '503' | 'exhausted'

function stubFetch(vendor: 'command-code' | 'synthetic', mode: Mode) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/subscriptions') || url.endsWith('/summary')) {
      if (mode === 'offline') throw new TypeError('fetch failed')
      return Response.json({}, { status: 404 })
    }
    if (mode === 'offline') throw new TypeError('fetch failed')
    if (mode === '503') return new Response('unavailable', { status: 503 })
    if (mode === 'exhausted') {
      return vendor === 'command-code'
        ? Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 0 } })
        : Response.json({ subscription: { limit: 135, requests: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
    }
    return vendor === 'command-code'
      ? Response.json({ credits: { monthlyCredits: 24 }, windowLimits: { fiveHour: { used: 2, cap: 14, exceeded: false, resetAt: 0 } } })
      : Response.json({ subscription: { limit: 135, requests: 10, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
  })
}

function makeDialogHarness(
  initialProviders: Record<string, StoredProviderProfile>,
  rows: DirectoryRow[],
  mode?: { vendor: 'command-code' | 'synthetic'; state: Mode },
) {
  let revision = 1
  const providers: Record<string, StoredProviderProfile> = structuredClone(initialProviders)
  const hostCalls: AccountCommand[] = []
  let plan: EndpointPlan = defaultEndpoints()
  for (const [id, p] of Object.entries(providers)) {
    const reg = createChannelRegistry(() => providers)
    const ch = reg.matchProvider(id, p)
    if (ch?.custom && ch.billing === 'subscription') {
      plan = {
        ...plan,
        groups: [...plan.groups, { id: `${ch.id}-g1`, route: ch.id, label: ch.name, limit: 2 }],
        endpoints: [...plan.endpoints, { id: `${ch.id}-1`, route: ch.id, group: `${ch.id}-g1`, label: ch.name, limit: 2, enabled: true, providerRef: id }],
      }
    }
  }
  const credentials = new Map<string, string>()
  const registry = createChannelRegistry(() => providers, () => plan.endpoints)
  const ctx = { credentials: { resolve: async (ref: string) => ({ value: credentials.get(ref) ?? '' }) }, on: vi.fn() }
  const reader = createSubscriptionReader(ctx, registry)
  if (mode) stubFetch(mode.vendor, mode.state)

  const api: AccountsApi = {
    remotes: {
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(providers) } }] } }),
        mutate: async (_ns, ops) => {
          for (const op of ops as { op: string; path: string[]; value?: StoredProviderProfile }[]) {
            if (op.op === 'set') providers[op.path[1]!] = op.value!
            else delete providers[op.path[1]!]
          }
          revision++
          return { ok: true, value: {} }
        },
      },
      credentials: {
        set: async (ref, value) => { credentials.set(ref, value); return { ok: true, value: null } },
      },
      llm: { listConfigurableProviders: async () => ({ ok: true, value: rows }) },
    },
    host: async command => {
      const cmd = command as AccountCommand
      hostCalls.push(cmd)
      if (cmd.kind === 'accountCatalog') return { models: null, taken: [] }
      return runAccountCommand(cmd, {
        read: () => plan,
        check: ep => {
          const ch = registry.get(ep.route)
          if (ch?.custom && ch.billing !== 'subscription') throw Error('暂不支持第三方按量计费，无法加入选路。')
          const p = providers[ep.providerRef!] as Profile
          subscriptionProfile(ep.route, ep.providerRef!, p, registry)
        },
        save: next => { plan = next },
        verify: ep => {
          const p = providers[ep.providerRef!] as Profile
          const binding = subscriptionProfile(ep.route, ep.providerRef!, p, registry)
          return reader.read(binding, p, new AbortController().signal)
        },
      })
    },
  }
  return { api, providers, hostCalls, getPlan: () => plan }
}

let root: Root, hostEl: HTMLDivElement
beforeEach(() => { hostEl = document.createElement('div'); document.body.append(hostEl); root = createRoot(hostEl) })
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('AddAccountDialog · Command Code / Synthetic 原生识别与 bindAccount', () => {
  it.each([
    { vendor: 'command-code' as const, providerId: 'command-code', displayName: 'Command Code', baseURL: CC_BASE, modelId: 'deepseek/deepseek-v4.1-flash', state: 'ok' as const, expectedStatus: '已加上「Command Code 2」。密钥已通过检查，可以用了。' },
    { vendor: 'command-code' as const, providerId: 'cc-work', displayName: 'Command Code Work', baseURL: CC_BASE, modelId: 'deepseek/deepseek-v4.1-flash', state: 'offline' as const, expectedStatus: '「Command Code Work 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。' },
    { vendor: 'synthetic' as const, providerId: 'synthetic', displayName: 'Synthetic', baseURL: SYN_BASE, modelId: 'hf:deepseek-ai/DeepSeek-V4.1-Flash', state: '503' as const, expectedStatus: '「Synthetic 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。' },
    { vendor: 'synthetic' as const, providerId: 'synthetic', displayName: 'Synthetic', baseURL: SYN_BASE, modelId: 'hf:deepseek-ai/DeepSeek-V4.1-Flash', state: 'exhausted' as const, expectedStatus: '已加上「Synthetic 2」。额度用完，暂时不会用它。' },
  ])('$vendor ($providerId) 在弹窗中直接走原生绑定并展示准确文案（$state）', async ({ vendor, providerId, displayName, baseURL, modelId, state, expectedStatus }) => {
    const harness = makeDialogHarness(
      { [providerId]: { displayName, api: 'openai-completions', baseURL, apiKeyEnv: 'FIRST_CUSTOM_KEY', models: [{ id: modelId }] } },
      [{ provider: providerId, displayName, settingsNs: 'llm-pi-ai', declared: true }],
      { vendor, state },
    )
    await act(async () => { root.render(<AccountDialogHost api={harness.api} subscriptions />) })
    await act(async () => { expect(openAddAccount(providerId)).toBe(true) })
    await settle()

    const dialog = document.querySelector('[role=dialog]') as HTMLElement
    const select = dialog.querySelector<HTMLSelectElement>('[data-sfl="acc-provider"]')!
    expect(select.value).toBe(providerId)
    expect(dialog.querySelector<HTMLInputElement>('[data-sfl="acc-use-flash"]')?.checked).toBe(true)

    const keyBox = dialog.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
    await act(async () => { keyBox.value = KEY })
    await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!.click() })
    await settle()

    const bindCmd = harness.hostCalls.find(c => c.kind === 'bindAccount')
    expect(bindCmd).toEqual({
      kind: 'bindAccount',
      route: providerId,
      ref: `${providerId}-2`,
      label: `${displayName} 2`,
      source: providerId,
      share: false,
    })
    expect(dialog.querySelector('[data-sfl="acc-status"]')?.textContent).toBe(expectedStatus)
    expect(harness.getPlan().endpoints.some(e => e.route === providerId && e.providerRef === `${providerId}-2`)).toBe(true)
  })

  it('第三方按量商（DeepInfra / OpenRouter）在面板订阅模式不出现，在设置页加号绝不展示接入选项且不发 bindAccount', async () => {
    const providers: Record<string, StoredProviderProfile> = {
      deepinfra: { displayName: 'DeepInfra', api: 'openai-completions', baseURL: DEEPINFRA_BASE, apiKeyEnv: 'DEEPINFRA_API_KEY', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
      openrouter: { displayName: 'OpenRouter', api: 'openai-completions', baseURL: OPENROUTER_BASE, apiKeyEnv: 'OPENROUTER_API_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }] },
    }
    const rows: DirectoryRow[] = [
      { provider: 'deepinfra', displayName: 'DeepInfra', settingsNs: 'llm-pi-ai', declared: true },
      { provider: 'openrouter', displayName: 'OpenRouter', settingsNs: 'llm-pi-ai', declared: true },
    ]

    // 1. Panel subscriptions-only mode excludes DeepInfra / OpenRouter from selectable subscription sources.
    const panelHarness = makeDialogHarness(providers, rows)
    await act(async () => { root.render(<AccountDialogHost api={panelHarness.api} subscriptions />) })
    await act(async () => { expect(openAddAccount()).toBe(true) })
    await settle()
    const panelOptions = [...document.querySelectorAll<HTMLOptionElement>('[data-sfl="acc-provider"] option')].map(o => o.value)
    expect(panelOptions).not.toContain('deepinfra')
    expect(panelOptions).not.toContain('openrouter')
    act(() => root.unmount())
    root = createRoot(hostEl)

    // 2. Settings Models page mode can copy a second DSH account, but never shows Smart Flash binding or sends bindAccount.
    for (const id of ['deepinfra', 'openrouter'] as const) {
      const settingsHarness = makeDialogHarness(providers, rows)
      await act(async () => { root.render(<AccountDialogHost api={settingsHarness.api} />) })
      await act(async () => { expect(openAddAccount(id)).toBe(true) })
      await settle()
      const dialog = document.querySelector('[role=dialog]') as HTMLElement
      expect(dialog.querySelector('[data-sfl="acc-use-flash"]')).toBeNull()
      const keyBox = dialog.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
      await act(async () => { keyBox.value = KEY })
      await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-sfl="acc-submit"]')!.click() })
      await settle()
      expect(settingsHarness.hostCalls.filter(c => c.kind === 'bindAccount')).toEqual([])
      expect(settingsHarness.providers[`${id}-2`]).toBeDefined()
      act(() => root.unmount())
      root = createRoot(hostEl)
    }
  })
})
