// @vitest-environment jsdom
/** K02 independent audit of K01 "add another account" (subscription/accounts.ts, client-accounts.tsx),
 * walked as a user through the dialog with a fake DSH (settings, credentials, llm directory, Host).
 * Tests named "[缺陷]" are expected red until the behaviour is fixed. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { AddAccountDialog, type AccountsApi } from '../../../../subscription/client-accounts.tsx'
import { bindEndpoint, keyRefOf, planAccount, type AccountSource } from '../../../../subscription/accounts.ts'
import type { EndpointPlan } from '../../../../src/endpoints.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const GO_URL = 'https://opencode.ai/inference/go/openai/v1'
const FLASH = 'deepseek-v4.1-flash'
const SECRET = 'sk-' + 'k02-offline-SECRET-1234567890'

type Call = [string, ...unknown[]]
function fakeDsh(opts: {
  providers?: Record<string, unknown>
  rows?: { provider: string; displayName: string; settingsNs: string }[]
  failSet?: () => boolean
  catalog?: (provider: string) => unknown
  bind?: (cmd: unknown) => unknown
} = {}) {
  const state = {
    revision: 1,
    providers: structuredClone(opts.providers ?? { 'opencode-go': { apiKeyEnv: 'OPENCODE_API_KEY', models: [{ id: FLASH }] } }) as Record<string, unknown>,
    credentials: new Map<string, string>(),
  }
  const rows = opts.rows ?? [{ provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai' }]
  const calls: Call[] = []
  const api: AccountsApi = {
    remotes: {
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', value: { providers: structuredClone(state.providers) }, revision: state.revision }] } }),
        mutate: async (ns, ops, rev) => {
          calls.push(['mutate', ns, structuredClone(ops), rev])
          if (rev !== state.revision) return { ok: false, error: { code: 'settings/conflict', message: 'revision moved' } }
          for (const op of ops as { path: string[]; value: unknown }[]) state.providers[op.path[1]!] = op.value
          state.revision++
          return { ok: true, value: {} }
        },
      },
      credentials: {
        set: async (ref, value) => {
          calls.push(['set', ref])
          if (opts.failSet?.()) return { ok: false, error: { message: `could not store ${value}` } }
          state.credentials.set(ref, value)
          return { ok: true, value: {} }
        },
      },
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [...rows, ...Object.keys(state.providers).filter(r => !rows.some(x => x.provider === r)).map(r => ({ provider: r, displayName: String((state.providers[r] as { displayName?: string }).displayName ?? r), settingsNs: 'llm-pi-ai' }))] }) },
    },
    host: async (cmd) => {
      calls.push(['host', structuredClone(cmd)])
      const c = cmd as { kind: string; provider?: string }
      if (c.kind === 'accountCatalog') return opts.catalog ? opts.catalog(c.provider!) : { models: null }
      return opts.bind ? opts.bind(cmd) : { endpointId: 'go-2' }
    },
  }
  return { api, state, calls }
}

const roots: Root[] = []
afterEach(() => { for (const r of roots.splice(0)) act(() => r.unmount()); document.body.innerHTML = '' })
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function open(api: AccountsApi, route?: string) {
  const el = document.createElement('div')
  document.body.append(el)
  const root = createRoot(el)
  roots.push(root)
  let closed = 0
  await act(async () => root.render(<AddAccountDialog api={api} {...route ? { route } : {}} onClose={() => { closed++ }} />))
  await flush()
  const fields = () => [...el.querySelectorAll('label.sfa-field')].map(l => l.querySelector('input,select') as HTMLInputElement)
  const button = (text: string) => [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === text) as HTMLButtonElement | undefined
  const click = async (text: string) => { const b = button(text); if (!b) throw Error('no button ' + text + ' in ' + el.textContent); await act(async () => b.click()); await flush() }
  const status = () => el.querySelector('.sfa-status')?.textContent ?? ''
  const setKey = (v: string) => { fields()[2]!.value = v }
  const setName = async (v: string) => {
    const input = fields()[1]!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
  }
  return { el, fields, button, click, status, setKey, setName, closed: () => closed }
}

it('happy path: second Go account, independent quota — 1 field to fill, 2 clicks in the dialog, nothing leaks the key', async () => {
  const dsh = fakeDsh()
  const ui = await open(dsh.api)
  const f = ui.fields()
  expect(f.map(x => x.tagName)).toEqual(['SELECT', 'INPUT', 'INPUT'])
  expect((f[0] as unknown as HTMLSelectElement).value).toBe('opencode-go')
  expect(f[1]!.value).toBe('OpenCode Go 2')
  expect(ui.el.textContent).toContain('另一个账号，额度独立')
  ui.setKey(`  ${SECRET}\n`)
  await ui.click('添加')
  expect(ui.status()).toContain('已加上「OpenCode Go 2」')
  const mutate = dsh.calls.find(c => c[0] === 'mutate')!
  expect(mutate[2]).toEqual([{ op: 'set', path: ['providers', 'opencode-go-2'], value: {
    displayName: 'OpenCode Go 2', api: 'openai-completions', baseURL: GO_URL, apiKeyEnv: 'OPENCODE_GO_2_API_KEY', models: [{ id: FLASH }],
  } }])
  expect(dsh.state.credentials.get('OPENCODE_GO_2_API_KEY')).toBe(SECRET)
  expect(dsh.calls.find(c => c[0] === 'host' && (c[1] as { kind: string }).kind === 'bindAccount')![1])
    .toEqual({ kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false })
  // Key in settings, Host command, DOM?
  expect(JSON.stringify(dsh.state.providers)).not.toContain(SECRET)
  expect(JSON.stringify(dsh.calls)).not.toContain(SECRET)
  expect(document.body.innerHTML).not.toContain(SECRET)
  expect(ui.fields()[2]!.value).toBe('')
})

it('shared quota sends share:true; bindEndpoint keeps one group (limit unchanged) vs a new group for independent', () => {
  const plan = {
    revision: 3,
    groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 2 }, { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 }],
    endpoints: [
      { id: 'go-1', label: 'OpenCode Go', route: 'go', group: 'go-main', limit: 2, enabled: true },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: true },
    ],
  } as unknown as EndpointPlan
  const shared = bindEndpoint(plan, { kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'Go 2', source: 'opencode-go', share: true })
  expect(shared.groups).toHaveLength(2)
  expect(shared.endpoints.at(-1)).toMatchObject({ group: 'go-main', providerRef: 'opencode-go-2', limit: 2 })
  const own = bindEndpoint(plan, { kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'Go 2', source: 'opencode-go', share: false })
  expect(own.groups.at(-1)).toMatchObject({ route: 'go', limit: 2 })
  expect(own.endpoints.at(-1)!.group).toBe(own.groups.at(-1)!.id)
  expect(() => bindEndpoint(own, { kind: 'bindAccount', route: 'go', ref: 'OPENCODE-GO-2', label: 'x', source: 'opencode-go', share: false })).toThrow('ACCOUNT_ALREADY_BOUND')
})

it('key edge cases: blank, inner space, quoted, VAR=value are refused before anything is written', async () => {
  for (const [input, text] of [['', '请填写 API 密钥'], ['sk k02', '不能用的字符'], [`"${SECRET}"`, '不能用的字符'], [`OPENCODE_API_KEY=${SECRET}`, '不能用的字符']] as const) {
    const dsh = fakeDsh()
    const ui = await open(dsh.api)
    ui.setKey(input)
    await ui.click('添加')
    expect(ui.status()).toContain(text)
    expect(dsh.calls.filter(c => c[0] !== 'host')).toEqual([])
    expect(document.body.innerHTML).not.toContain(SECRET)
    for (const r of roots.splice(0)) act(() => r.unmount())
    document.body.innerHTML = ''
  }
})

it('config written, key write fails, retry repeats only the key; failure text never quotes the key', async () => {
  let fail = true
  const dsh = fakeDsh({ failSet: () => fail })
  const ui = await open(dsh.api)
  ui.setKey(SECRET)
  await ui.click('添加')
  expect(ui.status()).toContain('已加上，但密钥没存上')
  expect(ui.el.textContent).not.toContain(SECRET)
  fail = false
  await ui.click('只重试密钥')
  expect(dsh.calls.filter(c => c[0] === 'mutate')).toHaveLength(1)
  expect(dsh.calls.filter(c => c[0] === 'set')).toHaveLength(2)
  expect(ui.status()).toContain('已加上「OpenCode Go 2」')
})

it('two windows add at once: the second is refused without overwriting the first, then moves to the next route', async () => {
  const dsh = fakeDsh()
  const a = await open(dsh.api)
  const b = await open(dsh.api)
  a.setKey(SECRET)
  b.setKey(SECRET + 'B')
  await a.click('添加')
  await b.click('添加')
  expect(b.status()).toContain('设置刚被别处改过，没有保存')
  expect((dsh.state.providers['opencode-go-2'] as { displayName: string }).displayName).toBe('OpenCode Go 2')
  expect(dsh.calls.filter(c => c[0] === 'mutate')).toHaveLength(1)
  expect(b.fields()[1]!.value).toBe('OpenCode Go 3')
})

it('[缺陷] a well-formed but wrong key is reported as working with Smart Flash', async () => {
  const dsh = fakeDsh()
  const ui = await open(dsh.api)
  ui.setKey('sk-k02-wrong-key')
  await ui.click('添加')
  // Nothing checks the key before saying Smart Flash will use it.
  expect(dsh.calls.filter(c => c[0] === 'host').map(c => (c[1] as { kind: string }).kind)).toEqual(['accountCatalog', 'bindAccount'])
  expect(ui.status(), 'success text must not promise use before the key was checked').not.toContain('Smart Flash 会一起用它')
})

it('[缺陷] duplicate display name is accepted: two rows read "OpenCode Go" in Models and the model picker', async () => {
  const dsh = fakeDsh()
  const ui = await open(dsh.api)
  await ui.setName('OpenCode Go')
  ui.setKey(SECRET)
  await ui.click('添加')
  const added = dsh.state.providers['opencode-go-2'] as { displayName?: string } | undefined
  expect(added?.displayName, 'a name already shown for another account should be refused').not.toBe('OpenCode Go')
})

it('[缺陷] closing after the config write leaves a route Smart Flash never uses, and reopening cannot finish it', async () => {
  const dsh = fakeDsh({ bind: () => { throw Error('NO_OPEN_SESSION') } })
  const ui = await open(dsh.api)
  ui.setKey(SECRET)
  await ui.click('添加')
  expect(ui.status()).toContain('Smart Flash 没接上')
  await ui.click('取消')
  for (const r of roots.splice(0)) act(() => r.unmount())
  document.body.innerHTML = ''
  const again = await open(dsh.api)
  // The only offer is a third route; the half-added opencode-go-2 cannot be bound from here.
  expect(again.fields()[1]!.value, 'reopening should offer to finish OpenCode Go 2, not start OpenCode Go 3').toBe('OpenCode Go 2')
})

it('multi-protocol provider: models on another protocol are named as not carried over', async () => {
  const dsh = fakeDsh({
    providers: { acme: { apiKeyEnv: 'ACME_API_KEY' } },
    rows: [{ provider: 'acme', displayName: 'Acme', settingsNs: 'llm-pi-ai' }],
    catalog: () => ({ models: [
      { id: 'a1', name: 'Acme One', api: 'openai-completions', baseURL: 'https://acme.example/v1' },
      { id: 'a2', name: 'Acme Two', api: 'openai-completions', baseURL: 'https://acme.example/v1' },
      { id: 'c1', name: 'Acme Claude', api: 'anthropic-messages', baseURL: 'https://acme.example/anthropic' },
    ] }),
  })
  const ui = await open(dsh.api, 'acme')
  expect(ui.el.textContent).toContain('2 个模型')
  expect(ui.el.textContent).toContain('这些模型的协议不同，没复制过来：Acme Claude')
  expect(ui.el.textContent).not.toContain('Smart Flash')
})

it('[缺陷] with no open conversation a multi-protocol provider reads as "address unreadable" instead of saying to open one', async () => {
  const dsh = fakeDsh({
    providers: { acme: { apiKeyEnv: 'ACME_API_KEY' } },
    rows: [{ provider: 'acme', displayName: 'Acme', settingsNs: 'llm-pi-ai' }],
    catalog: () => { throw Error('NO_OPEN_SESSION') },
  })
  const ui = await open(dsh.api, 'acme')
  expect(ui.el.textContent, 'the cause is no open conversation, not the provider').not.toContain('读不到这家的地址或模型')
})

it('key reference matches the native Models page derivation for generated routes (so native delete clears it)', () => {
  const native = (provider: string) => `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
  for (const route of ['opencode-go-2', 'ollama-cloud-3', 'acme-2']) expect(keyRefOf(route)).toBe(native(route))
  // A digit-leading route too: no K_ prefix any more, the native page derives the same 9ROUTER_2_API_KEY.
  expect(keyRefOf('9router-2')).toBe(native('9router-2'))
  const source: AccountSource = { route: 'opencode-go', displayName: 'OpenCode Go', subscription: 'go', profile: { apiKeyEnv: 'OPENCODE_API_KEY', models: [{ id: FLASH }] } }
  expect(planAccount(source, { name: 'OpenCode Go 2', route: 'opencode-go-2' }, undefined).profile.apiKeyEnv).toBe('OPENCODE_GO_2_API_KEY')
})

it('writes DOM snapshot pages of the dialog states for visual review (tmp/0216/k02/dialog-*.html)', async () => {
  const { readFileSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = join(process.cwd(), '..', 'tmp', '0216', 'k02')
  mkdirSync(dir, { recursive: true })
  const css = readFileSync(join(process.cwd(), 'subscription', 'client.css'), 'utf8')
  const page = (name: string, scheme: 'light' | 'dark') => writeFileSync(join(dir, `dialog-${name}-${scheme}.html`),
    `<!doctype html><meta charset="utf-8"><title>K02 ${name}</title><style>:root{color-scheme:${scheme}}body{margin:0;min-height:100vh;background:${scheme === 'dark' ? '#1e1f22' : '#f6f6f7'}}${css}</style>`
    + `<body data-theme="${scheme}">${document.body.innerHTML}</body>`)
  let fail = true
  const dsh = fakeDsh({ failSet: () => fail })
  const ui = await open(dsh.api)
  for (const s of ['light', 'dark'] as const) page('1-open', s)
  ui.setKey(SECRET)
  await ui.click('添加')
  for (const s of ['light', 'dark'] as const) page('2-key-failed', s)
  fail = false
  await ui.click('只重试密钥')
  for (const s of ['light', 'dark'] as const) page('3-done', s)
  expect(document.body.innerHTML).not.toContain(SECRET)
})

it('[缺陷] the Host cannot load the pi-ai model catalog, so catalog providers fall to "address unreadable"', async () => {
  const { runAccountCommand } = await import('../../../../subscription/accounts.ts')
  const answer = await runAccountCommand({ kind: 'accountCatalog', provider: 'opencode-go' },
    { read: () => { throw Error('unused') }, check: () => {}, save: () => {} })
  // `@earendil-works/pi-ai/models` is not resolvable from subscription/ (ERR_MODULE_NOT_FOUND), so every answer is null…
  expect((answer as { models: unknown }).models, 'the catalog the dialog copies models from must load').not.toBeNull()
})

it('…and with no catalog, a catalog provider whose profile only names its key cannot get a second account', () => {
  const source: AccountSource = { route: 'openai', displayName: 'OpenAI', profile: { apiKeyEnv: 'OPENAI_API_KEY' } }
  expect(() => planAccount(source, { name: 'OpenAI 2', route: 'openai-2' }, undefined)).toThrow('SOURCE_INCOMPLETE')
})
