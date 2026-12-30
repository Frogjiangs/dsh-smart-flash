/** An account was stopped, DSH restarted. lines.json says that it was stopped, never why: until a reading answers, no text may call it used up
 * or a billing matter, or give a time. Nor may a queued message promise the quota's time for an account stopped over its billing.
 * Real Command Code reader, projection, router (Lines), state file and wording. Replies, keys and account names are made up; nothing leaves the process.
 * Tests named 'same as before' hold with and without the fix: who is sent what and when, readings, the file, and a quota that is really used up. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { formatWaitingText, quotaWaitText } from '../../../subscription/client-live-helpers.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { accountStatus, quotaLines } from '../../../subscription/client-quota.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { failureOf } from '../../../subscription/endings.ts'
import { safeFailure, tell } from '../../../subscription/failures.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { createSubscriptionReader, subscriptionProfile } from '../../../subscription/native.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { projectQuotaBinding } from '../../../subscription/quota-projection.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { T0, host, iso, json, network, type Answer, type Reply } from '../native-usage/fixture.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const CC = 'https://api.commandcode.ai', SYN = 'https://api.synthetic.new', MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const CREDITS = CC + '/alpha/billing/credits', SUBS = CC + '/alpha/billing/subscriptions', SUMMARY = CC + '/alpha/usage/summary', QUOTAS = SYN + '/v2/quotas'
const AGAIN = '请点输入栏的闪电，点右上角「刷新用量」，还是不行就到「管理线路和账号」看它的提示'
const AGAIN_EN = 'Open the lightning menu and click "Refresh usage" in the top-right. If that does not help, check the account under Manage routes & accounts'
const UNREAD = '这条线路暂时用不了（还没读到用量）。' + AGAIN + '。', UNREAD_EN = 'This route is temporarily unavailable (usage not yet available). ' + AGAIN_EN + '.'
const HELD = '这条线路暂时用不了（计费待核对）。请在服务商控制台核对套餐和超额计费设置，然后刷新用量。'
const HELD_EN = 'This route is temporarily unavailable (check billing). Check the plan and overage settings in the provider console, then refresh usage.'
const CLAIM = /额度用完|用完了|计费|quota (used up|exhausted)|exhausted quota|billing|恢复|recover|back around/i

const plan = (status: string) => json({ success: true, data: { planId: 'goat', status, currentPeriodStart: iso(T0 - 10 * DAY), currentPeriodEnd: iso(T0 + 20 * DAY) } })
const month = json({ totalMonthlyCredits: 2, periodStart: iso(T0 - 10 * DAY) }), down = json({ error: { message: 'upstream-words' } }, 503), pay = json({}, 402)
const credits = (own: object, limits: object = {}) => json({ credits: { belowThreshold: false, purchasedCredits: 0, ...own }, windowLimits: {
  exceeded: false, fiveHour: { used: 1, cap: 10, resetAt: iso(T0 + 3 * HOUR), exceeded: false }, weekly: { used: 4, cap: 40, resetAt: iso(T0 + 4 * DAY), exceeded: false }, ...limits } })
const fiveHours = { exceeded: true, fiveHour: { used: 10, cap: 10, exceeded: true, resetAt: iso(T0 + 3 * HOUR) } }
const never: Reply = (_, signal) => new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason), { once: true }))
type Pages = readonly [credits: Reply, subscriptions: Reply, summary: Reply]
const FINE: Pages = [credits({ monthlyCredits: 8 }), plan('active'), month], DOWN: Pages = [down, down, down], SLOW: Pages = [never, never, never]
/** Stopped over the plan or its billing while quota is left, and what the file keeps of it. */
const BILLING: [string, Pages, object][] = [
  ['cancelled, monthly credit left', [credits({ monthlyCredits: 8 }), plan('canceled'), month], { until: T0 + 7 * DAY }],
  ['a top-up beside the active plan', [credits({ monthlyCredits: 8, purchasedCredits: 12 }), plan('active'), month], { until: T0 + 7 * DAY }],
  ['the usage page answers 402', [pay, pay, pay], { until: T0 + 7 * DAY }],
  ['cancelled, with a full 5-hour window', [credits({ monthlyCredits: 8 }, fiveHours), plan('canceled'), month], { back: T0 + 3 * HOUR }],
]
/** Really used up. `says`: what is right once it is read. */
const USED: [string, Pages, object, RegExp, RegExp][] = [
  ['the 5-hour window, back at a known time', [credits({ monthlyCredits: 8 }, fiveHours), plan('active'), month], { back: T0 + 3 * HOUR }, /^这条线路的额度用完了，约 \d\d:\d\d 恢复。请到时再发。$/, /^This route has exhausted quota, back around \d\d:\d\d\. Please try again then\.$/],
  ['the month, back in 20 days', [credits({ monthlyCredits: 0 }), plan('active'), month], { back: T0 + 20 * DAY }, /^这条线路的额度用完了，约 .+ 恢复。请到时再发。$/, /^This route has exhausted quota, back around .+\. Please try again then\.$/],
  ['nobody says when it is back', [credits({ monthlyCredits: 2, belowThreshold: true }), down, down], { until: T0 + 7 * DAY }, /^这条线路的额度用完了，不知几点恢复。请稍后再发。$/, /^This route has exhausted quota, reset time unknown\. Please try again later\.$/],
]
const STOPPED = [...BILLING, ...USED].map(([name, bad, saved]) => [name, bad, saved] as const)

const temps: string[] = [], open: Lines[] = [], late: (() => unknown)[] = []
let now: Pages = FINE, readAt: number[] = []
const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms)
beforeEach(() => { vi.useFakeTimers({ now: T0 }); now = FINE; readAt = [] })
afterEach(async () => {
  for (const l of open.splice(0)) l.dispose()
  for (const f of late.splice(0).reverse()) await f()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  resetLocaleForTests(); vi.useRealTimers(); vi.unstubAllGlobals()
})
/** Command Code answers with `now` from here on. `extra`: other pages. */
const online = (extra: Record<string, Reply> = {}) => network({ ...extra, ...Object.fromEntries([CREDITS, SUBS, SUMMARY].map((url, i) => [url, ((call, signal) => {
  if (!i) readAt.push(Date.now())
  const page = now[i]!; return typeof page === 'function' ? page(call, signal) : (page as Answer).response()
}) as Reply])) })
const stateFile = (lines?: object) => { const d = mkdtempSync(join(tmpdir(), 'sf-restart-')), f = join(d, 'lines.json'); temps.push(d); if (lines) writeFileSync(f, JSON.stringify({ version: 1, lines })); return f }
const saved = (file: string) => JSON.parse(readFileSync(file, 'utf8')).lines

type Account = { route: string; base?: string; reads?: () => object | string }
const COMMAND: Account = { route: 'command-code', base: CC }
/** One DSH run with these accounts. `base`: read through the real reader. `reads`: a fixed reading, or the code of a failed one. */
function run(file: string, accounts: Account[] = [COMMAND]) {
  const ref = (n: number) => 'zhang-' + n, at = (ep: { id: string }) => Number(ep.id.slice(4))
  const model = (a: Account) => getCatalogProfile(a.route)?.supportedModelIds[0] ?? (a.base === SYN ? 'syn:large:text' : 'deepseek/deepseek-v4.1-flash')
  const rows = Object.fromEntries(accounts.map((a, n) => [ref(n), { apiKeyEnv: 'KEY_' + n, api: 'openai-completions', models: [{ id: model(a) }],
    baseURL: a.base ? a.base + (a.base === CC ? '/provider/v1' : '/v1') : getCatalogProfile(a.route)?.exactBases[0] ?? 'https://' + a.route + '.example/v1' }]))
  const registry = createChannelRegistry(() => rows as never)
  const reader = createSubscriptionReader(Object.assign(host(Object.fromEntries(accounts.map((_, n) => ['KEY_' + n, { value: 'offline-key-' + n }]))).ctx, { on: vi.fn() }), registry)
  let stored = { revision: 1, groups: accounts.map((a, n) => ({ id: 'g' + n, route: a.base ? ref(n) : a.route, label: '张三的账号', limit: 2 })),
    endpoints: accounts.map((a, n) => ({ id: 'acc-' + n, route: a.base ? ref(n) : a.route, group: 'g' + n, label: '张三的账号', limit: 2, enabled: true, providerRef: ref(n) })) } as unknown as EndpointPlan
  const profile = (ep: { route: string }, n: number) => subscriptionProfile(ep.route, ref(n), rows[ref(n)] as never, registry)
  const target = (ep: { id: string; route: string }) => { const n = at(ep)
    return { route: ep.route, provider: ref(n), ref: ref(n), model: accounts[n]!.base ? profile(ep, n).model : model(accounts[n]!), baseURL: rows[ref(n)]!.baseURL } }
  const lines = new Lines({ registry, target, file, keyStamp: async (ep: { id: string }) => 'key of ' + ep.id,
    store: { read: () => structuredClone(stored), save: (next: EndpointPlan) => structuredClone(stored = { ...structuredClone(next), revision: stored.revision + 1 }) },
    check: async (ep: { id: string; route: string }, signal: AbortSignal) => {
      const n = at(ep), said = accounts[n]!.reads?.()
      if (typeof said === 'string') throw Error(said)
      if (said) return { ...target(ep), account: 'a' + n, checkedAt: Date.now(), ...said }
      return projectQuotaBinding(profile(ep, n), await reader.read(profile(ep, n), rows[ref(n)] as never, signal), Date.now())
    } } as never)
  open.push(lines)
  let chats = 0
  const view = () => lines.view('panel') as unknown as LiveViewExt
  const texts = (e: Error): [zh: string, en: string] => {
    const both = (['zh', 'en'] as const).map(l => safeFailure(failureOf(e), [], [], l)), [zh, en] = both.map(f => f.message) as [string, string]
    expect(both.map(f => [f.code, f.publicCode]), 'the codes other programs act on are the same as before').toEqual(Array(2).fill(['SMART_FLASH_LIVE_NO_ROUTE', undefined]))
    expect(zh + en).not.toMatch(/张三|zhang|KEY_|offline-key|upstream-words/); expect(en).not.toMatch(/[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/)
    return [zh, en]
  }
  const send = (options: object = {}, id = 'chat-' + ++chats, signal = new AbortController().signal) => lines.acquire(id, signal, undefined, undefined, { until: Date.now(), ...options })
  return {
    lines, view, send, refresh: async () => { void lines.refresh(); await tick() },
    stop: () => { lines.dispose(); open.splice(open.indexOf(lines), 1) },
    /** What the chat says about a request that finds no line. */
    says: (options?: object, id?: string) => send(options, id).then(s => { s.finish({ state: 'unsent' }); throw Error('sent with ' + s.route) }, texts),
    /** A message that really waits in the queue. A background one waits for hours, the user's own for two minutes. */
    queue(options: object = { background: true, until: undefined }) {
      const id = 'queued-' + ++chats, ac = new AbortController(), end: { sentAt?: number; route?: string; says?: [string, string] } = {}
      const asked = send(options, id, ac.signal).then(s => { Object.assign(end, { sentAt: Date.now(), route: s.route }); s.finish({ state: 'unsent' }) }, (e: Error) => { if (!ac.signal.aborted) end.says = texts(e) })
      return { end, id, cancel: () => { ac.abort(); return asked }, wait: () => lines.waiting(id),
        /** Everything the page writes about the wait: the line above the input box, and the panel. */
        shown: () => { const w = lines.waiting(id)!, d = lines.waitDetail(id), page = { ...view(), projection: { waiting: w, waitDetail: d } } as LiveViewExt
          const both = (['zh', 'en'] as const).map(l => { setLocale(l); return [quotaWaitText(w, page, Date.now()) ?? '', formatWaitingText(w, d, page, Date.now())].join(' ') }); setLocale('zh'); return both as [string, string] } }
    },
  }
}
/** The account was read as `bad` in one run; this is the next one. `killed`: the first never closed. */
async function restarted(bad: Pages, then: Pages, file = stateFile(), killed = false) {
  online(); now = bad
  const first = run(file); await first.refresh(); if (!killed) first.stop()
  now = then; readAt = []
  return { d: run(file), file }
}

describe('After a restart, before a reading has answered', () => {
  describe.each(STOPPED)('%s', (_, bad, kept) => {
    it('a request that does not wait: no reason and no time is claimed, in either language', async () => {
      const { d, file } = await restarted(bad, SLOW)
      expect(saved(file)['acc-0'].spent).toEqual(kept)
      expect(await d.says()).toEqual([UNREAD, UNREAD_EN])
      expect(await d.says({ noQuotaWait: true, until: Date.now() + MIN }), 'the next line after a failed one').toEqual([UNREAD, UNREAD_EN])
    })
    it('the first reading failed, and the next: still not claimed. The user\'s own message ends there, too', async () => {
      const { d } = await restarted(bad, DOWN)
      const own = d.queue({ primary: true, until: Date.now() + 2 * MIN })
      await tick(); expect(readAt).toHaveLength(1)
      await tick(2 * MIN)
      expect(own.end.says?.[0].replace(/^等了 .+?，/, '')).toBe(UNREAD); expect(own.end.says?.[1]).not.toMatch(CLAIM)
      for (let i = 0; i < 2; i++) { await d.refresh(); expect(await d.says()).toEqual([UNREAD, UNREAD_EN]) }
    })
    it('a background message really queues, and the page says that the quota is being checked', async () => {
      const { d } = await restarted(bad, SLOW), q = d.queue(); await tick()
      expect([d.lines.queued(), readAt.length, q.end]).toEqual([1, 1, {}])
      expect(q.wait()).toMatchObject({ reason: 'quota_check', route: d.view().endpoints[0]!.route })
      const [zh, en] = q.shown(); expect(zh).toContain('正在查'); expect(en).toContain('Checking quota for'); expect(zh + en).not.toMatch(CLAIM)
      await q.cancel()
    })
  })

  it('the first run was killed and never closed: the same words', async () => {
    const { d } = await restarted(BILLING[0]![1], SLOW, stateFile(), true)
    expect(await d.says()).toEqual([UNREAD, UNREAD_EN])
  })
  it.each([['an undated record', { until: T0 + 5 * DAY }], ['a dated record', { back: T0 + 2 * DAY }]])('a file of an older version, %s without a speed or its time', async (_, spent) => {
    online(); now = DOWN
    const file = stateFile({ 'acc-0': { limit: 2, spent } }), d = run(file)
    expect(await d.says()).toEqual([UNREAD, UNREAD_EN])
    await d.refresh(); expect(await d.says()).toEqual([UNREAD, UNREAD_EN])
    now = BILLING[1]![1]; await d.refresh(); expect(await d.says()).toEqual([HELD, HELD_EN])
  })
  it('a page that answers without a number (404) is no reading either', async () => {
    const page: { is: Reply } = { is: pay }
    online({ [QUOTAS]: ((c, s) => typeof page.is === 'function' ? page.is(c, s) : (page.is as Answer).response()) as Reply })
    const file = stateFile(), syn: Account[] = [{ route: 'synthetic', base: SYN }], first = run(file, syn); await first.refresh()
    expect((await first.says())[0], 'Synthetic means out of credits by its 402').toMatch(/^这条线路的额度用完了，不知几点恢复/); first.stop()
    page.is = json({}, 404)
    const d = run(file, syn); await d.refresh(); expect(await d.says()).toEqual([UNREAD, UNREAD_EN])
    page.is = pay; await d.refresh(); expect((await d.says())[0]).toMatch(/^这条线路的额度用完了，不知几点恢复/)
  })
})

describe('Once a reading has answered: same as before', () => {
  it.each(BILLING)('%s: check billing', async (_, bad) => {
    const { d } = await restarted(bad, DOWN); await d.refresh()
    now = bad; await d.refresh(); expect(await d.says()).toEqual([HELD, HELD_EN])
    now = DOWN; await d.refresh(); expect(await d.says(), 'a reading that fails later takes nothing back').toEqual([HELD, HELD_EN])
  })
  it.each(USED)('%s: used up', async (_, bad, _kept, zh, en) => {
    const { d } = await restarted(bad, DOWN); await d.refresh()
    now = bad; await d.refresh()
    for (let i = 0; i < 2; i++) {
      const said = await d.says({ noQuotaWait: true }); expect(said[0]).toMatch(zh); expect(said[1]).toMatch(en)
      now = DOWN; await d.refresh()
    }
  })
  it('used up in this run, no restart: a failed reading does not make it unread', async () => {
    online(); now = USED[2]![1]; const d = run(stateFile()); await d.refresh()
    now = DOWN; await d.refresh(); await d.refresh()
    expect((await d.says())[0]).toMatch(USED[2]![3])
  })
  it('a background message that waits for a quota is told the time of its reset, and one with no time is told so', async () => {
    const { d } = await restarted(USED[0]![1], USED[0]![1]), q = d.queue(); await tick()
    expect(q.wait()).toMatchObject({ reason: 'quota_reset', until: T0 + 3 * HOUR }); expect(q.shown()[0]).toMatch(/额度用完，约 \d\d:\d\d 恢复/); await q.cancel()
    const { d: e } = await restarted(USED[2]![1], USED[2]![1]), r = e.queue(); await tick()
    expect(r.wait()?.reason).toBe('quota_reset'); expect(r.wait()).not.toHaveProperty('until'); expect(r.shown()[0]).toContain('额度用完，不知几点恢复'); await r.cancel()
  })
})

describe('The account page and waiting messages', () => {
  it.each(BILLING)('%s: an on-file hold is not proof that the quota was exhausted', async (_, bad) => {
    const { d } = await restarted(bad, DOWN)
    for (const stage of ['before', 'failed']) {
      if (stage === 'failed') await d.refresh()
      const v = d.view()
      expect(v.accounts[0]!.status?.kind).toBe('quota')
      expect(v.endpoints[0]?.reason).not.toBe('额度用完')
      for (const lang of ['zh', 'en'] as const) {
        setLocale(lang)
        const h = accountStatus(v, 'g0', Date.now()), card = quotaLines(v, Date.now()).find(l => l.route === 'zhang-0')!
        expect(h.code).toBe('unread')
        expect(h.note).toBe(lang === 'zh' ? '还没读到用量' : 'No usage data yet')
        expect(card.accounts[0]!.left).toBeUndefined()
        expect(card.accounts[0]!.speech).not.toMatch(CLAIM)
      }
    }
    now = bad; await d.refresh()
    expect(accountStatus(d.view(), 'g0', Date.now()).code).toBe('billing')
    now = FINE; await d.refresh()
    expect(accountStatus(d.view(), 'g0', Date.now()).code).toBe('ok')
  })
  it.each(BILLING)('%s: a known billing hold asks for a check, never promises the next quota reset', async (_, bad) => {
    online(); now = bad
    const d = run(stateFile()); await d.refresh()
    const q = d.queue(); await tick()
    try {
      expect(d.lines.waitDetail(q.id)?.quotaHolds).toEqual({ billing: true, unread: false, exhausted: false })
      expect(q.wait()).not.toHaveProperty('quotaHolds')
      const [zh, en] = q.shown()
      expect(zh).toMatch(/计费待核对.*刷新用量/)
      expect(en).toMatch(/check billing.*refresh usage/i)
      expect(zh + en).not.toMatch(/不知几点|用完|自己接着答|恢复|exhausted|used up|itself|recover/i)
    } finally { await q.cancel() }
  })
})

describe('Nothing but words: same as before', () => {
  it.each(STOPPED)('%s: readings, the moment it is sent and the file', async (_, bad, kept) => {
    const { d, file } = await restarted(bad, DOWN), bytes = readFileSync(file, 'utf8'), from = Date.now(), q = d.queue()
    await tick(65_000)
    const read = readAt.map(t => Math.round((t - from) / 1000))
    // Back later than a background message may wait: it leaves after the first reading that fails.
    if ('back' in kept && (kept.back as number) > T0 + 6 * HOUR) { expect([read, q.end.sentAt, d.lines.queued(), readFileSync(file, 'utf8')]).toEqual([[0], undefined, 0, bytes]); return }
    expect(read, 'at once, then after 10, 20 and 40 s').toEqual([0, 10, 30])
    expect([q.end, d.lines.queued(), readFileSync(file, 'utf8')]).toEqual([{}, 1, bytes])
    now = FINE; await tick(10_000)
    expect([Math.round((q.end.sentAt! - from) / 1000), readAt.length, d.lines.queued()]).toEqual([70, 4, 0])
    expect(saved(file)['acc-0']).not.toHaveProperty('spent')
    now = bad; await d.refresh(); d.stop()
    expect(Object.keys(saved(file)['acc-0'].spent), 'the format of the file').toEqual(Object.keys(kept))
  })
  it('closed again before anything was read: the record stays as it was', async () => {
    for (const [, bad, kept] of STOPPED) { vi.setSystemTime(T0); const { d, file } = await restarted(bad, DOWN); await d.refresh(); d.stop(); expect(saved(file)['acc-0'].spent).toEqual(kept) }
  })
  it('a record that has run out, or a file without one, stops nothing', async () => {
    online()
    for (const own of [{ limit: 2, spent: { back: T0 - 1 } }, { limit: 2, spent: { until: T0 - 1 } }, { limit: 2 }, { limit: 2, spent: 'yes' }]) {
      const d = run(stateFile({ 'acc-0': own })); await d.refresh(); const s = await d.send(); s.finish({ state: 'unsent' })
    }
  })
  it('a task that may only use lines with a fresh reading keeps its own words, which name no reason', async () => {
    const { d } = await restarted(BILLING[0]![1], DOWN); await d.refresh()
    expect((await d.says({ workRoutes: new Set([d.view().endpoints[0]!.route]) }))[0]).toBe('没有线路能接这条消息。请点输入栏的闪电，到「管理线路和账号」再打开一条订阅线路。')
  })
})

describe('Several accounts', () => {
  const go = (hours: number, left: () => number = () => 0): Account => ({ route: 'go', reads: () => ({ eligible: left() > 0, windows: [{ key: 'rolling', percent: 100 - left(), status: left() > 0 ? 'ok' : 'rate-limited', resetsAt: iso(T0 + hours * HOUR) }] }) })
  async function two(bad: Pages, then: Pages, other: Account) {
    online(); now = bad; const file = stateFile(), first = run(file, [COMMAND, other]); await first.refresh(); first.stop()
    now = then; return run(file, [COMMAND, other])
  }
  it('neither is read yet', async () => {
    const d = await two(BILLING[0]![1], SLOW, go(4))
    expect(await d.says()).toEqual(['2 条线路都暂时用不了（还没读到用量）。' + AGAIN + '。', '2 routes are temporarily unavailable (usage not yet available). ' + AGAIN_EN + '.'])
  })
  it('one is not read, the other is used up: both are named, and no earliest time is given', async () => {
    const d = await two(BILLING[0]![1], DOWN, go(4)); await d.refresh()
    expect(await d.says({ noQuotaWait: true })).toEqual(['2 条线路都暂时用不了（还没读到用量、额度用完）。' + AGAIN + '。', '2 routes are temporarily unavailable (usage not yet available, quota exhausted). ' + AGAIN_EN + '.'])
    const q = d.queue(); await tick(); expect(q.wait(), 'the time that is known is kept while it waits').toMatchObject({ reason: 'quota_reset', until: T0 + 4 * HOUR }); await q.cancel()
    now = BILLING[0]![1]; await d.refresh()
    expect((await d.says({ noQuotaWait: true }))[0]).toMatch(/^2 条线路都暂时用不了（计费待核对、额度用完），最早 .+ 恢复。请到时再发。$/)
  })
  it('stopped over billing with a full window, beside one used up: the wait gives the time of the one that comes back', async () => {
    const bad = BILLING[3]![1], d = await two(bad, bad, go(4)); await d.refresh()
    const q = d.queue(); await tick()
    try {
      expect(q.wait()).toMatchObject({ reason: 'quota_reset', until: T0 + 4 * HOUR })
      expect(q.shown()[0]).toMatch(/计费待核对.*另有账号额度用完.*约 .+ 恢复/)
      expect(q.shown()[1]).toMatch(/check billing.*another account.*quota/i)
    } finally { await q.cancel() }
  })
  it('stopped over billing with a full window, alone: the wait promises no time', async () => {
    const bad = BILLING[3]![1], { d } = await restarted(bad, bad); await d.refresh()
    const q = d.queue(); await tick(); expect(q.wait()?.reason).toBe('quota_reset'); expect(q.wait()).not.toHaveProperty('until'); await q.cancel()
  })
  it('one is not read, the other works: same as before, the other answers. Picked by hand, the way out is named', async () => {
    const d = await two(BILLING[0]![1], DOWN, go(4, () => 50)); await d.refresh()
    const s = await d.send(); expect(s.route).toBe('go'); s.finish({ state: 'unsent' })
    d.lines.pick('picked', d.view().endpoints[0]!.route, 'user')
    expect(await d.says({}, 'picked')).toEqual([UNREAD.replace(/。$/, '，或点输入栏的闪电换一条线路。'), UNREAD_EN.replace(/\.$/, ', or click the lightning icon in the input bar to switch routes.')])
  })
  it('one failed while answering, the other is not read: told as two lines', async () => {
    const d = await two(BILLING[0]![1], SLOW, go(4, () => 50)), none = await d.send({ noQuotaWait: true, excludeEndpoints: ['go', 'acc-1'] }).catch((e: Error) => e)
    const say = (l: 'zh' | 'en') => safeFailure(tell({ code: 'X', message: '' }, { from: { code: 'RATE_LIMIT', status: 429, message: '' }, then: failureOf(none as Error) }) as never, [], [], l).message
    expect(say('zh')).toBe('这条线路限流中，多半是请求太频繁；另外 1 条线路暂时用不了（还没读到用量）。' + AGAIN + '。'); expect(say('en')).not.toMatch(/[\u4e00-\u9fff]|exhausted/)
  })
})

it('the whole plugin with the conversation loop of DSH: cancelled plan, restart, the usage page fails, one message', async () => {
  vi.useRealTimers()
  const h = await hostFixture(call => textReply(call.body.model, 'GO'), { mutable: true, credentials: { CC_RESTART_KEY: 'offline-key-0' },
    providers: { commandcode: { displayName: 'Command Code', api: 'openai-completions', baseURL: CC + '/provider/v1', apiKeyEnv: 'CC_RESTART_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }] } } })
  const inner = globalThis.fetch, sent: string[] = []; let failing = false
  const left = { credits: { monthlyCredits: 8, purchasedCredits: 0 }, windowLimits: { fiveHour: { used: 1, cap: 10, exceeded: false, resetAt: 0 }, weekly: { used: 1, cap: 40, exceeded: false, resetAt: 0 } } }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url
    if (!url.startsWith(CC)) return inner(input, init)
    if (url.includes('/chat/')) { sent.push(url); return textReply('m', 'CC') }
    if (failing) return Response.json({}, { status: 503 })
    return Response.json(url === CREDITS ? left : url === SUBS ? { subscription: { status: 'canceled', planId: 'goat' } } : { totalMonthlyCredits: 2 })
  })
  let flash = await h.ctx.plugin(Flash), client = new Context()
  late.push(async () => { await client.fiber.dispose(); await flash.dispose(); await h.close() })
  await h.create('restart-e2e')
  const ask = await ownerRpc(h, client, 'restart-e2e')
  await ask({ kind: 'changePlan', change: { addProvider: 'commandcode' } })
  const all = structuredClone((await ask({ kind: 'read' })).endpointPlan)
  for (const ep of all.endpoints) if (ep.providerRef !== 'commandcode') ep.enabled = false
  await ask({ kind: 'saveEndpoints', plan: all }); await ask({ kind: 'refresh' })
  const message = async () => {
    const call = await h.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 }), out: unknown[] = []
    for await (const c of call.stream({ ...call.config, sessionId: SessionId('restart-e2e'), signal: AbortSignal.timeout(20_000), messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })] })) out.push(c)
    return JSON.stringify(out.at(-1))
  }
  expect(await message(), 'before the restart').toContain('计费待核对')
  await client.fiber.dispose(); await flash.dispose(); failing = true
  const file = join(h.home, 'state', 'smart-flash-subscriptions', 'lines.json')
  expect(existsSync(file) && Object.values(saved(file) as Record<string, { spent?: object }>).filter(l => l.spent).map(l => Object.keys(l.spent!))).toEqual([['until']])
  flash = await h.ctx.plugin(Flash); client = new Context(); await ownerRpc(h, client, 'restart-e2e')
  const said = await message()
  expect(said).toContain('暂时用不了（还没读到用量）'); expect(said).not.toMatch(/额度用完|用完了|计费/); expect(sent).toEqual([])
})
