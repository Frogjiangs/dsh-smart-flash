// @vitest-environment jsdom
/** 0.6.5 · AddAccountDialog + runAccountCommand + readers.mjs 联合验证：
 * Command Code / Synthetic 断网、503 等临时错误提示「没查到额度，还不知道密钥能不能用」，不得误报「额度用完，暂时不会用它」；
 * 真正额度用完、401 错密钥、402 订阅拒绝、正常可用各走准确文案。 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAccountCommand, type AccountCommand } from '../../../subscription/accounts.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { GO_CHAT, createSubscriptionReader, subscriptionProfile } from '../../../subscription/native.mjs'
import { defaultEndpoints } from '../../../src/endpoints.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const KEY = 'sk-' + 'test-transient-001'
const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const SYN_BASE = 'https://api.synthetic.new/openai/v1'
const tick = () => new Promise(r => setTimeout(r, 0))
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await tick() }) }

type CaseKind = 'offline' | '503' | '500' | '429' | 'exhausted' | '401' | 'ok'

function makeCustomVerify(vendor: 'command-code' | 'synthetic', kind: CaseKind) {
  const baseURL = vendor === 'command-code' ? CC_BASE : SYN_BASE
  const model = vendor === 'command-code' ? 'deepseek/deepseek-v4.1-flash' : 'hf:deepseek-ai/DeepSeek-V4.1-Flash'
  const profile = { api: 'openai-completions', baseURL, apiKeyEnv: 'FIXTURE_CUSTOM_KEY', models: [{ id: model }] }
  const registry = createChannelRegistry(() => ({ [vendor]: profile }))
  const ctx = { credentials: { resolve: async () => ({ value: KEY }) }, on: vi.fn() }
  const reader = createSubscriptionReader(ctx, registry)
  const binding = subscriptionProfile(vendor, vendor, profile, registry)

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/subscriptions') || url.endsWith('/summary')) {
      if (kind === 'offline') throw new TypeError('fetch failed')
      return Response.json({}, { status: 404 })
    }
    if (kind === 'offline') throw new TypeError('fetch failed')
    if (kind === '503') return new Response('unavailable', { status: 503 })
    if (kind === '500') return new Response('server error', { status: 500 })
    if (kind === '429') return new Response('too many requests', { status: 429 })
    if (kind === '401') return new Response('unauthorized', { status: 401 })
    if (kind === 'exhausted') {
      return vendor === 'command-code'
        ? Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 0 } })
        : Response.json({ subscription: { limit: 135, requests: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
    }
    return vendor === 'command-code'
      ? Response.json({ credits: { monthlyCredits: 24 }, windowLimits: { fiveHour: { used: 2, cap: 14, exceeded: false, resetAt: 0 } } })
      : Response.json({ subscription: { limit: 135, requests: 10, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
  })

  return () => reader.read(binding, profile, new AbortController().signal)
}

function makeDialogApi(verify: () => Promise<unknown>): AccountsApi {
  let revision = 2
  const providers: Record<string, unknown> = { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } }
  return {
    remotes: {
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, value: { providers: { ...providers } } }] } }),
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
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [{ provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai' }] }) },
    },
    host: async command => {
      const cmd = command as AccountCommand
      if (cmd.kind === 'accountCatalog') {
        return { models: [{ id: 'deepseek-v4.1-flash', api: 'openai-completions', baseURL: GO_CHAT }] }
      }
      return runAccountCommand(cmd, { read: defaultEndpoints, check: vi.fn(), save: vi.fn(), verify })
    },
  }
}

let root: Root, host: HTMLDivElement
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function submitWith(verify: () => Promise<unknown>) {
  const api = makeDialogApi(verify)
  await act(async () => { root.render(<AccountDialogHost api={api} />) })
  await act(async () => { expect(openAddAccount('opencode-go')).toBe(true) })
  await settle()
  const dialog = document.querySelector('[role=dialog]') as HTMLElement
  const keyBox = dialog.querySelector('input[type=password]') as HTMLInputElement
  const addBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === '添加') as HTMLButtonElement
  await act(async () => { keyBox.value = KEY })
  await act(async () => { addBtn.click() })
  await settle()
  return {
    dialog,
    status: dialog.querySelector('[data-sfl="acc-status"]')?.textContent ?? '',
  }
}

describe('AddAccountDialog · Command Code / Synthetic 真实读数到文案闭环', () => {
  it.each([
    ['command-code', 'offline'],
    ['command-code', '503'],
    ['command-code', '500'],
    ['command-code', '429'],
    ['synthetic', 'offline'],
    ['synthetic', '503'],
    ['synthetic', '500'],
    ['synthetic', '429'],
  ] as const)('%s 遇临时错误（%s）：提示没查到额度，不误报额度用完、密钥拒绝或订阅拒绝', async (vendor, kind) => {
    const { status } = await submitWith(makeCustomVerify(vendor, kind))
    expect(status).toBe('「OpenCode Go 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。')
    expect(status).not.toContain('额度用完')
    expect(status).not.toContain('密钥没通过检查')
    expect(status).not.toContain('可能没开通订阅')
    expect(status).not.toMatch(/QUOTA_UNAVAILABLE|SERVICE_HTTP_/)
  })

  it.each(['command-code', 'synthetic'] as const)('%s 真正额度用完：准确提示「额度用完，暂时不会用它。」', async vendor => {
    const { status } = await submitWith(makeCustomVerify(vendor, 'exhausted'))
    expect(status).toBe('已加上「OpenCode Go 2」。额度用完，暂时不会用它。')
  })

  it.each(['command-code', 'synthetic'] as const)('%s 遇 401 错密钥：仍走 KEY_REFUSED 并提供只重试密钥', async vendor => {
    const { dialog, status } = await submitWith(makeCustomVerify(vendor, '401'))
    expect(status).toContain('「OpenCode Go 2」已加上，但密钥没通过检查。')
    expect([...dialog.querySelectorAll('button')].some(b => b.textContent === '只重试密钥')).toBe(true)
  })

  it.each(['command-code', 'synthetic'] as const)('%s 正常可用：提示「密钥已通过检查，可以用了。」', async vendor => {
    const { status } = await submitWith(makeCustomVerify(vendor, 'ok'))
    expect(status).toBe('已加上「OpenCode Go 2」。密钥已通过检查，可以用了。')
  })

  it.each(['QUOTA_UNAVAILABLE', 'SERVICE_HTTP_503'] as const)('Host LiveMeter 透传（quotaUnknown:true, eligible:false, %s）：同样走没查到额度文案', async reason => {
    const { status } = await submitWith(async () => ({ eligible: false, quotaUnknown: true, reason }))
    expect(status).toBe('「OpenCode Go 2」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。')
    expect(status).not.toContain('额度用完')
  })

  it('Go / Ollama 额度用完仍准确提示「额度用完，暂时不会用它。」', async () => {
    const low = await submitWith(async () => ({ eligible: false }))
    expect(low.status).toBe('已加上「OpenCode Go 2」。额度用完，暂时不会用它。')
  })

  it('402 订阅拒绝仍走 SUBSCRIPTION_REFUSED 提示核对订阅', async () => {
    const refused402 = await submitWith(async () => { throw Error('SERVICE_HTTP_402') })
    expect(refused402.status).toBe('「OpenCode Go 2」已加上，但现在用不了：可能没开通订阅，或余额不足。请先看订阅，再到「设置 → 模型」核对密钥。')
  })
})
