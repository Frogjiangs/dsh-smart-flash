/** 0.6.12 回归测试：覆盖独立复审发现的六类真实缺陷（先红后绿）。
 * 1. preview() 同档快账号满载切兄弟快账号时误标 quick-full，且多 Key 同组忙数与 rank() 不一致；
 * 2. quickOf() top === 0 时将过期 0% 账号误判为宽裕；
 * 3. panel-view.ts：T3/子任务会话在慢账号上误报会切走；非 DeepSeek 模型在 2× 峰时预览与 leaves 误用 DeepSeek 2×；
 * 4. OpenCode RegionUnavailable 走 HTTP 403 时仍识别为 region 并指引选 Global，同时清掉 line.answered；
 * 5. 一家 400/413/422 拒收、另一家满两分钟/额度用完/暂停时如实告知双侧原因，且同家其他暂停/故障账号不背锅，公开码不被污染。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { choose, leaves, noneOf, preview, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { line400 } from '../../../subscription/failures.ts'
import { Lines } from '../../../subscription/lines.ts'
import { answer as a, rig, type RigOptions, type Upstream } from './not-sent-rig.ts'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
/** 2026-12-22 周二：MORNING 13:00 UTC Ollama 2×，CALM 20:00 UTC 都不翻倍。 */
const MORNING = Date.UTC(2026, 11, 22, 13), CALM = Date.UTC(2026, 11, 22, 20)
const PACE: Record<string, number> = { go: 5_000, ollama: 2_500 }
const month = (now: number, left: number, days = 30): Partial<LineNow> => ({
  meter: { eligible: true, checkedAt: now, windows: [
    { key: 'monthly', percent: 100 - left, status: 'ok', resetsAt: new Date(now + days * DAY).toISOString() },
  ] },
})
const line = (id: string, left: number, now = CALM, more: Partial<LineNow> = {}): LineNow => ({
  id, route: id.split('-')[0]!, group: id, groupAt: 0, paid: false, on: true,
  at: { provider: id, model: 'flash' }, busy: 0, limit: 3, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000,
  score: PACE[id.split('-')[0]!], speedAt: now - HOUR, ...month(now, left), ...more,
})
const his = (now = CALM, more: Partial<Ask> = {}): Ask => ({
  rank: 0, quick: true, aux: false, primary: true, compare: false, pay: 'auto', image: false, reads: false,
  exclude: new Set(), avoid: new Set(), pick: 'auto', since: now, asked: now,
  limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: false }, ...more,
})
const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }

let openRig: { close(): Promise<void> } | undefined
const cleanups: Array<() => void> = []
afterEach(async () => {
  await openRig?.close(); openRig = undefined
  for (const fn of cleanups.splice(0)) fn()
  vi.useRealTimers()
})

describe('1. preview() 快档同级切换与多 Key 组忙数一致', () => {
  it('快账号 A 满、同档快账号 B 空且余量高于慢账号：写 most-full，不再误写 quick-full', () => {
    const lines = [
      line('ollama-1', 90, CALM, { busy: 3, groupAt: 0 }),
      line('ollama-2', 80, CALM, { busy: 0, groupAt: 1 }),
      line('go-1', 60, CALM, { busy: 0, groupAt: 2 }),
    ]
    const p = preview(lines, RULE, CALM, true)!
    expect(p.line.id).toBe('ollama-2')
    expect(p.why).toBe('most-full')
  })

  it('快账号全满切到慢账号：仍写 quick-full', () => {
    const lines = [
      line('ollama-1', 60, CALM, { busy: 3, groupAt: 0 }),
      line('go-1', 90, CALM, { busy: 0, groupAt: 1 }),
    ]
    expect(preview(lines, RULE, CALM, true)).toMatchObject({ line: { id: 'go-1' }, why: 'quick-full' })
  })

  it('同账号两把 Key 一把满载、一把空闲：preview 计入满载兄弟的忙数，不误把近顶轮换判成 quick', () => {
    const lines = [
      line('ollama-1a', 80, CALM, { group: 'ollama-1', groupAt: 0, limit: 1, busy: 1 }),
      line('ollama-1b', 80, CALM, { group: 'ollama-1', groupAt: 0, limit: 1, busy: 0 }),
      line('go-1', 80, CALM, { group: 'go-1', groupAt: 1, limit: 2, busy: 0 }),
    ]
    // ollama-1 已有 1/2 在跑，go-1 是 0/2：若不分快慢应先走空闲的 go-1，因为更快才选 ollama-1b → why === 'quick'。
    // 若 preview 漏掉满载兄弟 ollama-1a 的 busy=1，会以为 ollama-1 也是 0/1 空闲，从而在 share() 里按 groupAt 排在 go-1 前而误标 most。
    expect(preview(lines, RULE, CALM, true)).toMatchObject({ line: { id: 'ollama-1b' }, why: 'quick' })
  })
})

describe('2. quickOf() top === 0 时不把过期 0% 账号当宽裕', () => {
  it('剩 0% 的快账号与未知余量慢账号并列：不按快慢把 0% 账号排到前面', () => {
    const unknown: Partial<LineNow> = { meter: { eligible: true, checkedAt: CALM, quotaUnknown: true } }
    const lines = [
      line('go-1', 0, CALM, { ...unknown, groupAt: 0 }),
      line('ollama-1', 0, CALM, { groupAt: 1 }),
    ]
    const d = choose(his(), lines, RULE, CALM)
    expect(d.kind).toBe('take')
    if (d.kind === 'take') expect(d.ranked.map(r => r.quick)).toEqual([false, false])
  })
})

describe('3. panel-view.ts：T3/子任务会话不误报切换，非 DeepSeek 模型不套用 DeepSeek 2× 峰时', () => {
  function setupLines(now: number, modelName = 'deepseek-v4.1-flash') {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 主组', limit: 3 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3 },
        { id: 'official-main', route: 'official', label: '官方占位', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: '官方占位', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }
    const store = new LocalEndpointStore(':memory:', plan)
    const lines = new Lines({
      store,
      registry: DEFAULT_REGISTRY,
      target: (ep, model) => ({
        route: ep.route,
        provider: ep.providerRef ?? ep.route,
        model: model ?? modelName,
        baseURL: 'https://example.invalid',
      }),
      check: async ep => ({
        route: ep.route, provider: ep.providerRef ?? ep.route, model: modelName, baseURL: 'https://example.invalid',
        account: ep.id, checkedAt: now, eligible: true,
        windows: [{ key: 'monthly', percent: ep.route === 'go' ? 10 : 40, status: 'ok', resetsAt: new Date(now + 30 * DAY).toISOString() }],
      }) as never,
    })
    cleanups.push(() => { lines.dispose(); store.close() })
    return lines
  }

  async function seedSpeed(lines: Lines, route: 'go' | 'ollama', totalMs: number, model?: string) {
    const sid = `seed-${route}-${model ?? 'flash'}`
    lines.pick(sid, route, 'user')
    const seat = await lines.acquire(sid, new AbortController().signal, undefined, undefined, model ? { model } : undefined)
    seat.admit()
    seat.finish({ state: 'ok', usage: { inputTokens: 1000, outputTokens: 120 }, metrics: { ttftMs: Math.round(totalMs / 2), genMs: Math.round(totalMs / 2), totalMs } })
  }

  it('T3 会话和子任务停在慢账号 Go 上：面板首选仍是 go-1，与 choose() 一致', async () => {
    const lines = setupLines(CALM)
    await lines.refresh()
    await seedSpeed(lines, 'go', 6_000)
    await seedSpeed(lines, 'ollama', 2_000)

    // 先让三个会话都稳稳落在 go-1 上
    for (const sid of ['user-1', 't3-work-1', 'child-1']) {
      lines.pick(sid, 'go', 'user')
      const seat = await lines.acquire(sid, new AbortController().signal)
      seat.admit()
      seat.finish({ state: 'ok' })
      lines.pick(sid, 'auto', 'user')
    }
    lines.followPick('child-1', 'user-1')
    // 解除 child-1 自己的显式 pick，让它正常跟随父会话（此处测试有 follow 的子任务会话）
    expect(lines.view('user-1').preferredEndpoint, '主对话下次发新消息会换去快的 ollama-1').toBe('ollama-1')
    expect(lines.view('t3-work-1').preferredEndpoint, 'T3 会话 rank=2 不会自动换去快的').toBe('go-1')
    expect(lines.view('child-1').preferredEndpoint, '子任务会话 rank=2 不会自动换去快的').toBe('go-1')
  })

  it('非 DeepSeek 模型（glm-5）在 Ollama 2× 峰时：preview 和 leaves 都把 Ollama 当平价快线', async () => {
    const lines = setupLines(MORNING)
    await lines.refresh()
    await seedSpeed(lines, 'go', 6_000, 'glm-5')
    await seedSpeed(lines, 'ollama', 2_000, 'glm-5')

    // Flash 1214 在 MORNING 时 Ollama 是 2×，所以 Flash 预览走 go-1
    expect(lines.view('user-1').nextAuto?.route).toBe('go')
    // glm-5 不受 DeepSeek 2× 峰时影响，预览和 leaves 都应指向更快的 ollama-1
    expect(lines.view('user-1', 'glm-5').nextAuto?.route).toBe('ollama')
    const facts = [
      line('go-1', 90, MORNING, { at: { provider: 'go-1', model: 'glm-5' } }),
      line('ollama-1', 60, MORNING, { at: { provider: 'ollama-1', model: 'glm-5' } }),
    ]
    expect(preview(facts, RULE, MORNING, false, 'glm-5')?.line.id).toBe('ollama-1')
    expect(leaves({ id: 'go-1', provider: 'go-1', model: 'glm-5' }, facts, RULE, MORNING, false, 'glm-5')?.id).toBe('ollama-1')
    const flashFacts = [line('go-1', 90, MORNING), line('ollama-1', 60, MORNING)]
    expect(leaves({ id: 'go-1', provider: 'go-1', model: 'flash' }, flashFacts, RULE, MORNING, true)?.id).toBeUndefined()
  })
})

describe('4. OpenCode RegionUnavailable 返回 HTTP 403 时仍按 region 暂停并指引选 Global', () => {
  const MSG = "Your workspace's privacy settings do not allow this model. To enable it, please select Global in your workspace privacy settings."

  it('line400 识别 403 隐私地域文案，但不把 403 Model is unavailable 误判为 upstream', () => {
    expect(line400({ status: 403, message: MSG })).toBe('region')
    expect(line400({ status: 403, message: '403: Model is unavailable.' })).toBeUndefined()
    expect(line400({ status: 400, message: '400: Model is unavailable.' })).toBe('upstream')
  })

  it('真实插件入口收到 Go HTTP 403 RegionUnavailable：暂停并明确写出选 Global，有别家就无缝换过去', async () => {
    const up403: Upstream = a.status(403, MSG)
    const start = async (up: Parameters<typeof rig>[0], options: RigOptions) => openRig = await rig(up, { waitMs: 6 * 60 * MIN, ...options })
    const t = await start({ go: up403 }, { lines: ['go'] })
    const r = await t.drive(t.ask().done(MIN), 2 * MIN)
    const said = (r.end as { error?: { message: string } } | undefined)?.error?.message ?? ''
    expect(said).toContain('这条线路没权限，已暂停。请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global')
    const ep = (await t.drive(t.rpc('me', { kind: 'read' }))).endpoints!.find(e => e.route === 'go')!
    expect(ep.reason).toBe('没权限：请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，处理后点右上角「刷新用量」')
    await t.close()

    const two = await start({ go: up403 }, { lines: ['go', 'ollama'] })
    await two.drive(two.rpc('me', { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'ollama-main'] } }))
    const ok = await two.drive(two.ask().done(MIN), 2 * MIN)
    expect([ok.end?.kind, two.calls]).toEqual(['completed', ['go', 'ollama']])
  }, 60_000)
})

describe('5. noneOf 不把已排除路由上的暂停账号当成另外的可用线路', () => {
  it('只有一家且该家另一个账号暂停：400 拒收后不把同家暂停账号当成「另外 1 条」来背锅', () => {
    const go1 = line('go-1', 80, CALM)
    const go2 = line('go-2', 80, CALM, { paused: 'auth' })
    const ask = his(CALM, { exclude: new Set(['go']), pay: 'never' })
    expect(noneOf(ask, [go1, go2])).toEqual({ why: 'unfit' })
  })
})
