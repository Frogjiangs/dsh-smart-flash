// @vitest-environment jsdom
/** Ask the same router for a panel snapshot and the next real seat. Only the quota replies are fixtures. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { activePickIssue, pickStatus } from '../../../subscription/client-live-issues.ts'
import { capacityOf, diagnoseRouteMeter } from '../../../subscription/client-live-sections.tsx'
import { routesOf, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { quotaLines } from '../../../subscription/client-quota.ts'
import { Lines } from '../../../subscription/lines.ts'

const STEP = 'stepfun-step-plan-cn', BALANCE = 'deepseek-api', START = Date.parse('2026-12-30T11:00:00Z')
const refs: Record<string,string> = { [STEP]: 'STEP_SLOT', go: 'GO_SLOT', ollama: 'OL_SLOT', [BALANCE]: 'BALANCE_SLOT' }
const opened: Lines[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }) })
afterEach(() => {
  for (const lines of opened.splice(0)) lines.dispose()
  resetLocaleForTests()
  vi.useRealTimers()
})

function accounts(...routes: string[]) {
  const refused = new Set<string>(), broken = new Set<string>(), spent = new Set<string>()
  const provider = (r: string) => r === 'go' ? 'opencode-go' : r === 'ollama' ? 'ollama-cloud' : r === BALANCE ? 'deepseek' : r
  const cfg = { revision: 1, groups: routes.map(route => ({ id: route + '-main', route, label: route, limit: 2 })),
    endpoints: routes.map(route => ({ id: route + '-1', route, group: route + '-main', label: route, limit: 2,
      enabled: true, providerRef: provider(route), ...route === BALANCE && { paidApproved: true } })) } as EndpointPlan
  const target = ({ route }: { route: string }) => {
    if (!routes.includes(route)) throw Error('PROVIDER_NOT_CONFIGURED')
    if (broken.has(route)) throw Error('UNAPPROVED_PROVIDER_TARGET')
    return { route, provider: provider(route), baseURL: 'https://' + route + '.example/v1', model: 'deepseek-v4.1-flash' }
  }
  const lines = new Lines({
    registry: createChannelRegistry(() => ({})), target,
    store: { read: () => structuredClone(cfg), save: () => { throw Error('unexpected edit') } } as never,
    check: async ep => {
      if (refused.has(ep.route)) throw Error('SERVICE_HTTP_503')
      if (spent.has(ep.route)) return { ...target(ep), account: ep.group, eligible: false, checkedAt: Date.now(), reason: 'QUOTA_EXHAUSTED',
        windows: [{key:'rolling',percent:100,status:'rate-limited',resetsAt:new Date(START+7_200_000).toISOString()},
          {key:'weekly',percent:5,status:'ok',resetsAt:new Date(START+86_400_000).toISOString()}] }
      return { ...target(ep), account: ep.group, eligible: true, checkedAt: Date.now(), ...ep.route === BALANCE
        ? { balanceCny: 20 } : { windows: [{ key: 'rolling', percent: 5, status: 'ok', resetsAt: new Date(Date.now() + 7_200_000).toISOString() }] } }
    },
  })
  opened.push(lines)
  const track = (names: Record<string,string>) => lines.trackBindings(eps => eps.flatMap(ep => {
    const ref = names[ep.route]
    return ref ? [{ id: ep.id, route: ep.route, ref, provider: provider(ep.route), url: 'https://' + ep.route + '.example/v1' }] : []
  }))
  track(refs)
  const key = (ref: string) => { lines.accountsChanged(ref); lines.invalidateProviders(ref) }
  const snapshot = () => {
    const view = lines.view('conversation') as unknown as LiveViewExt
    const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r)]))
    const issue = activePickIssue(view, diags, capacityOf(view))
    return { view, issue, summary: pickStatus('auto', diags, view) }
  }
  return { lines, refused, broken, spent, track, key, snapshot,
    row: (route: string) => lines.gatewayRows().find(r => r.ep.route === route)!,
    async next() {
      const seat = await lines.acquire('conversation',new AbortController().signal,undefined,undefined,{until:Date.now(),noQuotaWait:true})
      const admitted = seat.admit()
      seat.finish({state:'unsent'})
      expect(admitted).toBe(true)
      return seat.route
    },
  }
}

it('warns when a required reading has expired, before Auto can use an enabled balance', async () => {
  const d = accounts(STEP, BALANCE)
  await d.lines.refresh()
  expect(await d.next()).toBe(STEP)
  expect(d.snapshot().issue?.kind).not.toBe('payg-fallback')
  d.refused.add(STEP)
  vi.setSystemTime(START + 130_000)
  await d.lines.refresh()
  const screens = (['zh','en'] as const).map(lang => { setLocale(lang); return d.snapshot() })
  expect(await d.next()).toBe(BALANCE)
  for (const { view, issue, summary } of screens) {
    expect(view.accounts.find(a => a.route === STEP)?.usable).toBe(false)
    expect(issue?.kind).toBe('payg-fallback')
    expect(issue?.action?.kind).toBe('official-off')
    expect(issue?.next).toMatch(/刷新用量|Refresh usage/)
    expect(summary.tag).toMatch(/官方余额|official balance/i)
  }
  d.refused.clear()
  await d.lines.refresh()
  expect(d.snapshot().issue?.kind).not.toBe('payg-fallback')
  expect(await d.next()).toBe(STEP)
})

it.each([false, true])('retains account repair steps with an enabled balance and another subscription: %s', async other => {
  const d = accounts(STEP, BALANCE, ...other ? ['go'] : [])
  await d.lines.refresh()
  d.broken.add(STEP)
  d.lines.invalidateProviders()
  for (const locale of ['zh','en'] as const) {
    setLocale(locale)
    const { issue, view } = d.snapshot()
    expect(issue?.next).toMatch(/地区.*重新接入|regions.*reconnect/)
    expect(issue?.next).not.toMatch(/订阅恢复后自动切回|switch back automatically/)
    expect(view.nextAuto?.route).toBe(other ? 'go' : BALANCE)
    expect(issue?.action?.kind).toBe(other ? 'endpoints' : 'official-off')
    expect(issue?.kind).toBe(other ? 'unavailable' : 'payg-fallback')
  }
  expect(await d.next()).toBe(other ? 'go' : BALANCE)
})

it('keeps a prior refusal visible with another subscription of uncertain status', async () => {
  const d = accounts('go','ollama',BALANCE)
  await d.lines.refresh()
  d.lines.pick('conversation','go','user')
  const seat = await d.lines.acquire('conversation',new AbortController().signal)
  expect(seat.route).toBe('go')
  expect(seat.admit()).toBe(true)
  seat.finish({ state:'refused', reason:'auth' })
  d.lines.pick('conversation','auto','user')
  await d.lines.refresh()
  vi.setSystemTime(START + 130_000)
  expect(d.snapshot().issue?.kind).toBe('payg-fallback')
})

it('never substitutes the spare weekly percentage for a used-up rolling window after a failed reset check', async () => {
  const d = accounts('go',BALANCE)
  d.spent.add('go')
  await d.lines.refresh()
  const shown = () => quotaLines(d.snapshot().view).find(q => q.route === 'go')!
  expect(shown().pool).toBe(0)
  d.refused.add('go')
  await d.lines.refresh()
  expect(shown().pool).toBe(0)
  vi.setSystemTime(START+7_260_000)
  await d.lines.refresh()
  const screen = d.snapshot()
  expect(await d.next()).toBe(BALANCE)
  expect(shown().pool).toBeUndefined()
  expect(shown().accounts[0]?.windows.filter(w=>w.left!==undefined)).toHaveLength(0)
  expect(screen.view.routeStatus.go?.usagePending).toBe(true)
  expect(screen.issue?.next).toMatch(/刷新用量|Refresh usage/)
  d.refused.clear()
  await d.lines.refresh()
  // An explicit new refusal is conclusive even when a provider returns the previous reset time.
  expect(shown().pool).toBe(0)
  expect(d.snapshot().view.routeStatus.go?.usagePending).toBeUndefined()
  d.spent.clear()
  vi.setSystemTime(START+7_320_000)
  await d.lines.refresh()
  expect(await d.next()).toBe('go')
})

it('a failed optional usage check is not a reason to predict payment', async () => {
  const d = accounts('go', BALANCE)
  await d.lines.refresh()
  vi.setSystemTime(START + 130_000)
  d.refused.add('go')
  await d.lines.refresh()
  expect(d.snapshot().issue?.kind).not.toBe('payg-fallback')
  expect(await d.next()).toBe('go')
})

it.each(['go', STEP])('a save in an unrelated slot preserves a valid %s reading for both chats and tools',async route => {
  const d = accounts(route, BALANCE)
  await d.lines.refresh()
  const first = d.row(route)
  expect(first.source?.provider).toBe(first.ep.providerRef)
  d.refused.add(route)
  d.key('OTHER_SLOT')
  const next = d.row(route)
  expect(next.source).toEqual(first.source)
  expect(next.readAt).toBe(first.readAt)
  expect(d.snapshot().issue?.kind).not.toBe('payg-fallback')
  expect(await d.next()).toBe(route)
  // Preserving one reading never extends its lifetime.
  vi.setSystemTime(START + 130_000)
  if (route === STEP) {
    expect(d.row(route).needsProof).toBe(true)
    await d.lines.refresh()
    expect(await d.next()).toBe(BALANCE)
  }
})

it.each(['STEP_SLOT','STEP_SLOT:quota','step_slot','',undefined])('invalidates a matching or uncertain notification %s', async ref => {
  const d = accounts(STEP, BALANCE)
  await d.lines.refresh()
  expect(d.row(STEP).source).toBeDefined()
  d.refused.add(STEP)
  if (ref) d.key(ref)
  else d.lines.invalidateProviders(ref)
  expect(d.row(STEP).source).toBeUndefined()
  expect(d.row(STEP).needsProof).toBe(true)
  await d.lines.refresh()
  expect(await d.next()).toBe(BALANCE)
})

it('invalidates all rows for a shared slot, and a row with an unresolved reference', async () => {
  const d = accounts('go', STEP)
  d.track({ ...refs, go: 'STEP_SLOT' })
  await d.lines.refresh()
  d.key('STEP_SLOT')
  for (const route of ['go',STEP]) expect(d.row(route).source).toBeUndefined()
  await d.lines.refresh()
  d.track({})
  d.key('OTHER_SLOT')
  for (const route of ['go',STEP]) expect(d.row(route).source).toBeUndefined()
})
