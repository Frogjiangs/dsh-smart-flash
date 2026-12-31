// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { click } from '../subscription-ui/fixture.tsx'

const BAILIAN_CN = 'qwen-token-plan-individual-cn'
const BAILIAN_GLOBAL = 'qwen-token-plan-individual'
const TENCENT = 'tencent-tokenhub-personal'
const cases = [
  [BAILIAN_CN, 'zh', '个人版和团队版共用地址和密钥前缀，无法自动区分'],
  [BAILIAN_CN, 'en', 'Team plans use the same URL and key prefix. Check your edition before linking.'],
  [BAILIAN_GLOBAL, 'zh', '个人版和团队版共用地址和密钥前缀，无法自动区分'],
  [BAILIAN_GLOBAL, 'en', 'Team plans use the same URL and key prefix. Check your edition before linking.'],
  [TENCENT, 'zh', '个人版和企业版共用地址，无法自动区分。企业版可能按量扣费'],
  [TENCENT, 'en', 'Enterprise uses the same URL and can bill for overage. Check your edition before linking.'],
] as const
let root: Root | undefined
const field = <E extends HTMLElement = HTMLElement>(name: string) => document.querySelector<E>('[data-sfl="' + name + '"]')!
const notices = () => document.querySelectorAll('[data-sfl="acc-edition"]')
const reply = <T,>(value: T) => ({ ok: true as const, value })

async function open(lang: 'zh' | 'en', baseURL?: string, entry: 'home' | 'manage' = 'manage',
  provider = BAILIAN_CN, model = 'deepseek-v4.1-flash-1214') {
  setLocale(lang)
  const unexpected = () => vi.fn(async () => { throw Error('Unexpected I/O before submitting the form') })
  const host = baseURL ? vi.fn(async (_cmd: unknown) => ({ models: [], taken: [] })) : unexpected()
  const mutate = unexpected(), set = unexpected(), fetch = unexpected()
  const providers = baseURL ? { [provider]: {
    displayName: 'My account', baseURL, api: 'openai-completions', apiKeyEnv: 'FIRST_API_KEY',
    models: [{ id: model }],
  } } : {}
  const rows = baseURL ? [{ provider, displayName: 'My account', settingsNs: 'llm-pi-ai' }] : []
  vi.stubGlobal('fetch', fetch)
  const api: AccountsApi = {
    host,
    remotes: {
      settings: {
        describe: async () => reply({ namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers } }] }),
        mutate,
      },
      credentials: { set },
      llm: { listConfigurableProviders: async () => reply(rows) },
    },
  }
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => { root!.render(<AccountDialogHost api={api} subscriptions />) })
  await act(async () => { expect(openAddAccount(baseURL && entry === 'manage' ? provider : undefined)).toBe(true) })
  return { host, mutate, set, fetch }
}

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.unstubAllGlobals()
})

async function input(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const select = element instanceof HTMLSelectElement
  await act(async () => {
    const prototype = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}

async function select(route: string) {
  const provider = field<HTMLSelectElement>('acc-provider')
  await input(provider, route)
  expect(provider.value).toBe(route)
}

it.each(cases)('%s shows one %s edition notice before submission', async (route, lang, warning) => {
  const io = await open(lang)
  await select(route)
  const details = field<HTMLDetailsElement>('acc-details')
  const submit = field<HTMLButtonElement>('acc-submit')
  expect(details.open).toBe(false)
  expect(notices()).toHaveLength(1)
  const [notice] = notices()
  expect(notice!.textContent).toContain(warning)
  expect(notice!.closest('details, [hidden]')).toBeNull()
  expect(notice!.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(field('add-account-dialog').querySelector('input[type="checkbox"], input[type="radio"]')).toBeNull()
  expect(field<HTMLInputElement>('acc-key').disabled).toBe(false)
  expect(submit.disabled).toBe(false)
  await click(details.querySelector('summary')!)
  expect(details.open).toBe(true)
  expect(notices()).toHaveLength(1)
  for (const operation of Object.values(io)) expect(operation).not.toHaveBeenCalled()
})

it.each([true, false])('checks the copy destination before warning about a shared edition (exact URL %s)', async exact => {
  const { host, mutate, set, fetch } = await open('zh', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/' + (exact ? 'v1' : 'v2'))
  expect(field<HTMLSelectElement>('acc-provider').value).toBe(BAILIAN_CN)
  expect(host).toHaveBeenCalledWith({ kind: 'accountCatalog', provider: BAILIAN_CN })
  expect(!!field('acc-details')).toBe(exact)
  expect(field<HTMLInputElement>('acc-key').value).toBe('')
  expect(notices()).toHaveLength(exact ? 1 : 0)
  if (exact) {
    expect(notices()[0]?.textContent).toContain('团队版')
    expect(notices()[0]?.closest('details')).toBeNull()
  }
  expect(set).not.toHaveBeenCalled()
  expect(mutate).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([true, false])('uses the actual saved address for domain search from home (exact URL %s)', async exact => {
  const domain = 'token-plan.maas.qianwenaiapi.com'
  const base = 'https://' + domain + '/compatible-mode/' + (exact ? 'v1' : 'v2')
  const { host, mutate, set, fetch } = await open('zh', base, 'home')
  await click(field('acc-mode-new'))
  await input(field<HTMLInputElement>('acc-search'), domain)
  const selectBox = field<HTMLSelectElement>('acc-provider')
  expect(Array.from(selectBox.options, o => o.value).filter(Boolean)).toEqual(exact ? [BAILIAN_CN] : [])
  expect(selectBox.value).toBe('')
  expect(field<HTMLInputElement>('acc-key').disabled).toBe(true)
  expect(notices()).toHaveLength(0)
  if (exact) {
    await select(BAILIAN_CN)
    expect(host).toHaveBeenCalledWith({ kind: 'accountCatalog', provider: BAILIAN_CN })
    expect(field('acc-details').querySelector('dd')?.textContent).toBe(base)
    expect(notices()).toHaveLength(1)
    expect(field<HTMLInputElement>('acc-key').disabled).toBe(false)
  } else {
    expect(field('acc-search-empty').textContent).toContain('设置 → 模型')
  }
  for (const operation of [mutate, set, fetch]) expect(operation).not.toHaveBeenCalled()
})

it('explains an existing Go account with an incompatible model without asking for a key', async () => {
  const io = await open('en', 'https://opencode.ai/inference/go/openai/v1', 'home', 'opencode-go', 'other-model')
  await click(field('acc-mode-new'))
  for (const query of ['opencode.ai', 'https://opencode.ai/console']) {
    await input(field<HTMLInputElement>('acc-search'), query)
    expect(field('acc-search-empty').textContent).toContain('Settings → Models')
    expect(field('acc-search-empty').textContent).not.toContain('No matching provider')
    expect(field<HTMLInputElement>('acc-key').disabled).toBe(true)
    expect(field<HTMLButtonElement>('acc-submit').disabled).toBe(true)
  }
  for (const op of [io.set, io.mutate, io.fetch]) expect(op).not.toHaveBeenCalled()
})

it('clears the notice when switching to other presets', async () => {
  await open('zh')
  await select(BAILIAN_CN)
  expect(notices()).toHaveLength(1)
  for (const route of ['baidu-qianfan-token-personal', 'zenmux-builder', 'stepfun-step-plan-global']) {
    await select(route)
    expect(field('acc-details')).toBeTruthy()
    expect(notices()).toHaveLength(0)
  }
})

it('shows one notice per entry mode and preserves the exact alternate Bailian preset URL', async () => {
  await open('zh')
  await select(BAILIAN_CN)
  await click(field('acc-mode-custom'))
  const url = field<HTMLInputElement>('acc-custom-url')
  const alternate = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
  await input(url, alternate.replace('/v1', '/v2'))
  expect(notices()).toHaveLength(0)
  await input(url, alternate)
  expect(notices()).toHaveLength(1)
  expect(field('acc-detected').contains(notices()[0]!)).toBe(true)
  expect(field<HTMLButtonElement>('acc-submit').disabled).toBe(true)
  await click(field('acc-use-preset'))
  expect(field<HTMLSelectElement>('acc-provider').value).toBe(BAILIAN_CN)
  expect(notices()).toHaveLength(1)
  expect(field('acc-detected')).toBeNull()
  expect(field('acc-details').querySelector('dd')?.textContent).toBe(alternate)
  expect(field<HTMLButtonElement>('acc-submit').disabled).toBe(false)
})
