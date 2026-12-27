/**
 * Expected relative path in the tree: tests/r6/v32/auto-return.spec.ts
 * (same directory as the existing Lines unit tests lines-h1.spec.ts / official-off-history.spec.ts).
 *
 * 手选官方后关开关或官方模拟 402 回自动：view.pick 回到 auto，回退说明保留，旧 picked 的作者/时间不再出现；
 * 带 follow 的子会话不能改为继承父会话选择；同一会话再手选 auto 或由 T3 手选订阅时，来源/时间正确且说明清除；
 * 其他会话（手选订阅、仅 follow、未操作）不受影响。只用内存假方案/存储和真实 Lines 公开 API；时钟用假 Date，不等待。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const OFF = OFFICIAL_BALANCE_ROUTE
const BASE = Date.UTC(2026, 11, 20, 8, 0, 0)
const NOTE_OFF = '官方余额已关闭，这个会话已改回「自动」'
const NOTE_402 = '官方余额不足，已自动关闭。这个会话已改回「自动」'
const sig = () => new AbortController().signal
const cleanups: Array<() => unknown> = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) try { fn() } catch { /* every cleanup runs */ }
  vi.useRealTimers()
})

// Fixture shape from tests/r6/official-balance/lines-contract.spec.ts: in-memory store/plan/targets, real Lines.
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
function memStore(p: EndpointPlan): EndpointStore {
  let current = structuredClone(p)
  return {
    read: () => structuredClone(current),
    save: (next) => {
      current = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(current)
    },
  }
}
const plan = (): EndpointPlan => ({
  revision: 1,
  groups: [
    { id: 'go-main', route: 'go', label: 'Go', limit: 1 },
    { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
    { id: 'ds-main', route: OFF, label: '官方', limit: 1 },
  ],
  endpoints: [
    { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
    { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: true, providerRef: 'ollama-cloud' },
    { id: 'ds-1', label: '官方', route: OFF, group: 'ds-main', limit: 1, enabled: true, paidApproved: true, providerRef: 'deepseek' },
  ],
})
const withOfficial = (p: EndpointPlan, on: boolean): EndpointPlan => ({
  ...p,
  endpoints: p.endpoints.map(e => e.route === OFF ? { ...e, enabled: on, paidApproved: on } : e),
})
const make = (): Lines => {
  const l = new Lines({ store: memStore(plan()), registry: DEFAULT_REGISTRY, target })
  cleanups.push(() => l.dispose())
  return l
}

/** parent picks go; followOnly inherits it; child inherits then manually overrides with official; owner/ownerT3 pick official; other picks ollama via T3. */
function seed(l: Lines): void {
  vi.setSystemTime(BASE)
  l.pick('parent', 'go', 'user')
  l.followPick('followOnly', 'parent')
  vi.setSystemTime(BASE + 1_000)
  l.followPick('child', 'parent')
  l.pick('child', OFF, 'user')
  vi.setSystemTime(BASE + 2_000)
  l.pick('owner', OFF, 'user')
  vi.setSystemTime(BASE + 3_000)
  l.pick('ownerT3', OFF, 'user')
  vi.setSystemTime(BASE + 4_000)
  l.pick('other', 'ollama', 't3')
}

const FALLBACK_SESSIONS = [['owner', BASE + 2_000], ['ownerT3', BASE + 3_000], ['child', BASE + 1_000]] as const

function expectFallback(l: Lines, note: string): void {
  for (const [sid, oldAt] of FALLBACK_SESSIONS) {
    const v = l.view(sid)
    expect(v.pick, sid).toBe('auto')
    expect(v.message, sid).toBe(note)
    expect(v.picked, sid).toBeUndefined()
    expect(v.picked?.by, `${sid}: stale author`).not.toBe('user')
    expect(v.picked?.at, `${sid}: stale time`).not.toBe(oldAt)
  }
}

function expectOthersUntouched(l: Lines): void {
  const parent = l.view('parent')
  expect(parent.pick).toBe('go')
  expect(parent.picked).toEqual({ by: 'user', at: BASE })
  expect(parent.message).toBeUndefined()

  const followOnly = l.view('followOnly')
  expect(followOnly.pick).toBe('go')
  expect(followOnly.picked).toBeUndefined()
  expect(followOnly.message).toBeUndefined()

  const other = l.view('other')
  expect(other.pick).toBe('ollama')
  expect(other.picked).toEqual({ by: 't3', at: BASE + 4_000 })
  expect(other.message).toBeUndefined()

  const idle = l.view('idle')
  expect(idle.pick).toBe('auto')
  expect(idle.picked).toBeUndefined()
  expect(idle.message).toBeUndefined()
}

function expectAfterFallbackFlow(l: Lines, note: string): void {
  // The follow child stays auto after the parent changes pick; followOnly still inherits normally.
  vi.setSystemTime(BASE + 20_000)
  l.pick('parent', 'ollama', 'user')
  expect(l.view('child').pick).toBe('auto')
  expect(l.view('child').message).toBe(note)
  expect(l.view('followOnly').pick).toBe('ollama')

  // Same fallback session, now manually picked auto: fresh user attribution and the fallback note cleared.
  vi.setSystemTime(BASE + 30_000)
  l.pick('owner', 'auto', 'user')
  const auto = l.view('owner')
  expect(auto.pick).toBe('auto')
  expect(auto.picked).toEqual({ by: 'user', at: BASE + 30_000 })
  expect(auto.message).toBeUndefined()

  // A fallback session T3 picks a subscription line: fresh T3 attribution and the fallback note cleared.
  vi.setSystemTime(BASE + 40_000)
  l.pick('ownerT3', 'go', 't3')
  const t3 = l.view('ownerT3')
  expect(t3.pick).toBe('go')
  expect(t3.picked).toEqual({ by: 't3', at: BASE + 40_000 })
  expect(t3.message).toBeUndefined()
}

const STALE_REOPEN_WORDS = /已关闭|已停用|余额不足/

function expectReopened(l: Lines): void {
  for (const [sid] of FALLBACK_SESSIONS) {
    const v = l.view(sid)
    expect(v.pick, sid).toBe('auto')
    expect(v.picked, `${sid}: old author/time restored`).toBeUndefined()
    expect(v.message, `${sid}: stale fallback note`).toBeUndefined()
    expect(v.message ?? '', `${sid}: stale words`).not.toMatch(STALE_REOPEN_WORDS)
  }
}

function expectReopenFlow(l: Lines): void {
  expectReopened(l)

  vi.setSystemTime(BASE + 50_000)
  l.pick('parent', 'ollama', 'user')
  const child = l.view('child')
  expect(child.pick, 'child re-followed parent after official was reopened').toBe('auto')
  expect(child.picked).toBeUndefined()
  expect(child.message).toBeUndefined()
  expect(l.view('followOnly').pick).toBe('ollama')

  vi.setSystemTime(BASE + 60_000)
  l.pick('owner', 'auto', 'user')
  const auto = l.view('owner')
  expect(auto.pick).toBe('auto')
  expect(auto.picked).toEqual({ by: 'user', at: BASE + 60_000 })
  expect(auto.message).toBeUndefined()

  vi.setSystemTime(BASE + 70_000)
  l.pick('ownerT3', 'go', 't3')
  const t3 = l.view('ownerT3')
  expect(t3.pick).toBe('go')
  expect(t3.picked).toEqual({ by: 't3', at: BASE + 70_000 })
  expect(t3.message).toBeUndefined()
}

describe('手选官方后回自动', () => {
  it('关掉官方开关：回 auto、说明保留、旧 picked 清除、follow 不继承、再手选来源/时间正确且说明清除、其他会话不动', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const l = make()
    seed(l)
    expect(l.view('followOnly').pick).toBe('go')
    expect(l.view('child')).toMatchObject({ pick: OFF, picked: { by: 'user', at: BASE + 1_000 } })

    vi.setSystemTime(BASE + 10_000)
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(l.isOfficialEnabled()).toBe(false)

    expectFallback(l, NOTE_OFF)
    expectOthersUntouched(l)
    expectAfterFallbackFlow(l, NOTE_OFF)
  })

  it('官方 402：回 auto、说明保留、旧 picked 清除、follow 不继承、再手选来源/时间正确且说明清除、其他会话不动', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const l = make()
    seed(l)

    vi.setSystemTime(BASE + 5_000)
    const seat = await l.acquire('owner', sig())
    expect(seat.route).toBe(OFF)
    expect(seat.admit()).toBe(true)
    vi.setSystemTime(BASE + 10_000)
    seat.finish({ state: 'refused', reason: 'billing' })
    expect(l.isOfficialEnabled()).toBe(false)

    expectFallback(l, NOTE_402)
    expectOthersUntouched(l)
    expectAfterFallbackFlow(l, NOTE_402)
  })

  it('手动关闭后重新打开官方：仍为 auto、不恢复旧选择人/时间、无过期关闭说明、子会话不重新跟随、之后新手选正常', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const l = make()
    seed(l)

    vi.setSystemTime(BASE + 10_000)
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(l.isOfficialEnabled()).toBe(false)
    expectFallback(l, NOTE_OFF)

    vi.setSystemTime(BASE + 40_000)
    l.save(withOfficial(l.endpointPlan(), true), true)
    expect(l.isOfficialEnabled()).toBe(true)
    expectReopenFlow(l)
  })

  it('模拟 402 关闭后重新打开官方：仍为 auto、不恢复旧选择人/时间、无过期停用/余额不足说明、子会话不重新跟随、之后新手选正常', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const l = make()
    seed(l)

    vi.setSystemTime(BASE + 5_000)
    const seat = await l.acquire('owner', sig())
    expect(seat.route).toBe(OFF)
    expect(seat.admit()).toBe(true)
    vi.setSystemTime(BASE + 10_000)
    seat.finish({ state: 'refused', reason: 'billing' })
    expect(l.isOfficialEnabled()).toBe(false)
    expectFallback(l, NOTE_402)

    vi.setSystemTime(BASE + 40_000)
    l.save(withOfficial(l.endpointPlan(), true), true)
    expect(l.isOfficialEnabled()).toBe(true)
    expectReopenFlow(l)
  })
})
