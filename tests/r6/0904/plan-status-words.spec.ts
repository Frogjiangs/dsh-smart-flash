/** An added account cannot be used: the chat and the account page say why, in both languages, and call nothing used up that is not.
 * Real Command Code reader, projection, router (Lines) and wording. Replies, keys and account names are made up; nothing leaves the process. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { accountStatus, chipWord, quotaLines } from '../../../subscription/client-quota.ts'
import { failureOf } from '../../../subscription/endings.ts'
import { noLineError, safeFailure, tell, type NoLine } from '../../../subscription/failures.ts'
import { Lines } from '../../../subscription/lines.ts'
import { createSubscriptionReader, subscriptionProfile } from '../../../subscription/native.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { projectQuotaBinding } from '../../../subscription/quota-projection.ts'
import { T0, host, iso, json, network, useClock, type Reply } from '../native-usage/fixture.ts'

const CC = 'https://api.commandcode.ai', SYN = 'https://api.synthetic.new', DAY = 86_400_000, HOUR = 3_600_000
const CREDITS = CC + '/alpha/billing/credits', SUBS = CC + '/alpha/billing/subscriptions', SUMMARY = CC + '/alpha/usage/summary', QUOTAS = SYN + '/v2/quotas'
const SECRET = 'upstream-words-sk-live-000'
const CHECK = '请在服务商控制台核对套餐和超额计费设置，然后刷新用量。', CHECK_EN = 'Check the plan and overage settings in the provider console, then refresh usage.'
const HELD = '这条线路暂时用不了（计费待核对）。' + CHECK, HELD_EN = 'This route is temporarily unavailable (check billing). ' + CHECK_EN
const PLAN_NOTE = '未能确认仅用订阅计费。请检查套餐是否有效，并禁用超额和余额扣费。', PLAN_NOTE_EN = 'Subscription-only billing is not confirmed. Check that the plan is active and extra spending is off.'
const USED_UP = '这条线路的额度用完了，不知几点恢复。请稍后再发。'
const UNPROVEN = '订阅账号还没通过核实，暂时不用它。请点输入栏的闪电，点右上角「刷新用量」，还是不行就到「管理线路和账号」看它的提示。'

const plan = (status: string) => json({ success: true, data: { planId: 'goat', status, currentPeriodStart: iso(T0 - 10 * DAY), currentPeriodEnd: iso(T0 + 20 * DAY) } })
const month = json({ totalMonthlyCredits: 2, periodStart: iso(T0 - 10 * DAY) }), down = json({ error: { message: SECRET } }, 503)
const credits = (own: object, limits: object = {}) => json({ credits: { belowThreshold: false, purchasedCredits: 0, ...own }, windowLimits: {
  exceeded: false, fiveHour: { used: 1, cap: 10, resetAt: iso(T0 + 3 * HOUR), exceeded: false }, weekly: { used: 4, cap: 40, resetAt: iso(T0 + 4 * DAY), exceeded: false }, ...limits } })
type Pages = readonly [credits: Reply, subscriptions: Reply, summary: Reply]
const FINE: Pages = [credits({ monthlyCredits: 8 }), plan('active'), month]

const temps: string[] = [], open: Lines[] = []
beforeEach(() => useClock())
afterEach(() => {
  for (const l of open.splice(0)) l.dispose()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  resetLocaleForTests(); vi.useRealTimers(); vi.unstubAllGlobals()
})

type Account = { route: string; base?: string; reads?: () => object | string }
/** One DSH with these accounts. `base`: read through the real reader. `reads`: a fixed reading, or the code of a failed one. */
function desk(accounts: Account[], file?: string) {
  const id = (n: number) => 'acc-' + n, ref = (n: number) => 'zhang-' + n
  const model = (a: Account) => getCatalogProfile(a.route)?.supportedModelIds[0] ?? (a.base === SYN ? 'syn:large:text' : 'deepseek/deepseek-v4.1-flash')
  const rows = Object.fromEntries(accounts.map((a, n) => [ref(n), { apiKeyEnv: 'KEY_' + n, api: 'openai-completions', models: [{ id: model(a) }],
    baseURL: a.base ? a.base + (a.base === CC ? '/provider/v1' : '/v1') : getCatalogProfile(a.route)?.exactBases[0] ?? 'https://' + a.route + '.example/v1' }]))
  const registry = createChannelRegistry(() => rows as never)
  const reader = createSubscriptionReader(Object.assign(host(Object.fromEntries(accounts.map((_, n) => ['KEY_' + n, { value: 'offline-key-' + n }]))).ctx, { on: vi.fn() }), registry)
  let stored = { revision: 1, groups: accounts.map((a, n) => ({ id: 'g' + n, route: a.base ? ref(n) : a.route, label: '张三的账号', limit: 2 })),
    endpoints: accounts.map((a, n) => ({ id: id(n), route: a.base ? ref(n) : a.route, group: 'g' + n, label: '张三的账号', limit: 2, enabled: true, providerRef: ref(n) })) } as unknown as EndpointPlan
  const at = (ep: { id: string }) => Number(ep.id.slice(4))
  const target = (ep: { id: string; route: string }) => { const n = at(ep), t = accounts[n]!.base ? subscriptionProfile(ep.route, ref(n), rows[ref(n)] as never, registry) : undefined
    return { route: ep.route, provider: ref(n), ref: ref(n), model: t?.model ?? model(accounts[n]!), baseURL: rows[ref(n)]!.baseURL } }
  const lines = new Lines({ registry, target, ...file ? { file } : {}, keyStamp: async (ep: { id: string }) => 'key of ' + ep.id,
    store: { read: () => structuredClone(stored), save: (next: EndpointPlan) => structuredClone(stored = { ...structuredClone(next), revision: stored.revision + 1 }) },
    check: async (ep: { id: string; route: string }, signal: AbortSignal) => {
      const n = at(ep), said = accounts[n]!.reads?.()
      if (typeof said === 'string') throw Error(said)
      if (said) return { ...target(ep), account: 'a' + n, checkedAt: Date.now(), ...said }
      const t = subscriptionProfile(ep.route, ref(n), rows[ref(n)] as never, registry)
      try { const m = projectQuotaBinding(t, await reader.read(t, rows[ref(n)] as never, signal), Date.now()); last = m.reason ?? (m.eligible ? 'fine' : 'no reason'); return m }
      catch (e) { last = (e as Error).message; throw e }
    } } as never)
  open.push(lines)
  let chats = 0, last = ''
  const send = (options: object = {}) => lines.acquire('chat-' + ++chats, new AbortController().signal, undefined, undefined, { until: Date.now(), ...options })
  return {
    /** `last`: the reason of the last reading, or the code it failed with. `status`: what the page is told about the account. */
    lines, send, last: () => last, status: (n = 0) => (lines.view('panel') as unknown as LiveViewExt).accounts[n]!.status,
    /** What the chat says. Neither language ever holds a key, an account name or a word of the provider's. */
    async says(options?: object): Promise<[zh: string, en: string]> {
      const error = await send(options).then(s => { s.finish({ state: 'unsent' }); throw Error('sent with ' + s.route) }, (e: Error & { code?: string }) => e)
      expect(error.code, error.message).toBe('SMART_FLASH_LIVE_NO_ROUTE')
      const both = (['zh', 'en'] as const).map(l => safeFailure(failureOf(error), [], [], l).message) as [string, string]
      expect(both.join()).not.toMatch(/张三|zhang|KEY_|offline-key|upstream-words|sk-live/)
      expect(both[1]).not.toMatch(/[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/)
      return both
    },
    /** The tag and the note of the account under 「管理线路和账号」. */
    page(n = 0): [zh: string, en: string] {
      const view = lines.view('panel') as unknown as LiveViewExt
      const both = (['zh', 'en'] as const).map(l => { setLocale(l); const h = accountStatus(view, 'g' + n, Date.now()); return h.text + (h.note ? ' | ' + h.note : '') }) as [string, string]
      setLocale('zh')
      expect(both.join()).not.toMatch(/upstream-words|sk-live|offline-key/)
      return both
    },
    view: () => lines.view('panel') as unknown as LiveViewExt,
  }
}
const pages = (...p: Pages[]) => network({ [CREDITS]: p.map(x => x[0]), [SUBS]: p.map(x => x[1]), [SUMMARY]: p.map(x => x[2]) })
const command = (file?: string) => desk([{ route: 'command-code', base: CC }], file)

describe('Command Code stopped while quota is left', () => {
  it.each<[string, Pages]>([
    ['active plan with a top-up beside it', [credits({ monthlyCredits: 8, purchasedCredits: 12 }), plan('active'), month]],
    ['cancelled, only the top-up is left', [credits({ monthlyCredits: 0, purchasedCredits: 12 }), plan('canceled'), month]],
    ['cancelled, monthly credit and a top-up left', [credits({ monthlyCredits: 8, purchasedCredits: 12 }), plan('canceled'), month]],
    ['cancelled, monthly credit left', [credits({ monthlyCredits: 8 }), plan('canceled'), month]],
    ['cancelled, nothing left: it never refills', [credits({ monthlyCredits: 0 }), plan('canceled'), month]],
    ['the plan page is down', [credits({ monthlyCredits: 8 }), down, month]],
    ['the account page asks for payment', [json({ error: { message: SECRET } }, 402), json({}, 402), json({}, 402)]],
  ])('%s', async (_, bad) => {
    pages(FINE, bad, [down, down, down], FINE)
    const d = command()
    await d.lines.refresh(); (await d.send()).finish({ state: 'unsent' })
    await d.lines.refresh()
    expect(await d.says()).toEqual([HELD, HELD_EN])
    expect(d.page()).toEqual(['计费待核对 | ' + PLAN_NOTE, 'Check billing | ' + PLAN_NOTE_EN])
    const view = d.view()
    expect(view.accounts[0]).toMatchObject({ usable: false, status: { kind: 'quota', billing: true } })
    expect(view.accounts[0]!.idleReason).toBeUndefined()
    expect(JSON.stringify(quotaLines(view, Date.now()))).not.toMatch(/额度用完/)
    expect(chipWord(quotaLines(view, Date.now()))?.text).toMatch(/计费待核对$/)

    await d.lines.refresh()
    expect(d.last(), 'the page failed since: that reading has no reason to give, the words stay').toMatch(/503|UNAVAILABLE/)
    expect(await d.says()).toEqual([HELD, HELD_EN])
    await d.lines.refresh()
    expect(d.page()[0]).toBe('可用'); (await d.send()).finish({ state: 'unsent' })
  })

  it('a reply nobody can read is about the page: no word about billing or quota', async () => {
    pages(FINE, [json({ hello: 1 }), json({ hello: 1 }), json({ hello: 1 })])
    const d = command()
    await d.lines.refresh(); await d.lines.refresh()
    expect((await d.says())[0]).toBe(UNPROVEN)
    expect(d.page()[0]).toBe('待更新 | 没读到用量，会自动再查')
  })

  it('the mark is not written to disk: after a restart a message that waits as usual reads again and is worded right', async () => {
    vi.useFakeTimers({ now: T0 })
    const dir = mkdtempSync(join(tmpdir(), 'sf-words-')), file = join(dir, 'lines.json'); temps.push(dir)
    pages([credits({ monthlyCredits: 8, purchasedCredits: 12 }), plan('active'), month])
    const first = command(file)
    await first.lines.refresh(); open.pop()!.dispose()
    expect(JSON.parse(readFileSync(file, 'utf8')).lines['acc-0'].spent).toEqual({ until: T0 + 7 * DAY })
    const again = command(file)
    expect(again.status()).toEqual({ kind: 'quota', usagePending: true })
    expect(again.page()).toEqual(['待更新 | 还没读到用量', 'Update pending | No usage data yet'])
    const waited = again.says({ until: Date.now() + 60_000 })
    await vi.advanceTimersByTimeAsync(61_000)
    expect((await waited)[0]).toContain('（计费待核对）')
    expect(again.page()[0]).toBe('计费待核对 | ' + PLAN_NOTE)
  })
})

describe('Used up stays used up', () => {
  const full = { used: 10, cap: 10, exceeded: true }
  it.each<[string, Pages, string]>([
    ['the month, with its end known', [credits({ monthlyCredits: 0 }), plan('active'), month], '的额度用完了，约 '],
    ['the 5-hour window of a plan with a top-up', [credits({ monthlyCredits: 8, purchasedCredits: 12 }, { exceeded: true, fiveHour: { ...full, resetAt: iso(T0 + 3 * HOUR) } }), plan('active'), month], '的额度用完了，约 '],
    ['the month, plan page down, a top-up beside it', [credits({ monthlyCredits: 0, purchasedCredits: 50 }), down, down], USED_UP],
    ['a window without a reset time, plan page down', [credits({ monthlyCredits: 8 }, { fiveHour: { ...full, resetAt: 0 } }), down, down], USED_UP],
    ['below the threshold', [credits({ monthlyCredits: 2, belowThreshold: true }), down, down], USED_UP],
    ['some limit is exceeded, not said which', [credits({ monthlyCredits: 8 }, { exceeded: true }), down, down], USED_UP],
  ])('Command Code: %s', async (_, bad, says) => {
    pages(FINE, bad, [down, down, down])
    const d = command()
    await d.lines.refresh()
    for (let i = 0; i < 2; i++) {
      await d.lines.refresh()
      expect(d.status()).not.toHaveProperty('billing')
      expect((await d.says({ noQuotaWait: true }))[0]).toContain(says)
      expect(d.page()[0]).toMatch(/^额度用完/)
    }
  })

  it('Synthetic answers 402 with the same code, and means out of credits', async () => {
    network({ [QUOTAS]: json({}, 402) })
    const d = desk([{ route: 'synthetic', base: SYN }])
    await d.lines.refresh()
    expect(d.last()).toBe('INSUFFICIENT_CREDITS')
    expect((await d.says())[0]).toBe(USED_UP)
    expect(d.page()[0]).toMatch(/^额度用完/)
  })
  it('Ollama at zero, NanoGPT at its daily limit', async () => {
    const back = iso(T0 + 12 * HOUR), d = desk([{ route: 'ollama', reads: () => ({ eligible: false, includedUsd: 0, allowanceUsd: 20 }) }])
    await d.lines.refresh()
    expect((await d.says())[0]).toBe(USED_UP)
    const n = desk([{ route: 'nanogpt-subscription', reads: () => ({ eligible: false, reason: 'QUOTA_EXHAUSTED', windows: [{ key: 'daily', percent: 100, status: 'exhausted', resetsAt: back }] }) }])
    await n.lines.refresh()
    expect((await n.says({ noQuotaWait: true }))[0]).toMatch(/的额度用完了，约 .+ 恢复/)
  })
})

describe('The usage check was answered with a no', () => {
  const TERMS = '订阅账号的套餐或余额不符合要求，暂时不用它。请点输入栏的闪电，到「管理线路和账号」看它的提示。'
  const REFUSED = '服务商拒绝了用量查询，暂时不用这个账号。请到服务商控制台核对账号状态和密钥权限，然后刷新用量。'
  const REFUSED_PAGE = '暂不使用 | 服务商拒绝了用量查询。请到服务商控制台核对账号状态和密钥权限。'
  const BILLING = '订阅账号的计费状态需要核对。' + CHECK, ZEN = 'zenmux-builder'
  const USAGE_KEY = '查用量的管理密钥无效，暂时不用这个账号。请点输入栏的闪电，到「管理线路和账号」更换它的管理密钥。'
  it.each<[route: string, code: string, chat: string, page: string | RegExp, pageEn: string | RegExp]>([
    ['nanogpt-subscription', 'SUBSCRIPTION_UNPROVEN', BILLING, '暂不使用 | ' + PLAN_NOTE, 'Not used for now | ' + PLAN_NOTE_EN],
    ['nanogpt-subscription', 'BILLING_DENIED', BILLING, '计费待核对', 'Check billing'],
    ['nanogpt-subscription', 'INVALID_CREDENTIAL', '订阅账号的密钥无效，暂时不用它。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。', '密钥无效', 'Invalid key'],
    ['nanogpt-subscription', 'FORBIDDEN', REFUSED, REFUSED_PAGE, /^Not used for now \| The provider refused the usage check\. Check/],
    ['chutes-subscription', 'CHUTES_BALANCE_POSITIVE', TERMS, /^暂不使用 \| 检测到账户有预充余额/, /^Not used for now \| Chutes account has a positive prepaid balance/],
    ['chutes-subscription', 'CHUTES_NO_SUBSCRIPTION', TERMS, /^暂不使用 \| 当前账号未开通订阅/, /^Not used for now \| No active Chutes subscription/],
    ['chutes-subscription', 'CHUTES_ME_FORBIDDEN', REFUSED, /^暂不使用 \| 这把密钥没有读取账户信息的权限/, /^Not used for now \| This Chutes API key cannot read/],
    ['venice-subscription', 'VENICE_USD_BALANCE_POSITIVE', TERMS, /^暂不使用 \| 检测到账户有预充美元余额/, /^Not used for now \| Venice account has/],
    [ZEN, 'AUTH_INVALID', USAGE_KEY, '暂不使用 | 查用量的管理密钥无效，请更换这个账号的管理密钥。', 'Not used for now | The management key for reading usage is invalid. Replace the management key of this account.'],
    [ZEN, 'FORBIDDEN', REFUSED, REFUSED_PAGE, /^Not used for now \| The provider refused/],
  ])('%s %s', async (route, code, chat, page, pageEn) => {
    const d = desk([{ route, reads: () => code }])
    if (route === ZEN) await d.lines.setOverageConsent('acc-0', true)
    await d.lines.refresh()
    expect((await d.says())[0]).toBe(chat)
    const [zh, en] = d.page()
    expect(zh).toEqual(typeof page === 'string' ? page : expect.stringMatching(page))
    expect(en).toEqual(typeof pageEn === 'string' ? pageEn : expect.stringMatching(pageEn))
  })
  it.each(['QUOTA_UNAVAILABLE', 'RATE_LIMITED', 'INVALID_WINDOW', 'INVALID_RESPONSE', 'STALE_PERIOD', 'DEGRADED'])('%s says nothing sure: the words stay open', async code => {
    const d = desk([{ route: 'nanogpt-subscription', reads: () => code }])
    await d.lines.refresh()
    expect((await d.says())[0]).toBe(UNPROVEN)
    expect(d.page()[0]).toBe('待更新 | 没读到用量，会自动再查')
  })
  it('not confirmed yet: a barred account says so at once, a bad usage key only after the confirmation', async () => {
    let code = 'FORBIDDEN'
    const d = desk([{ route: ZEN, reads: () => code }])
    await d.lines.refresh()
    expect((await d.says())[0]).toBe(REFUSED); expect(d.page()[0]).toBe(REFUSED_PAGE)
    code = 'AUTH_INVALID'; await d.lines.refresh()
    expect((await d.says())[0]).toMatch(/^订阅账号还没确认/); expect(d.page()[0]).toMatch(/^待确认/)
  })
})

describe('Several accounts', () => {
  it('one stopped over billing, one used up: both are named, and only the used-up one comes back', async () => {
    pages(FINE, [credits({ monthlyCredits: 8, purchasedCredits: 12 }), plan('active'), month])
    let left = 5
    const go = () => ({ eligible: left > 0, windows: [{ key: 'rolling', percent: 100 - left, status: left > 0 ? 'ok' : 'rate-limited', resetsAt: iso(T0 + 3 * HOUR) }] })
    const d = desk([{ route: 'command-code', base: CC }, { route: 'go', reads: go }])
    await d.lines.refresh(); left = 0; await d.lines.refresh()
    const [zh, en] = await d.says({ noQuotaWait: true })
    expect(zh).toMatch(/^2 条线路都暂时用不了（计费待核对、额度用完），最早 .+ 恢复。请到时再发。$/)
    expect(en).toMatch(/^2 routes are temporarily unavailable \(check billing, quota exhausted\), earliest recovery .+\. Please try again then\.$/)

    left = 5; await d.lines.refresh()
    const seat = await d.send(); expect(seat.route).toBe('go'); seat.finish({ state: 'unsent' })
    d.lines.pick('chat-picked', d.view().endpoints[0]!.route, 'user')
    const picked = await d.lines.acquire('chat-picked', new AbortController().signal, undefined, undefined, { until: Date.now(), noQuotaWait: true }).catch((e: Error) => e)
    expect(safeFailure(failureOf(picked as Error), [], [], 'zh').message, 'the way out by changing lines is kept').toBe(HELD.replace(/。$/, '，或点输入栏的闪电换一条线路。'))
  })
  it('a rate refusal of the very line whose reading names the plan is not told as two lines', () => {
    const no: NoLine = { lines: 1, full: 0, out: ['plan'] }, from = { code: 'RATE_LIMIT', status: 429, message: '' }
    expect(safeFailure(tell({ code: 'X', message: '' }, { from, then: failureOf(noLineError(no)) }) as never).message).toBe(HELD)
    const quota = { code: 'QUOTA', status: 429, message: 'quota exceeded' }
    expect(safeFailure(tell({ code: 'X', message: '' }, { from: quota, then: failureOf(noLineError(no)) }) as never).message, 'a line that is out of quota is left out of the list: this is another one')
      .toMatch(/^这条线路的额度用完了；另外 1 条线路暂时用不了（计费待核对）/)
  })
})
