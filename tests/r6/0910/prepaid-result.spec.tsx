// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { runAccountCommand } from '../../../subscription/accounts.ts'
import { accountsPlugin } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import * as quotaHttp from '../../../subscription/quota-adapters/http.mjs'
import { fixture } from '../0902/provider-send-fixture.ts'
import { cleanups, click, makeView, mountDock, poll, T0 } from '../subscription-ui/fixture.tsx'

const route = 'stepfun-step-plan-global'
const endpoint = route + '-1'
const product = getCatalogProfile(route)!
const group = { id: 'fixture-group', route, label: product.name, limit: 2 }
const row = { id: endpoint, group: group.id, route, label: group.label, limit: 2, enabled: true, providerRef: route }
const pending = { kind: 'off', confirm: true } as const
const by = <E extends HTMLElement = HTMLButtonElement>(name: string, root: ParentNode = document) =>
  root.querySelector<E>('[data-sfl="' + name + '"]')
const ok = (value: unknown) => ({ ok: true, value })
const subscriptions: (() => void)[] = []

afterEach(() => {
  for (const cleanup of [...cleanups.splice(0), ...subscriptions.splice(0)]) cleanup()
  document.body.replaceChildren()
  resetLocaleForTests()
})

async function input(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const select = element instanceof HTMLSelectElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}

async function add(mode: 'ok' | 'postpaid' | 401 | 402 | 503, receipt: 'owned' | 'untracked' | 'legacy' = 'legacy') {
  const wire = fixture(route)
  wire.state.mode = mode === 'postpaid' ? mode : 'ok'
  if (typeof mode === 'number') {
    vi.mocked(quotaHttp.createQuotaGet).mockImplementation(binding => {
      expect(binding.adapterId).toBe('stepfun-account')
      return async () => quotaHttp.readQuotaResponse(new Response(null, { status: mode }), binding.signal!, T0)
    })
  }
  const fetch = vi.fn(async () => { throw Error('Unexpected fetch in offline fixture') })
  vi.stubGlobal('fetch', fetch)
  const providers: Record<string, unknown> = {}
  const keys = new Set<string>()
  let stamp = 'fixture-stamp'
  const unset = vi.fn(async (ref: string) => { expect(keys.delete(ref)).toBe(true); return ok(null) })
  const removed = vi.fn()
  const missing = { eligible: false, checkedAt: 0, lastAttemptAt: T0 - 4000, reason: 'DSH 中没有这个供应商' }
  let locked = false
  const empty = makeView({ meters: { go: missing, ollama: missing } })
  let plan: typeof empty.endpointPlan = { ...empty.endpointPlan, groups: [], endpoints: [] }
  const verify = vi.fn(async () => wire.lines.verify(wire.ep.id))
  const accountHost = {
    read: () => plan,
    save: (next: typeof plan) => { plan = next },
    check: () => undefined,
    stamp: () => ({ revision: plan.revision, generation: 1 }),
    keyStamp: () => stamp,
    prepare: () => receipt === 'owned' ? stamp : undefined,
    verify,
  }
  let binding: unknown
  accountsPlugin.apply({
    remote: {
      $host: { isLoopback: true },
      settings: {
        describe: async () => ok({ namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers } }] }),
        mutate: async (_ns: string, ops: { op: string; path: string[]; value?: unknown }[]) => {
          expect(ops).toHaveLength(1)
          const op = ops[0]!
          if (op.op === 'unset') delete providers[op.path[1]!]
          else providers[op.path[1]!] = op.value
          return ok({})
        },
      },
      credentials: {
        describe: async (refs: string[]) => ok(Object.fromEntries(refs.map(ref => [ref, { configured: keys.has(ref) }]))),
        set: async (ref: string, value: string) => { expect(value).toBe(wire.first); keys.add(ref); return ok(null) },
        ...receipt !== 'legacy' && { unset },
      },
      llm: { listConfigurableProviders: async () => ok([{ provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai' }]) },
    },
    fiber: {}, sessions: { list: { getSnapshot: () => ({ ids: ['offline-prepaid-result'] }) } },
    effect: (start: () => () => void) => { subscriptions.push(start()) }, slots: { inject() {} },
    get: () => ({ request: async (_sid: string, cmd: Parameters<typeof runAccountCommand>[0] | { kind: 'changePlan'; change: unknown }) => {
      if (cmd.kind === 'changePlan') {
        if (cmd.change && typeof cmd.change === 'object' && 'remove' in cmd.change) {
          expect(cmd.change).toEqual({ remove: [endpoint], seen: [route], keyStamp: stamp })
          removed()
          plan = { ...plan, revision: plan.revision + 1, groups: [], endpoints: [] }
          return ok({ endpointPlan: plan })
        }
        expect(cmd.change).toEqual({ addProvider: route })
        plan = { ...plan, revision: plan.revision + 1, groups: [group], endpoints: [row] }
        return ok({ linkedAccount: { id: endpoint, generation: 1 }, endpointPlan: plan })
      }
      const result = await runAccountCommand(cmd, accountHost)
      if (cmd.kind === 'bindAccount') binding = result
      return ok(result)
    } }),
  } as never)
  const dock = await mountDock(document.body, empty, { handler: cmd => {
    expect(['read', 'refresh']).toContain(cmd.kind)
    if (!plan.endpoints.length) return empty
    return makeView({
      endpointsLocked: locked,
      editEpochs: { [endpoint]: 1 }, providers: [{ id: route, name: product.name, route }],
      endpointPlan: plan,
      endpoints: [{ ...row, groupLimit: 2, inFlight: 0, groupInFlight: 0, state: 'disabled', status: pending }],
      accounts: [{ route, group: group.id, label: group.label, endpointIds: [endpoint], limit: 2,
        limitSource: 'default', inFlight: 0, usable: false, status: pending }],
      channels: [{ id: route, name: product.name, shortName: product.shortName, defaultProvider: route,
        billing: 'unknown', quota: 'stepfun-account', enabled: true, enrollment: 'opt-in', limit: 2, limitSource: 'default',
        overageConsent: { kind: product.overageConsent!, confirmed: [] } }],
      routeStatus: { [route]: pending },
    })
  } })
  await click(dock.trigger())
  await click(by('setup-add')!)
  await input(by<HTMLSelectElement>('acc-provider')!, route)
  await input(by<HTMLInputElement>('acc-key')!, wire.first)
  await click(by('acc-submit')!)
  expect(verify).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
  expect(wire.sent).toEqual([])
  expect(keys.size).toBe(1)
  return { binding, dock, status: by('acc-status')!.textContent, keys, providers, unset, removed,
    lock: (value: boolean) => { locked = value }, rotate: () => { stamp = 'replaced' } }
}

it.each(['zh', 'en'] as const)('lets the user undo a new rejected Step Plan without a visit to settings (%s)', async locale => {
  setLocale(locale)
  const { status, keys, providers, unset, removed } = await add('postpaid', 'owned')
  expect(status).toMatch(locale === 'zh' ? /撤销这次添加.*DSH.*密钥/ : /Undo add.*DSH.*key/i)
  expect(document.activeElement).toBe(by('acc-done'))
  expect(by('acc-confirm-account')).toBeNull()
  expect(unset).not.toHaveBeenCalled()
  expect(removed).not.toHaveBeenCalled()
  const discard = by('acc-discard')!
  expect(discard.textContent).toBe(locale === 'zh' ? '撤销这次添加' : 'Undo add')
  await act(async () => { discard.click(); discard.click() })
  expect(removed).toHaveBeenCalledOnce()
  expect(unset).toHaveBeenCalledOnce()
  expect(keys.size).toBe(0)
  expect(providers).toEqual({})
  expect(by('acc-status')?.textContent).toContain(locale === 'zh' ? '已撤销' : 'Undone')
  expect(by('acc-discard')).toBeNull()
})

it('keeps the result visible through a held Enter and the second click of a double-click', async () => {
  setLocale('en')
  const { removed, unset } = await add(402, 'owned')
  const done = by('acc-done')!, undo = by('acc-discard')!
  const enter = (repeat: boolean) => done.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }))
  expect(enter(true)).toBe(false)
  expect(enter(false)).toBe(true)
  for (const button of [done, undo]) {
    await act(async () => { button.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true, cancelable: true })) })
    expect(by('acc-done')).toBe(done)
    expect(by('acc-discard')).toBe(undo)
  }
  await click(done)
  expect(by('add-account-dialog')).toBeNull()
  expect(removed).not.toHaveBeenCalled()
  expect(unset).not.toHaveBeenCalled()
})

it('does not direct the user to an unavailable undo while route settings are locked', async () => {
  setLocale('en')
  const { lock, dock, keys, unset, removed } = await add('postpaid', 'owned')
  expect(by('acc-discard')).toBeTruthy()
  lock(true)
  await poll(T0 + 60_000)
  expect(dock.current().endpointsLocked).toBe(true)
  expect(by('acc-discard')).toBeNull()
  expect(by('acc-status')?.textContent).not.toContain('Undo add')
  expect(by('acc-status')?.textContent).toMatch(/prepaid/i)
  lock(false)
  await poll(T0 + 120_000)
  expect(by('acc-discard')).toBeTruthy()
  await click(by('acc-done')!)
  expect(keys.size).toBe(1)
  expect(unset).not.toHaveBeenCalled()
  expect(removed).not.toHaveBeenCalled()
})

it('preserves another window’s credential and the provider when the receipt is stale', async () => {
  setLocale('en')
  const { rotate, keys, providers, removed, unset } = await add(402, 'owned')
  expect(by('acc-discard')).toBeTruthy()
  rotate()
  await click(by('acc-discard')!)
  expect(by('acc-status')?.textContent).toMatch(/account or key changed/i)
  expect(by('acc-discard')).toBeNull()
  expect(providers[route]).toBeTruthy()
  expect(keys.size).toBe(1)
  expect(removed).not.toHaveBeenCalled()
  expect(unset).not.toHaveBeenCalled()
})

it('offers no destructive action on a failed read or an untracked write', async () => {
  const { keys, unset } = await add('postpaid', 'untracked')
  expect(by('acc-discard')).toBeNull()
  expect(keys.size).toBe(1)
  await click(by('acc-done')!)
  expect(unset).not.toHaveBeenCalled()
})

it.each(['zh', 'en'] as const)('directs a denied account to the real removal action (%s)', async locale => {
  setLocale(locale)
  const { binding, status, dock } = await add('postpaid')
  expect(binding).toMatchObject({ verified: false, reason: 'BILLING_DENIED' })
  expect(status).toMatch(locale === 'zh' ? /未通过预付费核验.*管理线路和账号.*展开.*删除这个账号.*预付费.*密钥/ : /did not pass.*prepaid.*Manage routes and accounts.*Expand.*Delete account.*prepaid.*key/i)
  expect(status).not.toMatch(/后付费|postpaid|刷新用量|Refresh usage/i)
  expect(by('acc-confirm-account')).toBeNull()
  await click(by('acc-done')!)
  await click(by('endpoints', dock.panel()!)!)
  const card = dock.panel()!.querySelector('[data-sfl-endpoint="' + endpoint + '"]')!
  const opened = by('account-open', card)!
  if (opened.getAttribute('aria-expanded') === 'false') await click(opened)
  expect(opened.getAttribute('aria-expanded')).toBe('true')
  const remove = by('remove-endpoint', card)!
  expect(remove.closest('[hidden]')).toBeNull()
  expect(remove.disabled).toBe(false)
  expect(remove.textContent).toBe(locale === 'zh' ? '删除这个账号' : 'Delete account')
  await click(remove)
  expect(by('remove-no', card)).toBeTruthy()
  expect(card.textContent).toMatch(locale === 'zh' ? /仅从 Smart Flash 移出/ : /only removes it from Smart Flash/i)
})

it('reports HTTP 402 without inferring the account type', async () => {
  setLocale('en')
  const { binding, status } = await add(402)
  expect(binding).toMatchObject({ verified: false, reason: 'BILLING_DENIED' })
  expect(status).toMatch(/did not pass.*prepaid.*prepaid.*key/i)
  expect(status).not.toMatch(/postpaid/i)
  expect(by('acc-confirm-account')).toBeNull()
})

it.each(['zh', 'en'] as const)('directs an HTTP 503 to Refresh usage (%s)', async locale => {
  setLocale(locale)
  const { binding, status, dock } = await add(503, 'owned')
  expect(by('acc-discard')).toBeNull()
  expect(binding).toMatchObject({ verified: false, reason: 'QUOTA_UNAVAILABLE' })
  expect(status).toMatch(locale === 'zh' ? /暂时无法核实.*预付费.*稍后.*刷新用量.*重试/ : /could not verify.*prepaid.*Refresh usage.*try again/i)
  expect(status).not.toMatch(/后付费|postpaid|删除这个账号|Delete account|检查账号类型/i)
  expect(by('acc-confirm-account')).toBeNull()
  await click(by('acc-done')!)
  const refresh = by('refresh', dock.panel()!)!
  expect(refresh.getAttribute('aria-label')).toBe(locale === 'zh' ? '刷新用量' : 'Refresh usage')
  await click(refresh)
  expect(dock.sent.map(cmd => cmd.kind)).toContain('refresh')
})

it('preserves the key-refusal recovery action', async () => {
  setLocale('en')
  const { binding, status } = await add(401)
  expect(binding).toMatchObject({ verified: false, reason: 'INVALID_CREDENTIAL' })
  expect(status).toMatch(/key.*failed verification/i)
  expect(by('acc-discard')?.textContent).toBe('Undo add')
  expect(by('acc-confirm-account')).toBeNull()
})

it('keeps a verified prepaid account pending explicit consent', async () => {
  setLocale('en')
  const { binding, status, dock } = await add('ok', 'owned')
  expect(by('acc-discard')).toBeNull()
  expect(binding).toMatchObject({ verified: true })
  expect(status).toContain('Prepaid billing confirmed. This plan does not report usage.')
  await click(by('acc-confirm-account')!)
  expect(by('add-account-dialog')).toBeNull()
  const consent = by<HTMLInputElement>('overage-consent-check', dock.panel()!)!
  expect(consent.checked).toBe(false)
  expect(dock.sent.every(cmd => cmd.kind === 'read')).toBe(true)
})
