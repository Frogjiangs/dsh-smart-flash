// @vitest-environment jsdom
/** panel-live · real-usage walkthrough TDD regression suite:
 *  1. Waiting / queued state (projection.waiting) visible in 「本会话」.
 *  2. Real upstream 429 cooldown & 401/402/403 config pause never masquerade as grey 「待刷新」; recovery countdown shown.
 *  3. 3+ folded accounts never hide rate-limited / auth-failed accounts (sort, header badge, fold toggle summary, colors & countdown).
 *  4. Empty not-set-up screen says 「未接入」 once (no 5x repetition) with CTA above compact route pills.
 *  5. Quota-unknown (no-bar) routes say 「按实际返回判断」; PAYG official balance lives on the bottom official row.
 *  6. A window past its reset time marks the row stale 待刷新, and Host autoNext marks its account 下一个.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import type { LiveAccountMeter, LiveMeter, LiveRoute } from '../../../subscription/contracts.ts'
import {routeAccountsStatus} from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, defaultPlan, iso, makeView, mountDock, setViewport, statusesOf, visibleText } from './fixture.tsx'
import {accountsOf,capacityOf,diagnoseRouteMeter,pickStatus,sessionFacts} from './served.ts'

const MISSING = { eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' } as unknown as LiveMeter

const okGo = (r = 37, w = 15, m = 5, at = T0 - 12_000): LiveMeter => ({
  eligible: true,
  checkedAt: at,
  windows: [
    { key: 'rolling', percent: r, resetsAt: iso(T0 + 2 * 3_600_000), status: 'ok' },
    { key: 'weekly', percent: w, resetsAt: iso(T0 + 3 * 86_400_000), status: 'ok' },
    { key: 'monthly', percent: m, resetsAt: iso(T0 + 18 * 86_400_000), status: 'ok' },
  ],
})

const okOllama = (usd = 42, allow = 60, at = T0 - 12_000): LiveMeter => ({
  eligible: true,
  checkedAt: at,
  includedUsd: usd,
  allowanceUsd: allow,
})

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('1 · 排队中明确显示“在等什么”', () => {
  it('replaces the idle line in 「本会话」 with the capacity wait', async () => {
    const plan = defaultPlan()
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { inFlight: 2, groupInFlight: 2, state: 'full' },
        'ollama-1': { inFlight: 3, groupInFlight: 3, state: 'full' },
      }),
      projection: {
        lastReceipt: { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: 'deepseek-v4.1-flash', admittedAt: T0 - 30_000, state: 'ok', input: 100, output: 20 },
        waiting: { reason: 'capacity', since: T0 - 12_000, until: T0 + 48_000 },
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const waitEl = p.querySelector('[data-sfl="waiting"]')
    expect(waitEl).not.toBeNull()
    expect(waitEl!.textContent).toContain('正在排队')
    expect(waitEl!.textContent).toContain('订阅都满了')
    expect(waitEl!.textContent).toContain('已等 12 秒')
    // Screen readers must not also hear "nothing in progress" while a message waits.
    expect(p.querySelector('[data-sfl="in-flight"]')).toBeNull()
  })

  it('surfaces rate_limited wait with route name and active cooldown countdown', async () => {
    const plan = defaultPlan()
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 28_000 },
      }),
      projection: {
        waiting: { reason: 'rate_limited', route: 'go', since: T0 - 5_000, until: T0 + 28_000 },
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const waitEl = d.panel()!.querySelector('[data-sfl="waiting"]')!
    expect(waitEl).not.toBeNull()
    expect(waitEl.textContent).toContain('OpenCode Go')
    expect(waitEl.textContent).toContain('限流')
    expect(waitEl.textContent).toMatch(/约 \d\d:\d\d:28 恢复/)
  })
})

describe('2 · 真实上游 429 限流与 401 暂停不伪装成灰色“待刷新”，并展示恢复倒计时', () => {
  it('diagnoses real routing.ts upstream 429 (stale meter + endpoint checkState=cooldown) as amber 限流中 with countdown', async () => {
    const plan = defaultPlan()
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 45_000 },
      }),
      meters: {
        go: { ...okGo(37, 15, 5, T0 - 20_000), eligible: false, stale: true, reason: '额度读数已过期，派工前会重新查询' },
        ollama: okOllama(),
      },
    })
    const goDiag = diagnoseRouteMeter(view, 'go', T0)
    expect(goDiag).toMatchObject({ state: 'unavailable', tag: '限流中', tone: 'warn', status: { kind: 'rate', until: T0 + 45_000 } })

    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const goBtn = p.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    const goLine = p.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    expect(goBtn.getAttribute('aria-label')).toBe('OpenCode Go：限流中')
    expect(goLine.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('lim')
    const word = goLine.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(word.textContent).toMatch(/^限流中 · 约 \d\d:\d\d:45 恢复$/)
    expect(word.getAttribute('data-tone')).toBe('warn')
    expect(visibleText(goLine)).toMatch(/约 \d\d:\d\d:45 恢复/)
    expect(visibleText(goLine)).not.toContain('待更新')
  })

  it('diagnoses real routing.ts upstream 401 config pause as red 密钥失效 (not grey 待刷新), and avoids 读取失败 on mixed 429+401', async () => {
    const plan = defaultPlan()
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 28_000 },
        'ollama-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 500_000, reason: '「Ollama 主接入」凭据无效（401），已暂停 10 分钟；请检查 API Key 后点 ↻' },
      }),
      meters: {
        go: { ...okGo(45, 20, 10, T0 - 20_000), eligible: false, stale: true, reason: '额度读数已过期，派工前会重新查询' },
        ollama: { ...okOllama(15, 20, T0 - 20_000), eligible: false, stale: true, reason: '额度读数已过期，派工前会重新查询' },
      },
    })
    const diags = { go: diagnoseRouteMeter(view, 'go', T0), ollama: diagnoseRouteMeter(view, 'ollama', T0) } as Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>>
    expect(diags.go).toMatchObject({ tag: '限流中', tone: 'warn' })
    expect(diags.ollama).toMatchObject({ tag: '密钥无效', tone: 'bad' })
    expect(pickStatus('auto', diags)).toEqual({ tag: '限流中', tone: 'warn' })

    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const olBtn = p.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
    const olLine = p.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    expect(olBtn.getAttribute('aria-label')).toBe('Ollama Cloud：密钥无效')
    expect(olLine.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('bad')
    const word = olLine.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(word.textContent).toBe('密钥无效')
    expect(word.getAttribute('data-tone')).toBe('bad')
    expect(visibleText(olLine)).not.toContain('读取失败')
  })

  it('shows short retryAtMs cooldown recovery even when the route also has a long window reset time', async () => {
    const plan = defaultPlan()
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 45_000, reason: 'HTTP_429' },
      }),
      meters: {
        go: {
          eligible: false,
          checkedAt: T0 - 10_000,
          reason: 'RATE_LIMITED',
          windows: [{ key: 'rolling', percent: 82, resetsAt: iso(T0 + 38 * 60_000), status: 'rate-limited' }],
        },
        ollama: okOllama(),
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const goLine = d.panel()!.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    const word = goLine.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(word.textContent).toMatch(/^限流中 · 约 \d\d:\d\d:45 恢复$/)
  })
})

describe('3 · 三个以上账号时，异常账号（限流 / 密钥失效）立即可见', () => {
  const threePlan: EndpointPlan = {
    revision: 5,
    groups: [
      { id: 'go-a', route: 'go', label: 'Go 主号', limit: 2 },
      { id: 'go-b', route: 'go', label: 'Go 备用号', limit: 2 },
      { id: 'go-c', route: 'go', label: 'Go 公司号', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3 },
      { id: 'official-main', route: 'official', label: '官方占位', limit: 1 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go 主号', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-2', label: 'Go 备用号', route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'go-3', label: 'Go 公司号', route: 'go', group: 'go-c', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
      { id: 'ollama-1', label: 'Ollama Cloud', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: '官方占位', route: 'official', group: 'official-main', limit: 1, enabled: false },
    ],
  }
  const acct = (group: string, label: string, meter: LiveMeter, usable = true, route = 'go'): LiveAccountMeter =>
    ({ route, group, label, meter, limit: 2, limitSource: 'default', inFlight: 0, usable })

  it('surfaces a 401 fault and 429 cooldown on the route button and every visible row, with colors & countdown', async () => {
    const view = makeView({
      endpointPlan: threePlan,
      endpoints: statusesOf(threePlan, {
        'go-2': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 38_000 },
        'go-3': { state: 'cooldown', checkState: 'fail', reason: 'INVALID_CREDENTIAL' },
      }),
      meters: { go: okGo(37, 15, 5), ollama: okOllama() },
      accounts: [
        acct('go-a', 'Go 主号', okGo(37, 15, 5), true, 'go'),
        acct('go-b', 'Go 备用号', { ...okGo(20, 10, 5, T0 - 15_000), eligible: false, stale: true, reason: '额度读数已过期，派工前会重新查询' }, false, 'go'),
        acct('go-c', 'Go 公司号', { eligible: false, checkedAt: T0 - 8_000, reason: 'INVALID_CREDENTIAL' }, false, 'go'),
        acct('ollama-main', 'Ollama Cloud', okOllama(), true, 'ollama'),
      ],
    })

    const accts = accountsOf(view, 'go', T0)
    // Faulted account sorts first; per-group endpoint scoping identifies go-b as 限流中 (not 待刷新)!
    expect(accts.map(a => [a.label, a.diag.tag])).toEqual([
      ['Go 公司号', '密钥无效'],
      ['Go 备用号', '限流中'],
      ['Go 主号', '可用'],
    ])
    expect(routeAccountsStatus(diagnoseRouteMeter(view, 'go', T0), accts)).toEqual({
      tag: '1/3 密钥无效',
      tone: 'bad',
    })

    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const goBtn = p.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    // The route button warns in red even while 1 account is ready.
    expect(goBtn.getAttribute('aria-label')).toBe('OpenCode Go：1/3 密钥无效')
    // All three rows are shown from the start, in plan order; the faulted row is red for 密钥失效.
    const goLine = p.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    const rows = [...goLine.querySelectorAll<HTMLElement>('[data-sfl-account]')]
    expect(rows.map(r => r.getAttribute('data-sfl-account'))).toEqual(['go-a', 'go-b', 'go-c'])
    expect(rows.map(r => r.getAttribute('data-kind'))).toEqual(['ok', 'lim', 'bad'])
    expect(p.querySelector('[data-sfl="accounts-more"]')).toBeNull()
    const rowC = rows[2]!
    expect(rowC.querySelector('[data-sfl="account-word"]')?.textContent).toBe('密钥无效')
    expect(rowC.querySelector('[data-sfl="account-word"]')?.getAttribute('data-tone')).toBe('bad')
    expect(rows[0]!.querySelector('[data-sfl="account-word"]')?.textContent).toBe('可用')
    expect(rows[0]!.querySelector('[data-sfl="account-word"]')?.getAttribute('data-tone')).toBe('ok')

    // The rate-limited row is amber with its 38s recovery countdown.
    const rowB = rows[1]!
    expect(rowB.getAttribute('data-kind')).toBe('lim')
    const wordB = rowB.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(wordB.textContent).toMatch(/^限流中 · 约 \d\d:\d\d:38 恢复$/)
    expect(wordB.getAttribute('data-tone')).toBe('warn')
  })
})

describe('4 · 未接入时一屏不再重复五遍“未接入”，引导按钮置于首位', () => {
  it('omits the 3 redundant visual 未接入 tags when noneSetUp while keeping accessible names and CTA', async () => {
    const d = await mountDock(container, makeView({ meters: { go: MISSING, ollama: MISSING }, receipts: [] }))
    await click(d.trigger())
    const p = d.panel()!
    const text = visibleText(p)
    // Header says 「还没有接入订阅」 once; zero repeated visual 「未接入」 pills on the 3 route buttons.
    expect(text.match(/还没加订阅账号/g)).toHaveLength(1)
    expect(text.match(/未接入/g) ?? []).toHaveLength(0)
    expect(p.querySelector('[data-sfl-route="go"]')?.getAttribute('aria-label')).toBe('OpenCode Go：未接入')
    // The segment row takes one row; the empty CTA now comes after it.
    const empty = p.querySelector('[data-sfl="setup-empty"]')!
    const seg = p.querySelector('[data-sfl="pick-seg"]')!
    expect(seg.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('5 · 无额度条线路（quotaUnknown）写「按实际返回判断」，官方线在底部', () => {
  it('shows 按实际返回判断 for subscription quotaUnknown and the official row for PAYG', async () => {
    const base = defaultPlan()
    const plan: EndpointPlan = {
      ...base,
      groups: [
        ...base.groups,
        { id: 'qwen-main', route: 'qwen-token-plan-cn', label: '默认账号', limit: 2 },
        { id: 'ds-main', route: 'deepseek-api', label: 'DeepSeek 官方余额', limit: 4 },
      ],
      endpoints: [
        ...base.endpoints,
        { id: 'qwen-1', label: 'Qwen CN', route: 'qwen-token-plan-cn', group: 'qwen-main', limit: 2, enabled: true, providerRef: 'qwen-token-plan-cn' },
        { id: 'ds-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'ds-main', limit: 4, enabled: true, providerRef: 'deepseek', paidApproved: true },
      ],
    }
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      channels: [
        { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
        { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'default' },
        { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN', shortName: 'Qwen CN', billing: 'subscription', quota: 'none', enabled: true, autoEnrolled: true, limit: 2, limitSource: 'default' },
        { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', billing: 'payg', quota: 'deepseek', enabled: true, autoEnrolled: false, paidApproved: true, limit: 4, limitSource: 'default' },
      ],
      meters: {
        go: okGo(),
        ollama: okOllama(),
        'qwen-token-plan-cn': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
        'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const qwen = p.querySelector<HTMLElement>('[data-sfl-line="qwen-token-plan-cn"]')!
    const qwenBtn = p.querySelector<HTMLButtonElement>('[data-sfl-route="qwen-token-plan-cn"]')!
    expect(qwen.querySelector('[data-sfl="pool"]')?.textContent).toBe('查不到额度')
    expect(qwenBtn.getAttribute('aria-label')).toBe('Qwen Token Plan CN：可用 · 查不到额度')
    expect(visibleText(qwen).match(/查不到额度/g)).toHaveLength(1)
    expect(visibleText(qwen).match(/查不到/g)).toHaveLength(1)
    // The PAYG official line is not a quota line; it sits on the bottom official row.
    expect(p.querySelector('[data-sfl-line="deepseek-api"]')).toBeNull()
    expect(p.querySelector('[data-sfl="official-text"]')?.textContent).toBe('开')
    expect(p.querySelector('[data-sfl="official-row"]')?.textContent).not.toContain('查不到')
  })
})

describe('6 · 窗口过了重置时间标待刷新 & autoNext 那一行写「下一个」', () => {
  it('marks the row stale 待刷新 when a window is past its reset time', async () => {
    const view = makeView({
      meters: {
        go: {
          eligible: true,
          checkedAt: T0 - 5_000,
          windows: [
            { key: 'rolling', percent: 35, resetsAt: iso(T0 - 60_000), status: 'ok' },
            { key: 'weekly', percent: 42, resetsAt: iso(T0 + 3 * 86_400_000), status: 'ok' },
            { key: 'monthly', percent: 28, resetsAt: iso(T0 + 15 * 86_400_000), status: 'ok' },
          ],
        },
        ollama: okOllama(),
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const row = d.panel()!.querySelector('[data-sfl-line="go"] [data-sfl-account]')!
    expect(row.getAttribute('data-kind')).toBe('stale')
    expect(row.querySelector('[data-sfl="account-word"]')?.textContent).toBe('待更新')
  })

  it('marks the Host autoNext account as 下一个 on its row when pick is auto', async () => {
    const view = makeView({
      accounts: [
        { route: 'go', group: 'go-main', label: '默认账号', meter: okGo(), limit: 2, limitSource: 'default', inFlight: 0, usable: true, autoNext: true },
        { route: 'ollama', group: 'ollama-main', label: '默认账号', meter: okOllama(), limit: 3, limitSource: 'default', inFlight: 0, usable: true },
      ],
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!
    const row = p.querySelector('[data-sfl-line="go"] [data-sfl-account="go-main"]')!
    expect(row.getAttribute('data-kind')).toBe('cur')
    expect(row.querySelector('[data-sfl="account-word"]')?.textContent).toBe('下一条用它')
    expect([...p.querySelectorAll('[data-sfl="account-word"]')].map(el => el.textContent)).toEqual(['下一条用它', '可用'])
  })
})
