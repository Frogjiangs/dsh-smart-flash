// @vitest-environment jsdom
/**
 * atk25 · merge v25-final · 「撤销后停不下来」: the DeepSeek 官方余额 switch must turn OFF (and ON) while requests are in flight.
 *
 * The panel saved what its editor showed; it changes one cell at a time now, but the bridge still sends a whole plan. It
 * showed the names every install starts
 * with (defaultEndpoints: 「默认额度组」, 「接入点 1」) as 「默认账号」 and 「API Key 1」, and a third-party line a 0.2.24
 * install left on in endpoints.sqlite as off. The Host took either for a change to a subscription line and refused the
 * switch while anything was in flight: 「还有 N 个请求在途，暂不能修改接入配置」, and official balance kept taking work.
 * Names never route and a third-party line never routes, so neither may stop the switch; any real change to a
 * subscription line while busy is still refused.
 *
 * 0.3.0 port: the router is `Lines` (subscription/lines.ts; routing.ts is gone). Every switch-off assertion is unchanged.
 * The last case changed with 0.3.0: an edit to a subscription line while busy is no longer refused (Lines keeps each
 * line's seats across a save), so it now asserts what must hold instead: the in-flight seats are neither lost nor
 * counted twice, the edit takes effect for new work, and nothing turns the official balance back on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultEndpoints, validateEndpoints, type EndpointConfig, type EndpointPlan } from '../../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../../subscription/channels.ts'
import { displayGroupLabel } from '../../../../subscription/client-live.tsx'
import type { LiveBinding } from '../../../../subscription/contracts.ts'
import { Lines, type Seat, type Target } from '../../../../subscription/lines.ts'
import { MemoryStore, signal, useClock } from '../../routing/harness.ts'

type SubscriptionRouter = Lines
type LiveLease = Seat

const OFFICIAL = 'deepseek-api'

/** What an install has on disk: the default Go/Ollama lines under their default names, official balance, and optionally
 * a third-party line a 0.2.24 install had approved and left on. */
function storedPlan(opts: { official: boolean; legacyThirdParty?: boolean; renamed?: boolean }): EndpointPlan {
  const base = defaultEndpoints()
  const name = (label: string, id: string): string => opts.renamed ? id : label
  return validateEndpoints({
    revision: base.revision,
    groups: [
      ...base.groups.map(g => g.route === 'official' ? g : { ...g, label: name(g.label, g.id), limit: 1 }),
      { id: 'deepseek-api-main', route: OFFICIAL, label: '默认账号', limit: 4 },
      ...opts.legacyThirdParty ? [{ id: 'or-main', route: 'openrouter', label: 'OpenRouter', limit: 2 }] : [],
    ],
    endpoints: [
      ...base.endpoints.map(e => e.route === 'official' ? { ...e, enabled: false }
        : { ...e, label: name(e.label, e.id), limit: 1, providerRef: e.route === 'go' ? 'opencode-go' : 'ollama-cloud' }),
      {
        id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: OFFICIAL, group: 'deepseek-api-main',
        limit: 4, enabled: opts.official, providerRef: 'deepseek', paidApproved: opts.official,
      },
      ...opts.legacyThirdParty ? [{
        id: 'or-1', label: 'OpenRouter', route: 'openrouter', group: 'or-main',
        limit: 2, enabled: true, paidApproved: true, providerRef: 'openrouter',
      }] : [],
    ],
  })
}

const check = async (e: EndpointConfig): Promise<LiveBinding> => {
  const now = Date.now()
  if (e.route === 'go') return {
    route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1',
    account: 'acc-go', eligible: true, checkedAt: now,
    windows: [{ key: 'rolling', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString(), status: 'ok' }],
  }
  if (e.route === 'ollama') return {
    route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1',
    account: 'acc-ollama', eligible: true, checkedAt: now, includedUsd: 15, allowanceUsd: 20,
  }
  if (e.route === OFFICIAL) return {
    route: OFFICIAL, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com',
    account: 'acc-ds', eligible: true, checkedAt: now, quotaUnknown: true,
  }
  return {
    route: e.route, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', baseURL: 'https://openrouter.ai/api/v1',
    account: 'acc-or', eligible: true, checkedAt: now, quotaUnknown: true,
  }
}

const target = (e: EndpointConfig): Target => {
  if (e.route === 'go') return { route: 'go', provider: e.providerRef ?? 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  if (e.route === 'ollama') return { route: 'ollama', provider: e.providerRef ?? 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
  if (e.route === OFFICIAL) return { route: OFFICIAL, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com' }
  throw Error('NOT_CONFIGURED')
}
const linesOf = (store: MemoryStore): Lines => new Lines({ store, registry: DEFAULT_REGISTRY, check, target })

/** The whole plan with the official switch flipped, under the names the panel shows and with the third-party line off. */
function panelSave(router: SubscriptionRouter, sid: string, on: boolean): EndpointPlan {
  const plan = router.view(sid).endpointPlan
  return {
    ...plan, groups: plan.groups.map(g => ({ ...g, label: displayGroupLabel(g.label) })),
    endpoints: plan.endpoints.map(e => ({ ...e, enabled: e.route === OFFICIAL ? on : e.route === 'official' ? false : e.enabled })),
  }
}

/** A lease if one is granted now; undefined when it would have to queue. */
async function tryAcquire(router: SubscriptionRouter, sid: string): Promise<LiveLease | undefined> {
  const ac = new AbortController()
  const p = router.acquire(sid, ac.signal)
  const got = await Promise.race([p, Promise.resolve('pending' as const)]).catch(() => undefined)
  if (got === 'pending') { ac.abort(); await p.catch(() => {}); return undefined }
  return got
}

/** Go and Ollama full (one slot each), one step streaming on official balance. */
async function busyOnOfficial(store: MemoryStore): Promise<{ router: SubscriptionRouter; leases: LiveLease[] }> {
  const router = linesOf(store)
  await router.refresh(signal())
  const leases: LiveLease[] = []
  for (const sid of ['w-1', 'w-2', 'w-3']) {
    const lease = await router.acquire(sid, signal())
    expect(lease.admit()).toBe(true)
    leases.push(lease)
  }
  expect(leases.map(l => l.route).sort()).toEqual([OFFICIAL, 'go', 'ollama'])
  return { router, leases }
}

beforeEach(useClock)
afterEach(() => { vi.useRealTimers() })

describe('atk25 · 官方余额开关在有请求在途时必须能关（撤销后停得下来）', () => {
  for (const [title, opts] of [
    ['默认名字（默认额度组 / 接入点 1），面板显示并保存为 默认账号 / API Key 1', { official: true }],
    ['0.2.24 留下的第三方线路仍在库里开着，面板显示为关', { official: true, legacyThirdParty: true, renamed: true }],
    ['两者都有', { official: true, legacyThirdParty: true }],
  ] as const) {
    it(`${title}：关开关不被拒，之后 0 新官方租约，在途那一步照常说完`, async () => {
      const store = new MemoryStore(storedPlan(opts))
      const { router, leases } = await busyOnOfficial(store)
      try {
        const next = panelSave(router, 'owner', false)
        expect(() => router.save(next, true)).not.toThrow()
        expect(router.view('owner').channels?.find(c => c.id === OFFICIAL)?.enabled).toBe(false)
        expect(store.read().endpoints.find(e => e.route === OFFICIAL)).toMatchObject({ enabled: false, paidApproved: false })

        // Subscriptions still full: nothing more may go to official balance.
        expect((await tryAcquire(router, 'owner'))?.route).toBeUndefined()
        // The step already streaming on official finishes normally.
        const onOfficial = leases.find(l => l.route === OFFICIAL)!
        expect(() => onOfficial.finish({ state: 'ok' })).not.toThrow()
        // A free official slot is no reason either: the next request waits for a subscription slot.
        expect(await tryAcquire(router, 'owner')).toBeUndefined()
        leases.find(l => l.route === 'go')!.finish({ state: 'ok' })
        const next2 = await tryAcquire(router, 'owner')
        expect(next2?.route).toBe('go')
        next2?.finish({ state: 'ok' })
      } finally {
        for (const l of leases) l.finish({ state: 'ok' })
        router.dispose()
      }
    })
  }

  it('同样情形下开开关也不被拒：订阅满时下一个请求立刻用上官方余额', async () => {
    const store = new MemoryStore(storedPlan({ official: false, legacyThirdParty: true }))
    const router = linesOf(store)
    await router.refresh(signal())
    const leases: LiveLease[] = []
    try {
      for (const sid of ['w-1', 'w-2']) {
        const lease = await router.acquire(sid, signal())
        expect(lease.admit()).toBe(true)
        leases.push(lease)
      }
      expect(await tryAcquire(router, 'owner')).toBeUndefined()
      expect(() => router.save(panelSave(router, 'owner', true), true)).not.toThrow()
      await router.refresh(signal())
      const got = await tryAcquire(router, 'owner')
      expect(got?.route).toBe(OFFICIAL)
      if (got) leases.push(got)
    } finally {
      for (const l of leases) l.finish({ state: 'ok' })
      router.dispose()
    }
  })

  it('0.3.0 · 有请求在途时改订阅线路（上限、停用、换供应商）：在途位子不丢不重算，改动对新请求生效，官方不会被重新打开', async () => {
    const edits: Array<[string, (e: EndpointConfig) => EndpointConfig]> = [
      ['limit', e => ({ ...e, limit: 2 })],
      ['disable', e => ({ ...e, enabled: false })],
      ['provider', e => ({ ...e, providerRef: 'opencode-go-2' })],
    ]
    for (const [what, edit] of edits) {
      const store = new MemoryStore(storedPlan({ official: true }))
      const { router, leases } = await busyOnOfficial(store)
      try {
        // The owner switches official off and edits Go in the same save, with three steps in flight.
        const next = panelSave(router, 'owner', false)
        next.endpoints = next.endpoints.map(e => e.route === 'go' ? edit(e) : e)
        expect(() => router.save(next, true), what).not.toThrow()
        const v = router.view('owner')
        expect(v.channels?.find(c => c.id === OFFICIAL)?.enabled, `${what}: official off`).toBe(false)
        expect(store.read().endpoints.find(e => e.route === OFFICIAL), what).toMatchObject({ enabled: false, paidApproved: false })
        expect(router.seatsOut(), `${what}: the three in-flight seats are still counted once`).toBe(3)
        expect(v.endpoints.find(e => e.route === 'go')?.inFlight, `${what}: Go keeps its in-flight seat`).toBe(1)
        // Nothing new goes to official, whatever the edit.
        const extra = await tryAcquire(router, 'owner')
        expect(extra?.route, `${what}: no official seat`).not.toBe(OFFICIAL)
        if (what === 'disable') expect(extra?.route, 'a disabled Go takes nothing new').not.toBe('go')
        if (what === 'limit') expect(extra?.route, 'Go raised to 2 takes the next step').toBe('go')
        extra?.finish({ state: 'ok' })
        for (const l of leases.splice(0)) l.finish({ state: 'ok' })
        expect(router.seatsOut(), `${what}: every seat back`).toBe(0)
      } finally {
        for (const l of leases) l.finish({ state: 'ok' })
        router.dispose()
      }
    }
  })
})
