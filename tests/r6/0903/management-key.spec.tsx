// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { QuotaProbeButton, QuotaProbeCard } from '../../../subscription/client-quota-probe.tsx'
import { RouteBillingNotices } from '../../../subscription/client-consent.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => resetLocaleForTests())

it('wraps the key toggle, separates actions and keeps the endpoint label together', async () => {
  const style = document.createElement('style'), el = document.createElement('div'), root = createRoot(el)
  style.textContent = readFileSync('subscription/client.css', 'utf8')
  document.head.append(style)
  document.body.append(el)
  try {
    setLocale('en')
    act(() => root.render(<QuotaProbeButton providerRef="lab" accountName="Lab" route="zenmux-builder" api={{} as never}/>))
    const edit = el.querySelector<HTMLButtonElement>('[data-sfl="edit-quota-key"]')!
    expect(getComputedStyle(edit).whiteSpace).toBe('normal')
    expect(getComputedStyle(edit).height).toBe('auto')
    expect(parseFloat(getComputedStyle(edit.parentElement!).marginTop)).toBeGreaterThan(0)
    await act(async () => edit.click())
    const form = el.querySelector('input')!.parentElement!
    expect(getComputedStyle(form).display).toBe('grid')
    expect(parseFloat(getComputedStyle(form).gap)).toBeGreaterThan(0)
    act(() => root.render(<QuotaProbeCard lang="zh" result={{ ok: true, redactedEndpoint: 'https://api.stepfun.ai/v1/accounts' }}/>))
    const label = el.querySelector('.sfl-probe-card bdi')!.parentElement!.querySelector('span')!
    expect(label.textContent).toBe('接口地址：')
    expect(getComputedStyle(label).whiteSpace).toBe('nowrap')
  } finally { act(() => root.unmount()); el.remove(); style.remove() }
})

it.each(['zh', 'en'] as const)('%s account card saves, replaces and clears only a management key', async lang => {
  setLocale(lang)
  const el = document.createElement('div'), root = createRoot(el)
  const host = vi.fn(async (_: unknown) => true)
  const api = { host, remotes: {
    settings: { describe: async () => ({ ok: true as const, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 12,
      value: { providers: { lab: { apiKeyEnv: 'NEVER_SEND' } } } }] } }) },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
  } }
  const click = (field: string) => act(async () => { el.querySelector<HTMLButtonElement>('[data-sfl="' + field + '"]')!.click() })
  const enter = async (value: string) => {
    const input = el.querySelector<HTMLInputElement>('input[type=password]')!
    input.value = value
    await click('save-quota-key')
    expect(input.value).toBe('')
  }
  try {
    act(() => root.render(<QuotaProbeButton providerRef="lab" accountName="Lab" route="zenmux-builder" api={api}/>))
    await click('edit-quota-key')
    expect(el.textContent).toContain('zenmux.ai/platform/management')
    await enter('sk-ss-v1-wrong')
    expect(host).not.toHaveBeenCalled()
    expect(el.textContent).toContain('sk-mg-v1-')
    for (const value of ['sk-mg-v1-test1', 'sk-mg-v1-test2']) {
      await enter(value)
      expect(host).toHaveBeenLastCalledWith({ kind: 'setQuotaCredential', providerRef: 'lab', revision: 12, value })
      expect(el.outerHTML).not.toContain(value)
    }
    await click('clear-quota-key')
    expect(host).toHaveBeenLastCalledWith({ kind: 'setQuotaCredential', providerRef: 'lab', revision: 12, value: null })
    host.mockRejectedValueOnce(Error('sk-mg-v1-test3'))
    await enter('sk-mg-v1-test3')
    expect(el.outerHTML).not.toContain('sk-mg-v1-test3')
    expect(el.textContent).toMatch(lang === 'en' ? /Could not/ : /未能/)
    act(() => root.render(<QuotaProbeButton providerRef="lab" accountName="Lab" route="stepfun-step-plan-global" api={api}/>))
    expect(el.querySelector('[data-sfl="edit-quota-key"]')).toBeNull()
    act(() => root.render(<RouteBillingNotices route="stepfun-step-plan-global" consent={{ kind: 'stepfun-global-unmetered', confirmed: [] }}/>))
    expect(el.textContent).toMatch(lang === 'en' ? /prepaid/ : /预付费/)
  } finally { act(() => root.unmount()) }
})
