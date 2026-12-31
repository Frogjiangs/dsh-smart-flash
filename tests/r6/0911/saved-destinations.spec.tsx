// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { accountsPlugin } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { GO_CHAT_URL, GO_FLASH_MODEL, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL } from '../../../subscription/profiles/builtin.ts'
import { cleanups, click, makeView, mountDock, setViewport } from '../subscription-ui/fixture.tsx'

type Locale = 'zh' | 'en'
type Model = { id: string; api?: string; baseURL?: string }
type Provider = { displayName: string; baseURL: string; api?: string; models: Model[] }
type Destination = Pick<Provider, 'baseURL' | 'api' | 'models'>
const go = 'opencode-go'
const ollama = 'ollama-cloud'
const bailian = 'qwen-token-plan-individual-cn'
const complete = 'fixture-independent'
const partial = 'fixture-incomplete'
const editedGo: Provider = {
  displayName: 'OpenCode Go',
  baseURL: 'https://go-copy.example.com/anthropic/v1',
  api: 'anthropic-messages',
  models: [{ id: 'fixture-go-model' }],
}
const editedOllama: Provider = {
  displayName: 'Ollama Cloud',
  baseURL: 'https://ollama-copy.example.com/openai/v1',
  api: 'openai-responses',
  models: [{ id: 'fixture-ollama-model' }],
}
const independent: Provider = {
  displayName: 'OpenCode Go',
  baseURL: 'https://independent.example.com/messages/v1',
  api: 'anthropic-messages',
  models: [{ id: 'fixture-alias-model', baseURL: 'https://first-model.example.com/responses/v1', api: 'openai-responses' }],
}
const incomplete: Provider = {
  displayName: 'Fixture catalog completion',
  baseURL: 'https://owner.example.com/openai/v1',
  models: [{ id: 'fixture-model-kept' }],
}
const alternateBailian: Provider = {
  displayName: 'Fixture Bailian',
  baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  api: 'openai-completions',
  models: [{ id: 'qwen4-max' }, { id: 'deepseek-v4.1-flash-1214' }],
}
const protocols: Record<string, RegExp> = {
  'openai-completions': /OpenAI Chat Completions|openai-completions/i,
  'openai-responses': /OpenAI Responses|openai-responses/i,
  'anthropic-messages': /Anthropic Messages|anthropic-messages/i,
}
const overrideNotice: Record<Locale, RegExp> = {
  zh: /(?:首个|首项|第一|模型).{0,50}(?:覆盖|覆写|另有|另设|独立|单独|自己的|不同的)|(?:覆盖|覆写|另有|另设|独立|单独).{0,50}(?:地址|协议)/u,
  en: /(?:first|model).{0,70}(?:override|separate|its own|different address|different protocol)|(?:override|separate).{0,70}(?:address|protocol|endpoint|URL)/i,
}

const field = <T extends HTMLElement = HTMLElement>(marker: string, within: ParentNode = document) =>
  within.querySelector<T>('[data-sfl="' + marker + '"]')
const dialog = () => field('add-account-dialog')!
const ok = <T,>(value: T) => ({ ok: true as const, value })

afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function press(marker: string, within: ParentNode = dialog()) {
  const button = field<HTMLButtonElement>(marker, within)
  expect(button, marker).toBeTruthy()
  expect(button!.disabled, marker).toBe(false)
  await click(button!)
}

async function input(marker: string, next: string) {
  const el = field<HTMLInputElement | HTMLSelectElement>(marker, dialog())!
  expect(el, marker).toBeTruthy()
  expect(el.disabled, marker).toBe(false)
  const select = el instanceof HTMLSelectElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, next)
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
  expect(el.value, marker).toBe(next)
}

/** Read visible text in the form's reading order before the key control, with details still folded. */
function instructionsBefore(key: HTMLInputElement) {
  const walker = document.createTreeWalker(dialog(), NodeFilter.SHOW_TEXT)
  const visible: string[] = []
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (!(node.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING)) break
    const parent = node.parentElement
    if (!parent || parent.closest('[hidden], [aria-hidden="true"], select, script, style')) continue
    const details = parent.closest<HTMLDetailsElement>('details:not([open])')
    if (details && !parent.closest('summary')) continue
    visible.push(node.textContent ?? '')
  }
  return visible.join(' ').replace(/\s+/g, ' ').trim()
}

async function open(lang: Locale, providers: Record<string, Provider>, options: {
  manageRoute?: 'go' | 'ollama'; catalog?: Record<string, Model[]>
} = {}) {
  setLocale(lang)
  setViewport(1024, 720)
  const settings = Object.fromEntries(Object.entries(providers).map(([id, profile], index) =>
    [id, { ...structuredClone(profile), apiKeyEnv: 'SAVED_DESTINATION_TEST_' + index }]))
  const refs = new Set(Object.values(settings).map(profile => profile.apiKeyEnv))
  const destinations: Destination[] = []
  const unexpectedHost = vi.fn()
  const keyWrite = vi.fn(() => { throw Error('Credential writes are disabled in this test') })
  const fetch = vi.fn(() => { throw Error('Network is disabled in this test') })
  vi.stubGlobal('fetch', fetch)
  accountsPlugin.apply({
    remote: { $host: { isLoopback: true },
      settings: {
        describe: async () => ok({ namespaces: [{ ns: 'llm-pi-ai', revision: 1, user: { providers: settings }, value: { providers: settings } }] }),
        mutate: async (_ns: string, changes: { path: string[]; value: Destination }[]) => {
          expect(changes).toHaveLength(1)
          expect(changes[0]!.path[0]).toBe('providers')
          const { baseURL, api, models } = changes[0]!.value
          destinations.push(structuredClone({ baseURL, api, models }))
          // Observe the save plan without modifying the account or reaching the credential API.
          return { ok: false, error: { code: 'settings/conflict' } }
        },
      },
      credentials: {
        describe: async (requested: string[]) => ok(Object.fromEntries(requested.map(ref => [ref, { configured: refs.has(ref) }]))),
        set: keyWrite,
      },
      llm: { listConfigurableProviders: async () => ok(Object.entries(settings).map(([provider, profile]) => ({
        provider, displayName: profile.displayName, settingsNs: 'llm-pi-ai',
      }))) },
    },
    fiber: {}, get: () => ({ request: async (_id: string, command: { kind: string; provider: string; inspectAddition?: boolean }) => {
      if (command.kind === 'accountCatalog' && !command.inspectAddition)
        return ok({ models: options.catalog?.[command.provider] ?? null })
      unexpectedHost(command.kind)
      throw Error('Unexpected account action')
    } }),
    sessions: { list: { getSnapshot: () => ({ ids: ['isolated-destination-panel'] }) } },
    effect: (subscribe: () => () => void) => { cleanups.push(subscribe()) }, slots: { inject() {} },
  } as never)

  const dock = await mountDock(document.body, makeView())
  await click(dock.trigger())
  const panel = dock.panel()!
  if (options.manageRoute) {
    await press('endpoints', panel)
    const route = panel.querySelector('[data-sfl-parent="' + options.manageRoute + '"]')!
    expect(route).toBeTruthy()
    await press('add-account', route)
  } else {
    await press('home-add-account', panel)
  }
  function expectNoSideEffects() {
    expect(keyWrite).not.toHaveBeenCalled()
    expect(unexpectedHost).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(dock.sent.every(command => command.kind === 'read')).toBe(true)
  }
  return {
    expectNoSideEffects,
    inspectBeforeKey() {
      const key = field<HTMLInputElement>('acc-key', dialog())!
      expect(key.value).toBe('')
      expect(destinations).toHaveLength(0)
      expectNoSideEffects()
      return instructionsBefore(key)
    },
    async observeSave() {
      const key = field<HTMLInputElement>('acc-key', dialog())!
      expect(key.disabled).toBe(false)
      expect(key.value).toBe('')
      expect(dialog().textContent).not.toContain('SAVED_DESTINATION_TEST_')
      expect(destinations).toHaveLength(0)
      expectNoSideEffects()
      const preview = instructionsBefore(key)
      await input('acc-key', 'sk-' + 'sp-' + 'fixture-placeholder')
      await press('acc-submit')
      expect(destinations).toHaveLength(1)
      expectNoSideEffects()
      return { preview, saved: destinations[0]! }
    },
  }
}

function expectDestination(preview: string, saved: Destination) {
  expect(preview, 'address must be visible before the key').toContain(saved.baseURL)
  expect(preview, 'protocol must be visible before the key').toMatch(protocols[saved.api!]!)
  expect(preview, 'first saved model must be visible before the key').toContain(saved.models[0]!.id)
}

for (const lang of ['zh', 'en'] as const) {
  it.each([
    ['nano-gpt.com', 'nanogpt-subscription', 'https://api.nano-gpt.com/api/v1'],
    ['zenmux.ai', 'zenmux-builder', 'https://zenmux.ai/api/v1'],
    ['ollama.com', 'ollama-cloud', 'https://ollama.com/v1'],
  ])(lang + ' · shows both the saved Messages root and the separate Chat preset for %s', async (site, route, base) => {
    const original = { displayName: 'My old account', api: 'anthropic-messages', baseURL: 'https://' + site, models: [{ id: 'local-model' }] }
    const f = await open(lang, { [complete]: original })
    for (const url of [site, original.baseURL + '/']) {
      await input('acc-search', url)
      const picker = field<HTMLSelectElement>('acc-provider', dialog())!
      expect(picker.value).toBe('')
      expect(Array.from(picker.options, o => o.value).filter(Boolean).sort()).toEqual([route, complete].sort())
      expect([...picker.options].find(o => o.value === complete)!.textContent).toContain('DSH')
      expect(field<HTMLInputElement>('acc-key', dialog())!.disabled).toBe(true)
    }
    await input('acc-provider', route)
    const before = f.inspectBeforeKey()
    expect(before).toContain(base)
    expect(before).toContain('OpenAI Chat Completions')
    await input('acc-key', 'discard-this-draft')
    await input('acc-provider', complete)
    const savedPreview = f.inspectBeforeKey()
    expect(savedPreview).toContain(original.baseURL)
    expect(savedPreview).toContain('Anthropic Messages')
    expect(savedPreview).not.toContain(base)
    const result = await f.observeSave()
    expect(result.saved).toMatchObject({ baseURL: original.baseURL, api: original.api, models: original.models })
  })

  it(lang + ' · reveals the safe origin when copying a previous website root by name', async () => {
    const f = await open(lang, { [complete]: {
      displayName: 'Named copy', baseURL: 'https://nano-gpt.com', api: 'anthropic-messages', models: [{ id: 'name-a' }],
    } })
    await input('acc-search', 'Named copy')
    expect(f.inspectBeforeKey()).toContain('https://nano-gpt.com')
    expect(f.inspectBeforeKey()).toContain('Anthropic Messages')
  })

  it.each([
    ['nano-gpt.com', 'nanogpt-subscription', 'https://api.nano-gpt.com/api/v1'],
    ['zenmux.ai', 'zenmux-builder', 'https://zenmux.ai/api/v1'],
    ['ollama.com', 'ollama-cloud', 'https://ollama.com/v1'],
  ])(lang + ' · lets the user start again from a unique preset without moving the draft key (%s)', async (site, route, base) => {
    const f = await open(lang, { [complete]: {
      displayName: 'Previous web account', baseURL: 'https://' + site, api: 'anthropic-messages', models: [{ id: 'fixture-model' }],
    } })
    await input('acc-search', 'Previous web account')
    expect(f.inspectBeforeKey()).toContain('https://' + site)
    expect(field('acc-website-preset')?.textContent).toMatch(lang === 'zh' ? /推荐配置/ : /preset/i)
    await input('acc-key', 'draft-for-the-wrong-destination')
    field<HTMLButtonElement>('acc-website-preset')!.focus()
    await press('acc-website-preset')
    expect(document.activeElement).toBe(field('acc-key'))
    expect(field<HTMLInputElement>('acc-search')!.value).toBe('')
    expect(field<HTMLSelectElement>('acc-provider')!.value).toBe(route)
    expect(field('acc-website-preset')).toBeNull()
    expect(field('acc-dsh-only')).toBeNull()
    expect(f.inspectBeforeKey()).toContain(base)
    expect(field<HTMLInputElement>('acc-key')!.value).toBe('')
    f.expectNoSideEffects()
  })

  it.each(['https://ollama.com', 'https://nano-gpt.com/project', 'https://unlisted.example'])(
    lang + ' · never proposes an occupied preset or infers a new path from %s', async baseURL => {
      const f = await open(lang, { [ollama]: editedOllama, [complete]: {
        displayName: 'Other website', baseURL, api: 'anthropic-messages', models: [{ id: 'fixture-model' }],
      } })
      await input('acc-search', 'Other website')
      expect(field('acc-dsh-only')).toBeTruthy()
      expect(field('acc-website-preset')).toBeNull()
      f.expectNoSideEffects()
    })

  it(lang + ' · directs the official API to DSH instead of offering an unsavable custom address', async () => {
    const f = await open(lang, {})
    for (const query of ['api.deepseek.com', 'https://api.deepseek.com/v1']) {
      await input('acc-search', query)
      expect(field('acc-search-empty')?.textContent).toMatch(lang === 'zh' ? /按量.*设置.*模型/ : /billed by usage.*Settings.*Models/i)
      expect(field('acc-search-custom')).toBeNull()
      expect(field<HTMLInputElement>('acc-key')!.disabled).toBe(true)
      expect(field<HTMLSelectElement>('acc-provider')!.value).toBe('')
    }
    await press('acc-mode-custom')
    await input('acc-name', 'My account')
    await input('acc-custom-url', 'https://api.deepseek.com')
    expect(field('acc-detected')?.textContent).toMatch(lang === 'zh' ? /按量.*设置.*模型/ : /billed by usage.*Settings.*Models/i)
    expect(field('acc-custom-error')).toBeNull()
    expect(field<HTMLInputElement>('acc-key')!.disabled).toBe(true)
    expect(field<HTMLButtonElement>('acc-submit')!.disabled).toBe(true)
    f.expectNoSideEffects()
  })

  it(lang + ' · gives a usable next step when a saved provider already occupies the preset', async () => {
    const f = await open(lang, { [ollama]: editedOllama })
    await press('acc-mode-custom')
    await input('acc-custom-url', 'https://ollama.com')
    expect(field('acc-use-preset')).toBeNull()
    expect(field('acc-detected')?.textContent).not.toMatch(/请选择推荐配置|Choose a preset/i)
    expect(field('acc-detected')?.textContent).toMatch(/API/)
    expect(field<HTMLInputElement>('acc-key')!.disabled).toBe(true)
    f.expectNoSideEffects()
  })

  it(lang + ' · previews the actual OpenCode Go configuration when copying by supplier name', async () => {
    const f = await open(lang, { [go]: editedGo })
    await input('acc-search', 'OpenCode Go')
    const { preview, saved } = await f.observeSave()
    expect(saved).toMatchObject({ baseURL: GO_CHAT_URL, api: 'openai-completions',
      models: [{ id: GO_FLASH_MODEL }, { id: 'fixture-go-model' }] })
    expectDestination(preview, saved)
  })

  it(lang + ' · previews the actual Ollama configuration when copying from an existing route', async () => {
    const f = await open(lang, { [ollama]: editedOllama }, { manageRoute: 'ollama' })
    const { preview, saved } = await f.observeSave()
    expect(saved).toMatchObject({ baseURL: OLLAMA_CHAT_URL, api: 'openai-completions',
      models: [{ id: OLLAMA_FLASH_MODEL }, { id: 'fixture-ollama-model' }] })
    expectDestination(preview, saved)
  })

  it(lang + ' · distinguishes same-name suppliers before choosing a copy', async () => {
    const f = await open(lang, { [go]: editedGo, [complete]: independent })
    await input('acc-search', 'OpenCode Go')
    const provider = field<HTMLSelectElement>('acc-provider', dialog())!
    expect(field<HTMLInputElement>('acc-key', dialog())!.disabled).toBe(true)
    const options = [...provider.options].filter(option => option.value === go || option.value === complete)
    expect(options).toHaveLength(2)
    f.expectNoSideEffects()
    expect(options[0]!.label.trim()).not.toBe(options[1]!.label.trim())
  })

  it(lang + ' · previews a custom alias including its first-model destination or override notice', async () => {
    const f = await open(lang, { [complete]: independent })
    await input('acc-search', complete)
    const initial = f.inspectBeforeKey()
    expect(initial).toContain(new URL(independent.baseURL).origin)
    expect(initial).not.toContain(independent.baseURL)
    expect(initial).not.toContain(independent.models[0]!.id)
    expect(initial).not.toContain(independent.models[0]!.baseURL!)
    await press('acc-review-custom', dialog())
    expect(field('acc-review-custom', dialog())?.getAttribute('aria-expanded')).toBe('true')
    const { preview, saved } = await f.observeSave()
    expect(saved).toMatchObject({ baseURL: independent.baseURL, api: independent.api, models: independent.models })
    const first = saved.models[0]!
    expect.soft(preview.includes(first.baseURL!) || overrideNotice[lang].test(preview),
      'first-model address or override notice must be visible before the key').toBe(true)
    expectDestination(preview, saved)
  })

  it(lang + ' · previews the protocol supplied by the local catalog alongside preserved fields', async () => {
    const f = await open(lang, { [partial]: incomplete }, { catalog: {
      [partial]: [{ id: incomplete.models[0]!.id, api: 'openai-responses', baseURL: 'https://catalog.example.com/v1' }],
    } })
    await input('acc-search', partial)
    expect(f.inspectBeforeKey()).not.toContain(incomplete.models[0]!.id)
    await press('acc-review-custom', dialog())
    const { preview, saved } = await f.observeSave()
    expect(saved).toMatchObject({ baseURL: incomplete.baseURL, api: 'openai-responses', models: incomplete.models })
    expectDestination(preview, saved)
  })

  it(lang + ' · previews the first saved Bailian model as well as retaining the exact alternate address', async () => {
    const f = await open(lang, { [bailian]: alternateBailian })
    await input('acc-search', 'token-plan.maas.qianwenaiapi.com')
    expect(field<HTMLInputElement>('acc-key', dialog())!.disabled).toBe(true)
    await input('acc-provider', bailian)
    const { preview, saved } = await f.observeSave()
    expect(saved).toMatchObject({ baseURL: alternateBailian.baseURL, api: 'openai-completions', models: alternateBailian.models })
    expectDestination(preview, saved)
  })
}

const settingsModels: Record<Locale, RegExp> = {
  zh: /设置\s*(?:→|›|>)\s*模型/u,
  en: /Settings\s*(?:→|›|>)\s*Models/i,
}

for (const lang of ['zh', 'en'] as const) {
  it(lang + ' · flags later model overrides and never prints a hidden override from a different row', async () => {
    const route = 'fixture-multiple-models'
    const f = await open(lang, { [route]: {
      displayName: 'Multiple models', baseURL: independent.baseURL, api: 'openai-completions',
      models: [{ id: 'model-one' }, { id: 'model-two', baseURL: 'https://model.example.com/v1' }],
    } })
    await input('acc-search', route)
    await press('acc-review-custom', dialog())
    const preview = f.inspectBeforeKey()
    expect(preview).toContain('model-one')
    expect(preview).not.toContain('model.example.com')
    expect(preview).toMatch(lang === 'zh' ? /其他模型.{0,10}(?:单独|另有)/u : /other models?.{0,25}(?:separate|override)/i)
    expect(settingsModels[lang].test(preview)).toBe(true)
  })

  it(lang + ' · keeps saved path credentials and encoded parameter names out of a copied profile preview', async () => {
    const route = 'fixture-hidden-path'
    const segment = 'private-value-for-preview'
    const f = await open(lang, { [route]: {
      displayName: 'Saved endpoint', baseURL: 'https://provider.example.com/%74oken/' + segment,
      api: 'openai-completions', models: [{ id: 'model-one' }],
    } })
    await input('acc-search', route)
    const preview = f.inspectBeforeKey()
    expect(preview.includes(segment)).toBe(false)
    expect(settingsModels[lang].test(preview)).toBe(true)
  })

  it(lang + ' · keeps the preview with the chosen account and drops the typed key on a same-name change', async () => {
    const f = await open(lang, { [go]: editedGo, [complete]: independent })
    await input('acc-search', 'OpenCode Go')
    await input('acc-provider', complete)
    await press('acc-review-custom', dialog())
    expect(f.inspectBeforeKey()).toContain(independent.baseURL)
    await input('acc-key', 'fixture-to-clear')
    await input('acc-provider', go)
    const preview = f.inspectBeforeKey()
    expect(preview).toContain(GO_CHAT_URL)
    expect(preview).not.toContain(independent.baseURL)
    expect(preview).toMatch(lang === 'zh' ? /套餐默认地址和协议/u : /plan URL and protocol/i)
    await input('acc-provider', complete)
    expect(f.inspectBeforeKey()).not.toContain(independent.baseURL)
    expect(field('acc-review-custom', dialog())?.getAttribute('aria-expanded')).toBe('false')
  })

  it(lang + ' · shows a catalog model with a namespace without opening custom details', async () => {
    const id = 'deepseek/deepseek-v4.1-flash-1214'
    const f = await open(lang, { [complete]: { ...independent, models: [{ id }] } })
    await input('acc-search', complete)
    expect(f.inspectBeforeKey()).toContain(id)
    expect(f.inspectBeforeKey()).not.toContain(independent.baseURL)
    await press('acc-review-custom', dialog())
    expect(f.inspectBeforeKey()).toContain(independent.baseURL)
    await press('acc-review-custom', dialog())
    expect(f.inspectBeforeKey()).not.toContain(independent.baseURL)
  })

  it(lang + ' · warns about an unsafe saved URL without echoing its sign-in or query values', async () => {
    const user = 'fixture-signin-user'
    const password = 'fixture-signin-password'
    const queryValue = ['sk', 'sp', 'fixture-url-redaction-0123456789'].join('-')
    const route = 'fixture-private-url'
    const f = await open(lang, { [route]: {
      displayName: 'Fixture sensitive URL',
      baseURL: 'https://' + user + ':' + password + '@provider.example.com/v1?api_key=' + queryValue,
      api: 'openai-completions',
      models: [{ id: 'fixture-public-model' }],
    } })
    await input('acc-search', route)
    const preview = f.inspectBeforeKey()
    expect([user, password, queryValue].some(value => preview.includes(value)),
      'the preview must not echo the saved sign-in or query values').toBe(false)
    expect(settingsModels[lang].test(preview), 'the safety notice should point to model settings').toBe(true)
  })

  it(lang + ' · warns about a private model override without echoing its address or secret-shaped model ID', async () => {
    const privateHost = '192.168.1.7'
    const modelSecret = ['sk', 'sp', 'fixture-model-redaction-0123456789'].join('-')
    const route = 'fixture-private-model'
    const f = await open(lang, { [route]: {
      displayName: 'Fixture sensitive model',
      baseURL: 'https://provider.example.com/v1',
      api: 'openai-completions',
      models: [{ id: 'fixture-model/' + modelSecret, baseURL: 'https://' + privateHost + '/models/v1' }],
    } })
    await input('acc-search', route)
    const preview = f.inspectBeforeKey()
    expect([privateHost, modelSecret].some(value => preview.includes(value)),
      'the preview must not echo the private endpoint or an embedded key').toBe(false)
    expect(settingsModels[lang].test(preview), 'the safety notice should point to model settings').toBe(true)
  })
}
