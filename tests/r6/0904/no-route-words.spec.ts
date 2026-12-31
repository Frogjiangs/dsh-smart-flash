/** No subscription can take the message: the chat says which of these it is, and what to do. Nothing added yet, switched off,
 * not confirmed, or not a prepaid account. Every install starts with a Go and an Ollama row that are on, and those alone
 * are no account. Real router, provider matching and wording. The accounts, their keys and the usage pages are made up. */
import { afterEach, describe, expect, it } from 'vitest'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { OFFICIAL_BALANCE_ROUTE, createChannelRegistry } from '../../../subscription/channels.ts'
import { failureOf } from '../../../subscription/endings.ts'
import { safeFailure } from '../../../subscription/failures.ts'
import { routeProfile } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'

const QWEN = 'qwen-token-plan-individual-cn', STEP = 'stepfun-step-plan-global'
const MENU = '请点输入栏的闪电，到「管理线路和账号」'
const UNSET = '还没加订阅账号。请点输入栏的闪电，加一个 OpenCode Go 或 Ollama Cloud 账号。'
const OFF = `没有开着的订阅账号。${MENU}打开一个。`
const CONFIRM = `订阅账号还没确认。${MENU}勾上它的确认。`
const POSTPAID = '订阅账号没通过预付费核实，暂时不用它。请到服务商那里核对账号类型，换成预付费后再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。'
const UNPROVEN = '订阅账号还没通过核实，暂时不用它。请点输入栏的闪电，点右上角「刷新用量」，还是不行就到「管理线路和账号」看它的提示。'
const ABSENT = '现在开着的账号都没有这个模型。请在「设置 → 模型」给账号加上它，或者在模型菜单换一个。'
const UNFIT = `没有线路能接这条消息。${MENU}再打开一条订阅线路。`

type Reading = 'prepaid' | 'postpaid' | 'down'
const GO = { apiKeyEnv: 'GO_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: 'deepseek-v4.1-flash' }] }
const OFFICIAL = { apiKeyEnv: 'OFFICIAL_KEY', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', models: [{ id: 'deepseek-flash' }] }
const keyName = (ref: string) => 'KEY_' + ref.toUpperCase().replaceAll('-', '_')
const open: Lines[] = []
afterEach(() => { for (const l of open.splice(0)) l.dispose() })

/** One DSH with the two rows every install has. `go`: a real Go account behind its row. `add`: plans linked under a name of the user's. */
function desk({ go = false, add = [], off = [], locked = false }: { go?: boolean; add?: string[]; off?: string[]; locked?: boolean } = {}) {
  const providers: Record<string, unknown> = { deepseek: OFFICIAL, ...go ? { 'opencode-go': GO } : {} }
  const keys: Record<string, string | undefined> = {}
  const plan: EndpointPlan = structuredClone(defaultEndpoints())
  for (const route of add) {
    const p = getCatalogProfile(route)!, ref = 'zhang-' + route, env = keyName(ref)
    providers[ref] = { apiKeyEnv: env, api: p.api, baseURL: p.exactBases[0], models: [{ id: p.supportedModelIds[0] }] }
    keys[ref] = 'secret-' + ref
    plan.groups.push({ id: 'g-' + route, route, label: '张三的账号', limit: 2 })
    plan.endpoints.push({ id: route, route, group: 'g-' + route, label: '张三的账号', limit: 2, enabled: true, providerRef: ref })
  }
  for (const e of plan.endpoints) if (locked || off.includes(e.route)) e.enabled = false
  let kept = plan, reading: Reading = 'prepaid'
  const registry = createChannelRegistry(() => providers as never, () => kept.endpoints as never)
  const target = (ep: never, model?: string) => {
    const { target: t } = routeProfile(() => providers as never, ep, registry, undefined, model === undefined ? undefined : () => undefined)
    return { ...t, provider: t.ref }
  }
  const lines = new Lines({
    registry, target,
    store: { unreadable: locked, read: () => structuredClone(kept), save: (next: EndpointPlan) => structuredClone(kept = { ...structuredClone(next), revision: kept.revision + 1 }) },
    keyStamp: async (ep: { providerRef?: string }) => keys[ep.providerRef!],
    check: async (ep: { route: string; group: string }) => {
      const read = { ...target(ep as never), account: ep.group, checkedAt: Date.now() }
      if (ep.route !== STEP) return { ...read, eligible: true, quotaUnknown: true }
      if (reading !== 'prepaid') throw Error(reading === 'postpaid' ? 'BILLING_DENIED' : 'SERVICE_HTTP_503')
      return { ...read, eligible: true, quotaUnknown: true, prepaid: true }
    },
  } as never)
  open.push(lines)
  lines.trackBindings(rows => rows.filter(e => e.providerRef).map(e => ({ id: e.id, provider: e.providerRef!, route: e.route, ref: keyName(e.providerRef!) })))
  let n = 0
  const send = (options: object = {}) => lines.acquire('chat-' + ++n, new AbortController().signal, undefined, undefined, { until: Date.now(), ...options })
  return {
    lines, keys, providers, send,
    async read(next: Reading) { reading = next; await lines.refresh() },
    edit(change: (plan: EndpointPlan) => void) { const next = structuredClone(lines.endpointPlan()); change(next); lines.save(next) },
    /** What the chat says, in both languages. It never names an account, a key or a provider entry. */
    async says(options?: object) {
      const error = await send(options).then(seat => { seat.finish({ state: 'unsent' }); throw Error('it was taken by ' + seat.route) }, (e: Error & { code?: string }) => e)
      expect(error.code, error.message).toBe('SMART_FLASH_LIVE_NO_ROUTE')
      const [zh, en] = (['zh', 'en'] as const).map(l => safeFailure(failureOf(error), [], [], l).message)
      expect(en).not.toMatch(/[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/)
      expect(zh! + en!).not.toMatch(/张三|zhang|secret|KEY_/)
      return zh
    },
    english: async () => safeFailure(failureOf(await send().catch(e => e)), [], [], 'en').message,
  }
}

describe('Nothing added yet', () => {
  it('the two rows of a new install are on, with no account behind them', async () => {
    const d = desk()
    expect(d.lines.endpointPlan().endpoints.map(e => [e.route, e.enabled])).toEqual([['go', true], ['ollama', true], ['official', false]])
    expect(await d.says()).toBe(UNSET)
  })
  it('switching those rows off or removing them does not make them accounts to switch on', async () => {
    expect(await desk({ off: ['go', 'ollama'] }).says()).toBe(UNSET)
    const d = desk()
    d.edit(p => { p.endpoints = []; p.groups = [] })
    expect(await d.says()).toBe(UNSET)
  })
  it('the only account was deleted in DSH', async () => {
    const d = desk({ go: true })
    delete d.providers['opencode-go']
    expect(await d.says()).toBe(UNSET)
  })
})

describe('Added, and not in use', () => {
  it('the only Go account is switched off, the empty Ollama row is still on', async () => {
    const d = desk({ go: true, off: ['go'] })
    expect(await d.says()).toBe(OFF)
    d.edit(p => { p.endpoints.find(e => e.route === 'go')!.enabled = true })
    ;(await d.send()).finish({ state: 'unsent' })
  })
  it('a personal Bailian plan waits for its confirmation, and again once that is withdrawn', async () => {
    const d = desk({ add: [QWEN] })
    expect(await d.says()).toBe(CONFIRM)
    await d.lines.setOverageConsent(QWEN, true)
    await d.lines.refresh()
    ;(await d.send()).finish({ state: 'unsent' })
    await d.lines.setOverageConsent(QWEN, false)
    expect(await d.says()).toBe(CONFIRM)
  })
  it('switched off before it was ever confirmed: it has to be switched on first', async () => {
    expect(await desk({ add: [QWEN], off: [QWEN] }).says()).toBe(OFF)
  })
  it('its address in DSH is no longer the one of the plan, or its key is gone: confirming is not the way out', async () => {
    const d = desk({ add: [QWEN] }), ref = 'zhang-' + QWEN, row = d.providers[ref] as { baseURL: string }
    d.providers[ref] = { ...row, baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
    expect(await d.says()).toBe('账号的地址、接口或密钥配置与套餐不符。请到 DSH「设置 → 模型」核对。若更换了地区，在「管理线路和账号」移除原绑定，再从「已有账号」重新接入。')
    expect(await d.english()).toMatch(/URL.*Settings.*Models.*changed regions.*reconnect from Saved/)
    d.providers[ref] = row
    await d.lines.setOverageConsent(QWEN, true)
    d.keys[ref] = undefined
    d.lines.accountsChanged(keyName(ref))
    await d.lines.refresh()
    expect(await d.says()).toBe(UNPROVEN)
  })
  it('settings that cannot be read give every row off: nobody is told to add an account again', async () => {
    expect(await desk({ locked: true }).says()).toBe(OFF)
  })
})

describe('StepFun global takes prepaid accounts only', () => {
  it('found not to be prepaid: says so before and after the confirmation, which cannot help', async () => {
    const d = desk({ add: [STEP] })
    await d.read('postpaid')
    expect(await d.says()).toBe(POSTPAID)
    await d.lines.setOverageConsent(STEP, true)
    await d.read('postpaid')
    expect(await d.says()).toBe(POSTPAID)
    expect(await d.english()).toBe('The subscription account did not pass the prepaid check and is not used. Check the account type with the provider. After switching it to prepaid, open the lightning menu, click "Refresh usage" in the top-right, and try again.')
    await d.read('prepaid')
    ;(await d.send()).finish({ state: 'unsent' })
    await d.read('postpaid')
    expect(await d.says(), 'it was prepaid before').toBe(POSTPAID)
  })
  it('its account page is down: not called postpaid, and not called missing', async () => {
    const d = desk({ add: [STEP] })
    await d.read('down')
    expect(await d.says(), 'confirming is still the first step').toBe(CONFIRM)
    await d.lines.setOverageConsent(STEP, true)
    await d.read('down')
    expect(await d.says()).toBe(UNPROVEN)
    expect(await d.english()).toBe('The subscription account has not been verified yet and is not used. Open the lightning menu and click "Refresh usage" in the top-right. If that does not help, check the account under Manage routes & accounts.')
  })
})

describe('Several accounts', () => {
  it('names the step nearest to a reply', async () => {
    expect(await desk({ go: true, off: ['go'], add: [QWEN] }).says(), 'Go off, Bailian not confirmed').toBe(CONFIRM)
    const d = desk({ go: true, off: ['go'], add: [STEP] })
    await d.read('postpaid')
    expect(await d.says(), 'Go off, StepFun not prepaid').toBe(POSTPAID)
    d.edit(p => { p.endpoints.find(e => e.route === STEP)!.enabled = false })
    expect(await d.says(), 'both off').toBe(OFF)
  })
  it('one that works takes the message, whatever the others wait for', async () => {
    const d = desk({ go: true, add: [QWEN, STEP] })
    await d.read('postpaid')
    const seat = await d.send()
    expect(seat.route).toBe('go')
    seat.finish({ state: 'unsent' })
    expect(await d.says({ excludeEndpoints: ['go'] }), 'it refused this very message').toBe(UNFIT)
  })
  it('a task kept to Go and Ollama is not told to confirm a plan it may not use', async () => {
    const workRoutes = new Set(['go', 'ollama'])
    expect(await desk({ add: [QWEN] }).says({ workRoutes, subscriptionOnly: true })).toBe(UNSET)
    expect(await desk({ go: true, off: ['go'], add: [QWEN] }).says({ workRoutes, subscriptionOnly: true })).toBe(OFF)
  })
  it('the official balance is no subscription account, on or off', async () => {
    const d = desk()
    d.edit(p => { p.groups.push({ id: 'pay', route: OFFICIAL_BALANCE_ROUTE, label: 'x', limit: 1 } as never)
      p.endpoints.push({ id: 'pay', route: OFFICIAL_BALANCE_ROUTE, group: 'pay', label: 'x', limit: 1, enabled: false } as never) })
    expect(await d.says()).toBe(UNSET)
    d.edit(p => { Object.assign(p.endpoints.find(e => e.id === 'pay')!, { enabled: true, paidApproved: true }) })
    expect(await d.says({ subscriptionOnly: true })).toBe(UNSET)
  })
})

it('another model: an open account without it, no open account, no account', async () => {
  const model = 'deepseek-v4.1-pro'
  expect(await desk({ go: true }).says({ model })).toBe(ABSENT)
  expect(await desk({ add: [QWEN] }).says({ model }), 'confirming would not bring the model').toBe(ABSENT)
  expect(await desk({ go: true, off: ['go'] }).says({ model })).toBe(OFF)
  expect(await desk().says({ model })).toBe(UNSET)
})

describe('Why an existing subscription is unavailable after an address change', () => {
  it.each([
    ['extra slash', { baseURL: GO.baseURL + '//' }, /地址.*斜杠.*设置.*模型/, /URL.*slash.*Settings.*Models/i],
    ['address format', { baseURL: GO.baseURL.replace('https', 'HTTPS') }, /地址.*小写/, /URL.*lowercase/i],
    ['model override', { models: [{ ...GO.models[0], baseURL: 'https://unrelated.invalid/private' }] }, /模型.*地址.*备份.*baseURL/, /model.*URL.*back up.*baseURL/i],
  ] as const)('explains %s without exposing the configured address and recovers in place', async (_name, change, zh, en) => {
    const d = desk({ go: true })
    d.providers['opencode-go'] = { ...GO, ...change }
    d.lines.invalidateProviders()
    const words = await d.says()
    const english = await d.english()
    expect(words).toMatch(zh)
    expect(english).toMatch(en)
    expect(words! + english).not.toMatch(/opencode\.|\.invalid|private|GO_KEY|UNAPPROVED|reconnect|重新接入/)
    const status = d.lines.view('chat').endpoints.find(e => e.route === 'go')
    expect(status?.status?.bindingMismatch).toBe(true)
    expect(status?.reason).toMatch(/地址/)
    expect(status?.reason).not.toMatch(/密钥|\.invalid/)
    d.providers['opencode-go'] = GO
    d.lines.invalidateProviders()
    await d.lines.refresh()
    const seat = await d.send()
    expect(seat.route).toBe('go')
    seat.finish({ state: 'unsent' })
  })
})
