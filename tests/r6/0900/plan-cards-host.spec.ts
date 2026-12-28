/** What the main panel shows of each plan while it cannot be used: a real DSH host, only the network is made up. A plan
 * that can also bill is not called a subscription until it is confirmed and freshly read, and its card used to vanish. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LiveView } from '../../../subscription/contracts.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { capacityOf, routesOf, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { accountStatus, quotaLines, stripLines } from '../../../subscription/client-quota.ts'
import * as Flash from '../../../subscription/index.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const HOUR = 3_600_000
const MINIMAX = 'minimax-m-plan-cn', STEPFUN = 'stepfun-step-plan-cn', CHUTES = 'chutes-subscription', TENCENT = 'tencent-tokenhub-personal', COMMAND = 'cmd'
const KEYS = { [MINIMAX]: 'sk-cp-fixture-1', [STEPFUN]: 'fixture-step', [CHUTES]: 'cpk_fixture.1', [TENCENT]: 'sk-tp-fixture1' }
const envOf = (id: string) => 'K_' + id.replaceAll('-', '_')
const page = { used: 10, down: false, balance: 0 }

/** The usage pages. An address that is not one of theirs fails the test: nothing here may reach a real service. */
function answer(host: string, path: string): Response {
  const now = Date.now(), iso = (ms: number) => new Date(now + ms).toISOString(), { used } = page, left = 100 - used
  if (page.down && host !== 'opencode.ai') return new Response('down', { status: 503 })
  if (host === 'api.minimax.cn') return Response.json({ base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general',
    current_interval_status: 1, current_interval_used_percent: '5%', end_time: now + 4 * HOUR,
    current_weekly_status: 1, current_weekly_used_percent: used + '%', weekly_end_time: now + 100 * HOUR }] })
  if (host === 'api.stepfun.com') return Response.json({ schema_version: 1, observed_at_ms: now, scope: 'personal_account',
    plan: { state: 'known', family: 'token', name: 'Token-Plus', subscription: { id: '1', expires_at_ms: now + 480 * HOUR } },
    quota: { state: 'known', allowed: left > 0, reason: left > 0 ? null : 'insufficient_credit', windows: [], credit_buckets: [
      { type: 'subscription', total: '1000', remaining: String(left * 10), used_percent: used, resets_at_ms: null, expires_at_ms: now + 480 * HOUR }] } })
  if (host === 'api.chutes.ai') return Response.json(path.endsWith('/subscription_usage')
    ? { subscription: true, custom: false, monthly_price: 10, four_hour: { usage: used, cap: 100, remaining: left, reset_at: iso(3 * HOUR) },
      monthly: { usage: 1, cap: 50, remaining: 49, reset_at: iso(300 * HOUR) } }
    : { balance: page.balance, permissions_bitmask: 0, permissions: [] })
  if (host === 'api.commandcode.ai') return Response.json(path.endsWith('/credits')
    ? { credits: { monthlyCredits: left / 5, monthlyAllowance: 20 }, windowLimits: { fiveHour: { used, cap: 100, resetAt: iso(3 * HOUR) } } }
    : { success: true, data: { status: 'active', planId: 'x', currentPeriodStart: iso(-100 * HOUR), currentPeriodEnd: iso(500 * HOUR) } })
  throw Error('Unexpected offline request: ' + host + path)
}
// The quota is not read with fetch but over its own DNS and HTTPS.
vi.mock('../../../subscription/quota-adapters/http.mjs', async load => {
  const real = await load<typeof import('../../../subscription/quota-adapters/http.mjs')>()
  return { ...real, createQuotaGet: (binding: never) => real.createQuotaGet(binding, {
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    transport: async (r: { servername: string; path: string }) => answer(r.servername, r.path),
  } as never) }
})

let close: (() => Promise<void>) | undefined
beforeEach(() => { Object.assign(page, { used: 10, down: false, balance: 0 }); setLocale('zh') })
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; resetLocaleForTests() })

async function dsh() {
  const plans = Object.keys(KEYS).map(id => getCatalogProfile(id)!)
  const providers = Object.fromEntries(plans.map(p => [p.defaultProvider, { api: p.api, baseURL: p.exactBases[0]!, apiKeyEnv: envOf(p.id), models: [{ id: p.flash1214Ids[0]! }] }]))
  const host = await hostFixture(c => textReply(c.body.model), {
    providers: { ...providers, [COMMAND]: { displayName: 'Command Code', api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'K_CMD',
      models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }] } } as never,
    credentials: { ...Object.fromEntries(Object.entries(KEYS).map(([id, key]) => [envOf(id), key])), K_CMD: 'cmd-fixture-1' },
  })
  close = host.close
  const upstream = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url)
    return url.hostname === 'api.commandcode.ai' ? answer(url.hostname, url.pathname) : upstream(input, init)
  })
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
  await host.create('cards')
  const rpc = (command: unknown) => host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation',
    method: 'request', args: { sessionId: 'cards', command } }) as Promise<LiveView>
  for (const provider of [...Object.keys(providers), COMMAND]) await rpc({ kind: 'changePlan', change: { addProvider: provider } })
  const refresh = () => rpc({ kind: 'refresh' })
  return { rpc, refresh, confirm: async () => {
    for (const e of (await refresh()).endpoints) if ([MINIMAX, TENCENT].includes(e.route)) await rpc({ kind: 'setOverageConsent', endpoint: e.id, allow: true })
  } }
}
/** Each plan's card on the main panel: the word on its account, or undefined when there is no card. */
const cards = (view: LiveView) => Object.fromEntries([MINIMAX, STEPFUN, CHUTES, TENCENT, COMMAND].map(route => {
  const line = quotaLines(view as LiveViewExt).find(l => l.route === route)
  return [route, line && (line.accounts[0]?.word?.text ?? line.accounts[0]?.health.text)]
}))

it('used up: every plan keeps its card and says when it is back, as Go does', async () => {
  const { refresh, confirm } = await dsh()
  await confirm()
  expect(cards(await refresh())).toEqual({ [MINIMAX]: '可用', [STEPFUN]: '可用', [CHUTES]: '可用', [TENCENT]: '可用', [COMMAND]: '可用' })
  page.used = 100
  const view = await refresh() as LiveViewExt, shown = cards(view)
  for (const route of [MINIMAX, STEPFUN, CHUTES, COMMAND]) {
    expect(shown[route], route).toMatch(/^额度用完 · .*\d\d:\d\d 恢复$/)
    // Not "switched off" in the route details either.
    expect(capacityOf(view).routes[route]?.enabledCount, route).toBe(1)
    expect(view.endpoints.find(e => e.route === route), route).toMatchObject({ state: 'cooldown', reason: '额度用完' })
  }
  // The strip under the composer draws them as well, and nothing is sent to them.
  expect(stripLines(quotaLines(view), 'auto').map(l => l.route)).toEqual(expect.arrayContaining([MINIMAX, CHUTES]))
  expect(view.accounts.filter(a => [MINIMAX, CHUTES].includes(a.route)).map(a => a.usable)).toEqual([false, false])
  page.used = 20
  expect(cards(await refresh())).toMatchObject({ [MINIMAX]: '可用', [CHUTES]: '可用' })
}, 60_000)

it('an old reading: the card stays, says that it is read again, and is right a moment later', async () => {
  const { rpc, refresh, confirm } = await dsh()
  await confirm()
  await refresh()
  const real = Date.now
  vi.spyOn(Date, 'now').mockImplementation(() => real() + 10 * 60_000)
  const old = cards(await rpc({ kind: 'read' }))
  // These two are not used until they are read again. The others may be.
  for (const route of [MINIMAX, CHUTES]) expect(old[route], route).toBe('待更新 · 读数过期，正在重读')
  for (const route of [STEPFUN, COMMAND]) expect(old[route], route).toBe('待更新')
  await vi.waitFor(async () => { expect(cards(await rpc({ kind: 'read' }))).toMatchObject({ [MINIMAX]: '可用', [CHUTES]: '可用' }) })
  page.down = true
  for (const [route, word] of Object.entries(cards(await refresh()))) if (route !== TENCENT) expect(word, route).toBe('待更新 · 没读到用量，会自动再查')
}, 60_000)

it('not confirmed: the card is there and says so, on the panel and on the accounts page; the strip leaves it out', async () => {
  const { refresh, confirm } = await dsh()
  const before = await refresh() as LiveViewExt
  for (const route of [MINIMAX, TENCENT]) {
    expect(cards(before)[route], route).toBe('待确认 · 确认后才会用它')
    expect(quotaLines(before).find(l => l.route === route)?.note?.text, route).toBe('待确认')
    expect(accountStatus(before, before.accounts.find(a => a.route === route)!.group, Date.now()).code, route).toBe('confirm')
    expect(stripLines(quotaLines(before), 'auto').map(l => l.route)).not.toContain(route)
  }
  await confirm()
  const after = await refresh() as LiveViewExt
  for (const route of [MINIMAX, TENCENT]) {
    expect(cards(after)[route], route).toBe('可用')
    expect(accountStatus(after, after.accounts.find(a => a.route === route)!.group, Date.now()).word, route).toBe('可用')
    // Added and confirmed: it is no longer among the providers that can be added.
    expect(after.discovered?.find(d => d.route === route)?.bound, route).toBe(true)
  }
}, 60_000)

it('Chutes with money on the account: says why it is not used, not that the page could not be read', async () => {
  const { refresh, confirm } = await dsh()
  await confirm()
  page.balance = 5
  // Waiting does not help here: the user has to do something, so it is not 「待更新」 either.
  const view = await refresh() as LiveViewExt, health = () => accountStatus(view, view.accounts.find(a => a.route === CHUTES)!.group, Date.now())
  expect(cards(view)[CHUTES]).toMatch(/^暂不使用 · .*预充余额/)
  expect(health()).toMatchObject({ word: '暂不使用', tone: 'warn' })
  setLocale('en')
  expect(cards(view)[CHUTES]).toMatch(/^Not used for now · .*positive prepaid balance/)
}, 60_000)

it('a plan switched off is not listed, and what the user pays per use still is not a plan', async () => {
  const { rpc, refresh } = await dsh()
  const view = await refresh(), mm = view.endpoints.find(e => e.route === MINIMAX)!
  const off = await rpc({ kind: 'changePlan', change: { key: mm.id, set: { enabled: false } } }) as LiveViewExt
  expect(routesOf(off)).not.toContain(MINIMAX)
  expect(quotaLines(off).map(l => l.route)).not.toContain('deepseek-api')
}, 60_000)
