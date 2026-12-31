// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { AddAccountDialog, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { click } from '../subscription-ui/fixture.tsx'

const STEP_GLOBAL = 'stepfun-step-plan-global'
const STEP_CN = 'stepfun-step-plan-cn'
const STEP_GLOBAL_URL = 'https://api.stepfun.ai/step_plan/v1'
let root: Root | undefined
let mount: HTMLDivElement | undefined
let operations: Mock<() => Promise<never>>[] = []

function forbiddenOperation(description: string) {
  const spy = vi.fn(async () => { throw Error(`Unexpected ${description}`) })
  operations.push(spy)
  return spy
}

function field<E extends HTMLElement = HTMLElement>(name: string) {
  return mount!.querySelector<E>(`[data-sfl="acc-${name}"]`)!
}

async function open(lang: 'zh' | 'en' = 'zh') {
  setLocale(lang)
  vi.stubGlobal('fetch', forbiddenOperation('network call'))
  const api: AccountsApi = {
    host: forbiddenOperation('host command'),
    remotes: {
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers: {} } }] } }),
        mutate: forbiddenOperation('settings write'),
      },
      credentials: { set: forbiddenOperation('credential write') },
    },
  }
  mount = document.body.appendChild(document.createElement('div'))
  root = createRoot(mount)
  await act(async () => root!.render(<AddAccountDialog api={api} subscriptions onClose={() => {}} />))
}

afterEach(() => {
  act(() => root?.unmount())
  mount?.remove()
  root = undefined
  mount = undefined
  resetLocaleForTests()
  vi.unstubAllGlobals()
  const completedOperations = operations
  operations = []
  for (const operation of completedOperations) expect(operation).not.toHaveBeenCalled()
})

async function input(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const select = element instanceof HTMLSelectElement
  const prototype = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}

const provider = () => field<HTMLSelectElement>('provider')
const search = (value: string) => input(field<HTMLInputElement>('search'), value)
const key = () => field<HTMLInputElement>('key')
const submit = () => field<HTMLButtonElement>('submit')

function expectCandidates(...routes: string[]) {
  const options = Array.from(provider().options, option => option.value).filter(Boolean)
  expect(options.sort()).toEqual(routes.sort())
}

async function expectAwaitingSelection() {
  expect(provider().value).toBe('')
  expect(key().disabled).toBe(true)
  expect(key().value).toBe('')
  expect(submit().disabled).toBe(true)
  await click(submit())
}

const codingUrls = [
  ['cn', 'https://coding.dashscope.aliyuncs.com/v1', 'https://bailian.console.aliyun.com/cn-beijing/subscription/coding-plan'],
  ['intl', 'https://coding-intl.dashscope.aliyuncs.com/v1', 'https://modelstudio.console.alibabacloud.com/ap-southeast-1/subscription/coding-plan'],
] as const

for (const lang of ['zh', 'en'] as const) {
  const zh = lang === 'zh'
  const hint = () => field('plan-limit')?.textContent
  const checkLimit = (region: string) => {
    expect(hint()).toContain('Coding Plan')
    expect(hint()).toMatch(zh ? /交互式编程工具/ : /interactive coding tools/i)
    expect(hint()).toMatch(zh ? /不支持|不能用于/ : /not supported|cannot use|does not support/i)
    expect(hint()).toContain(region === 'cn' ? zh ? '中国区' : 'China' : zh ? '国际区' : 'Global')
  }
  it.each(codingUrls)(lang + ' · identifies the %s Coding Plan without promoting it or offering a substitute', async (region, api, page) => {
    await open(lang)
    await input(key(), 'discard-on-search')
    for (const value of [api, page, api.slice(8), page + '/', api.replace('coding', 'CODING')]) {
      await search(value)
      await expectAwaitingSelection()
      expectCandidates()
      checkLimit(region)
      expect(field('search-custom')).toBeNull()
      expect(field('key-page')).toBeNull()
    }
    await click(field('mode-custom'))
    const url = field<HTMLInputElement>('custom-url')
    await input(field('name'), 'Local only')
    await input(field('custom-model'), 'qwen3.7-plus')
    await input(url, page)
    checkLimit(region)
    expect(field('detected').textContent).not.toMatch(/请选择推荐配置|请填写对话 API|Enter the chat API URL|Choose a preset/i)
    expect(key().disabled).toBe(true)
    await input(url, api)
    checkLimit(region)
    expect(url.value).toBe(api)
    expect(field('use-preset')).toBeNull()
    expect(key().disabled).toBe(false)
    await input(key(), 'synthetic-draft')
    await input(url, 'https://other.example/v1')
    expect(hint()).toBeUndefined()
    expect(key().value).toBe('')
  })

  it(lang + ' · keeps catalog identifiers regional and never invites a team key into the personal plan', async () => {
    await open(lang)
    for (const [id, region] of [['bailian-coding-cn', 'cn'], ['bailian-coding-global', 'intl']] as const) {
      await search(id)
      await expectAwaitingSelection()
      checkLimit(region)
    }
    for (const id of ['qwen-token-plan-cn', 'qwen-bailian-token-global']) {
      await search(id)
      await expectAwaitingSelection()
      expect(hint()).toMatch(zh ? /团队版/ : /Team/)
      expectCandidates()
    }
    await search('https://dashscope.aliyuncs.com/compatible-mode/v1')
    await expectAwaitingSelection()
    expect(field('search-empty').textContent).toMatch(zh ? /按量计费/ : /billed by usage/)
  })

  it(lang + ' · a new console page is never a chat URL, even if its final path is not in the catalog', async () => {
    await open(lang)
    await click(field('mode-custom'))
    await input(field('name'), 'New console')
    await input(field('custom-model'), 'local-only-model')
    for (const page of ['https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/team',
      'https://modelstudio.console.alibabacloud.com/ap-southeast-1/subscription/coding-plan/overview']) {
      await input(field('custom-url'), page)
      expect(hint()).toContain('Coding Plan')
      expect(key().disabled).toBe(true)
      expect(submit().disabled).toBe(true)
      expect(field('use-preset')).toBeNull()
    }
  })

  it(lang + ' · waits for the provider and edition even where only one listed result matches', async () => {
    await open(lang)
    for (const q of ['coding plan', 'Coding-Plan', '百炼', 'Bailian', '阿里云', 'qwen', '百炼 中国区',
      'https://bailian.console.aliyun.com', 'modelstudio.console.alibabacloud.com']) {
      await search(q)
      await expectAwaitingSelection()
      expect(hint(), q).toContain('Coding Plan')
      if (q === 'coding plan') expectCandidates('volcengine-ark-coding')
    }
    for (const q of ['百炼编程套餐', 'Bailian Coding Plan', 'bailian-coding-cn', '阿里云 Coding Plan']) {
      await search(q)
      await expectAwaitingSelection()
      expect(hint()).toMatch(zh ? /交互式编程工具/ : /interactive coding tools/i)
    }
    for (const q of ['百炼 团队版', 'qwen token plan team']) {
      await search(q)
      await expectAwaitingSelection()
      expect(hint()).toMatch(zh ? /团队版/ : /team/i)
    }
    await search('火山方舟')
    expect(hint()).toBeUndefined()
    await search('api.stepfun.ai')
    expectCandidates(STEP_GLOBAL)
    expect(hint()).toBeUndefined()
  })

  it(lang + ' · identifies personal Token Plan before key entry and keeps both regions distinct', async () => {
    await open(lang)
    for (const [base, route] of [
      ['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', 'qwen-token-plan-individual-cn'],
      ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'qwen-token-plan-individual'],
    ] as const) {
      await search(base)
      expectCandidates(route)
      await expectAwaitingSelection()
      await input(provider(), route)
      expect(hint()).toBeUndefined()
      const notice = field('edition')
      expect(notice.textContent).toMatch(zh ? /仅支持个人版/ : /Only the Personal plan/)
      expect(notice.textContent).toContain('Coding Plan')
      expect(notice.textContent).toContain('sk-sp-')
      expect(notice.compareDocumentPosition(key()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(field('target').textContent).toContain(base)
      expect(key().disabled).toBe(false)
      await input(key(), 'sk-sp-test-bailian-draft')
    }
  })

  it(lang + ' · never treats a different host, model or API path as a known Coding Plan endpoint', async () => {
    await open(lang)
    for (const value of ['https://coding.dashscope.aliyuncs.com.evil.example/v1',
      'https://other.example/coding.dashscope.aliyuncs.com/v1', 'qwen3.7-plus']) {
      await search(value)
      expect(hint()).toBeUndefined()
      expect(field('key-page')).toBeNull()
    }
    await search('https://coding.dashscope.aliyuncs.com/not-a-listed-path')
    await expectAwaitingSelection()
    expect(hint()).toMatch(zh ? /路径/ : /path/i)
    expect(hint()).not.toMatch(/这是百炼|This is Bailian|not-a-listed-path/i)
  })
}

it('trims and case-folds a bare StepFun API hostname, waits for a choice, and clears the draft key when the hostname changes', async () => {
  await open()
  await search('  API.StepFun.AI  ')
  expectCandidates(STEP_GLOBAL)
  await expectAwaitingSelection()
  expect(field('details')).toBeNull()

  await input(provider(), STEP_GLOBAL)
  expect(provider().value).toBe(STEP_GLOBAL)
  expect(key().disabled).toBe(false)
  expect(field('plan-note').textContent).toContain('预付费')
  const details = field<HTMLDetailsElement>('details')
  await click(details.querySelector('summary')!)
  expect(details.open).toBe(true)
  expect(details.querySelector('dd')?.textContent).toBe(STEP_GLOBAL_URL)
  expect(details.textContent).toContain('推荐模型')
  expect(details.textContent).toContain('deepseek-v4.1-flash')
  expect(field('key-page').querySelector('a')?.href).toBe('https://platform.stepfun.ai/step-plan')

  await input(key(), 'synthetic-draft-key')
  expect(key().value).toBe('synthetic-draft-key')
  await search('api.stepfun.com')
  expectCandidates(STEP_CN)
  await expectAwaitingSelection()
  await input(provider(), STEP_CN)
  expect(provider().value).toBe(STEP_CN)
  expect(key().value).toBe('')
})

it('lists all three MiMo regions from their shared website domain', async () => {
  await open()
  await search('mimo.mi.com')
  expectCandidates('xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams')
  await expectAwaitingSelection()
  await input(provider(), 'xiaomi-token-plan-ams')
  expect(field('details').querySelector('dd')?.textContent).toBe('https://token-plan-ams.xiaomimimo.com/v1')
})

it.each([
  ['token-plan.maas.qianwenaiapi.com', 'qwen-token-plan-individual-cn'],
  ['token-plan.maas.qwencloudapi.com', 'qwen-token-plan-individual'],
])('requires an explicit choice and shows the shared-edition notice for %s', async (hostname, route) => {
  await open()
  await search(hostname)
  expectCandidates(route)
  await expectAwaitingSelection()
  await input(provider(), route)
  expect(provider().value).toBe(route)
  const notice = field('edition')
  expect(notice.textContent).toContain('个人版和团队版共用地址和密钥前缀')
  expect(notice.closest('details, [hidden]')).toBeNull()
  expect(key().disabled).toBe(false)
})

it('lists both reference plans for the shared Volcengine API hostname', async () => {
  await open()
  await search('ark.cn-beijing.volces.com')
  expectCandidates('volcengine-ark-agent', 'volcengine-ark-coding')
  await expectAwaitingSelection()
  await input(provider(), 'volcengine-ark-agent')
  expect(field('details').textContent).toContain('仅保存到 DSH')
})

it('keeps automatic selection for an ordinary provider name and rejects similar hostnames', async () => {
  await open()
  await search('StepFun Step Plan Global')
  expectCandidates(STEP_GLOBAL)
  expect(provider().value).toBe(STEP_GLOBAL)
  expect(key().disabled).toBe(false)

  for (const hostname of ['api.stepfun.ai.example', 'zenmux.ai.example']) {
    await search(hostname)
    expectCandidates()
    await expectAwaitingSelection()
    expect(field('search-empty')).toBeTruthy()
  }
})

it('passes a full HTTPS plan URL unchanged through the existing custom entry', async () => {
  await open()
  await search(STEP_GLOBAL_URL)
  expectCandidates(STEP_GLOBAL)
  expect(field('search-empty')).toBeNull()
  await expectAwaitingSelection()
  await click(field('search-custom'))
  expect(field<HTMLInputElement>('custom-url').value).toBe(STEP_GLOBAL_URL)
  expect(field('provider')).toBeNull()
  expect(submit().disabled).toBe(true)
  await click(field('use-preset'))
  expect(provider().value).toBe(STEP_GLOBAL)
  expect(field('details').querySelector('dd')?.textContent).toBe(STEP_GLOBAL_URL)
})

const GO_CONSOLE = 'https://opencode.ai/console'
const GO_KEY_GUIDE = 'https://opencode.ai/docs/console/api/#personal-api-keys'
const GO_API = 'https://opencode.ai/inference/go/openai/v1'

async function expectPresetDestination(route: string, endpoint: string) {
  await input(provider(), route)
  expect(provider().value).toBe(route)
  expect(key().disabled).toBe(false)
  expect(key().value).toBe('')
  expect(field('details').querySelector('dd')?.textContent).toBe(endpoint)
}

it.each([
  [GO_CONSOLE, 'opencode-go', GO_API],
  ['ollama.com/settings/keys', 'ollama-cloud', 'https://ollama.com/v1'],
  [GO_KEY_GUIDE, 'opencode-go', GO_API],
  ['www.opencode.ai', 'opencode-go', GO_API],
  ['opencode.ai/', 'opencode-go', GO_API],
])('requires an explicit preset choice for %s and shows the selected API address', async (query, route, endpoint) => {
  await open()
  await search(query)
  expectCandidates(route)
  await expectAwaitingSelection()
  expect(field('details')).toBeNull()
  expect(field('search-custom')).toBeNull()
  await expectPresetDestination(route, endpoint)
})

it('offers all three MiMo regions on their shared key guide and uses the selected region API', async () => {
  await open()
  await search('https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access')
  expectCandidates('xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams')
  await expectAwaitingSelection()
  for (const region of ['cn', 'sgp', 'ams']) {
    await expectPresetDestination(`xiaomi-token-plan-${region}`, `https://token-plan-${region}.xiaomimimo.com/v1`)
  }
})

it('clears a draft key and requires a new choice when the next catalog page offers the same preset', async () => {
  await open()
  await search(GO_CONSOLE)
  await expectPresetDestination('opencode-go', GO_API)
  await input(key(), 'synthetic-draft-key')
  expect(key().value).toBe('synthetic-draft-key')

  await search(GO_KEY_GUIDE)
  expectCandidates('opencode-go')
  await expectAwaitingSelection()
  await expectPresetDestination('opencode-go', GO_API)
})

it('clears the key when only the path case changes and the page no longer matches', async () => {
  await open()
  await search(GO_CONSOLE)
  await expectPresetDestination('opencode-go', GO_API)
  await input(key(), 'synthetic-draft-key')
  await search('https://opencode.ai/Console')
  expectCandidates()
  await expectAwaitingSelection()
  expect(key().value).toBe('')
  await click(field('search-custom'))
  expect(field<HTMLInputElement>('custom-url').value).toBe('https://opencode.ai/Console')
})

it('leaves the custom API address empty when a known console page was pasted', async () => {
  await open()
  await search(GO_CONSOLE)
  await click(field('mode-custom'))
  expect(field<HTMLInputElement>('custom-url').value).toBe('')
  expect(key().disabled).toBe(true)
  expect(submit().disabled).toBe(true)
})

it.each([
  [GO_API, GO_API],
  ['https://api.example.test/v1', 'https://api.example.test/v1'],
  ['https://opencode.ai/console/unknown', 'https://opencode.ai/console/unknown'],
  ['https://opencode.ai.example/console', 'https://opencode.ai.example/console'],
  ['https://opencode.ai/console?extra=1', ''],
])('uses the existing custom entry for %s', async (query, address) => {
  await open()
  await search(query)
  if (query === GO_API) {
    expectCandidates('opencode-go')
    expect(field('search-empty')).toBeNull()
  } else expectCandidates()
  await expectAwaitingSelection()
  await click(field('search-custom'))
  expect(field<HTMLInputElement>('custom-url').value).toBe(address)
  expect(field('provider')).toBeNull()
  expect(submit().disabled).toBe(true)
})
