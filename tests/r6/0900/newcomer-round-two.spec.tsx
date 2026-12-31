// @vitest-environment jsdom
/** What stopped a newcomer in 0.9.0: no way to add a second provider, an update that made ⚡ vanish without a word, a
 * message that looked stuck while it waited for a quota, and a card that disagreed with the terminal. In memory only. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountsPlugin } from '../../../subscription/client-accounts.tsx'
import { GatewayCard } from '../../../subscription/client-gateway.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { WINDOW_ORDER, clock, windowName, windowRank, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { QuotaWaitLine } from '../../../subscription/client-pending.tsx'
import { SettingsInfo } from '../../../subscription/client-settings.tsx'
import { UpdatePanel } from '../../../subscription/client-updates.tsx'
import type { LiveMeter } from '../../../subscription/contracts.ts'
import type { GatewayStatus } from '../../../subscription/gateway-contract.ts'
import { gatewayRefusal } from '../../../subscription/harness/error-hints.mjs'
import type { UpdateAction, UpdateView } from '../../../subscription/update-contract.ts'
import { T0, cleanups, click, goUsed, iso, makeView, mountDock, ollamaLeft, setViewport, visibleText } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const HOUR = 3_600_000
const missing = () => ({ eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' }) as unknown as LiveMeter
const spent = (until: number): LiveMeter => ({ eligible: false, checkedAt: T0 - 5_000, windows: [
  { key: 'rolling', percent: 100, resetsAt: iso(until), status: 'ok' },
  { key: 'weekly', percent: 30, resetsAt: iso(T0 + 100 * HOUR), status: 'ok' },
  { key: 'monthly', percent: 20, resetsAt: iso(T0 + 240 * HOUR), status: 'ok' },
] })
const waiting = (until: number, over: Partial<LiveViewExt> = {}) => makeView({ meters: { go: spent(until), ollama: missing() },
  projection: { waiting: { reason: 'quota_reset', route: 'go', since: T0, until } }, ...over })

let box: HTMLDivElement, root: Root | undefined
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  box = document.createElement('div')
  document.body.append(box)
  setLocale('zh')
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.restoreAllMocks()
  resetLocaleForTests()
})
const $ = (name: string) => document.querySelector<HTMLElement>(`[data-sfl="${name}"]`)
const show = async (node: React.ReactNode) => {
  root ??= createRoot(box)
  await act(async () => { root!.render(node) })
}

describe('Adding an account of another provider', () => {
  /** The panel's own form, with a DSH that has only OpenCode Go set up. */
  const withForm = () => {
    const providers = { 'opencode-go': { displayName: 'OpenCode Go', apiKeyEnv: 'OPENCODE_GO_API_KEY' } }
    let undo: (() => void) | undefined
    accountsPlugin.apply({
      remote: {
        settings: { describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers } }] } }), mutate: async () => ({ ok: true, value: {} }) },
        credentials: { set: async () => ({ ok: true, value: null }) },
        llm: { listConfigurableProviders: async () => ({ ok: true, value: [{ provider: 'opencode-go', displayName: 'opencode-go', settingsNs: 'llm-pi-ai' }] }) },
      },
      effect: (run: () => () => void) => { undo = run() }, slots: { inject() {} },
    } as never)
    cleanups.push(() => undo?.())
  }

  it('is one line on the home page, with no empty card for a provider that is not connected', async () => {
    const d = await mountDock(box, makeView({ meters: { go: goUsed(12, 31, 18), ollama: missing() } }))
    await click(d.trigger())
    const p = d.panel()!
    expect([...p.querySelectorAll<HTMLElement>('[data-sfl-line]')].map(e => e.dataset.sflLine)).toEqual(['go'])
    expect(visibleText($('add-row')!)).toMatch(/^＋ 加账号\s*OpenCode Go、Ollama Cloud、NanoGPT 等 14 家$/)
    const cards = [...p.querySelectorAll('[data-sfl-line]')].at(-1)!
    expect(cards.compareDocumentPosition($('add-row')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens the form with the search box, on a provider that has no account yet', async () => {
    withForm()
    const d = await mountDock(box, makeView({ meters: { go: goUsed(12, 31, 18), ollama: missing() } }))
    await click(d.trigger())
    await click($('home-add-account')!)
    await vi.waitFor(() => expect($('acc-provider')).not.toBeNull())
    const form = $('add-account-dialog')!
    expect(form.querySelector('h2')!.textContent).toBe('加账号')
    expect($('acc-search')).not.toBeNull()
    expect((($('acc-provider') as HTMLSelectElement)).value).toBe('ollama-cloud')
  })

  it('has no second entry while nothing is set up, and none while the accounts file cannot be written', async () => {
    const d = await mountDock(box, makeView({ meters: { go: missing(), ollama: missing() } }))
    await click(d.trigger())
    expect($('setup-add')).not.toBeNull()
    expect($('add-row')).toBeNull()
    d.unmount()
    const locked = await mountDock(box, { ...makeView({ meters: { go: goUsed(12, 31, 18), ollama: ollamaLeft(10) } }), endpointsLocked: true })
    await click(locked.trigger())
    expect($('add-row')).toBeNull()
  })
})

describe('A message that waits for a quota', () => {
  const until = T0 + 2 * HOUR
  it('says on the entry that the quota is used up, not only that something waits', async () => {
    const d = await mountDock(box, waiting(until))
    const word = () => d.trigger().querySelector('.sfl-trigger-text')!.textContent
    expect(word()).toBe('用完了，等 ' + clock(until))
    await act(async () => setLocale('en'))
    expect(word()).toBe('Used up, back ' + clock(until))
  })

  it('names only the day on the entry when that is more than a day away', async () => {
    const d = await mountDock(box, waiting(T0 + 20 * 24 * HOUR))
    expect(d.trigger().querySelector('.sfl-trigger-text')!.textContent).toMatch(/^用完了，等 \d+月\d+日$/)
  })

  it('offers another provider in the panel, where that moves the message on', async () => {
    const d = await mountDock(box, waiting(until))
    await click(d.trigger())
    expect(visibleText($('waiting')!)).toContain('加一个别家账号，这条会自己接着答。不想等可点「停止生成」')
    expect($('wait-add-account')!.textContent).toBe('加账号')
  })

  it('does not offer it where a new account would change nothing', async () => {
    for (const over of [{ pick: 'go' as const }, { model: { id: 'kimi-k3', name: 'Kimi K3' } }]) {
      const d = await mountDock(box, waiting(until, over))
      await click(d.trigger())
      expect(visibleText($('waiting')!)).not.toContain('别家账号')
      expect($('wait-add-account')).toBeNull()
      d.unmount()
    }
  })

  it('is explained above the composer of that chat only, and gone once the wait ends', async () => {
    const line = (id: string) => <QuotaWaitLine id={id} readOnly={false}/>
    const other = document.createElement('div')
    document.body.append(other)
    const second = createRoot(other)
    cleanups.push(() => second.unmount())
    await show(line('sess-a'))
    await act(async () => second.render(line('sess-b')))
    const dock = document.createElement('div')
    document.body.append(dock)
    const d = await mountDock(dock, waiting(until), { id: 'sess-a' })
    expect(document.querySelectorAll('[data-sfl="quota-wait"]')).toHaveLength(1)
    expect($('quota-wait')!.textContent).toBe(`额度用完，约 ${clock(until)} 恢复，到时这条自己接着答。点 ⚡ 加一个别家账号，现在就能接着答。`)
    act(() => d.unmount())
    expect($('quota-wait')).toBeNull()
  })
})

describe('An update', () => {
  const at = (over: Partial<UpdateView>): UpdateView => ({ mode: 'notify', ...over })
  const mount = async (state: UpdateView, manage = false) => {
    const sent: UpdateAction[] = []
    await show(<UpdatePanel state={state} manage={manage} send={async a => { sent.push(a) }} refresh={() => {}}/>)
    return sent
  }

  it('says before and while it runs that ⚡ goes away and comes back', async () => {
    await mount(at({ available: '0.9.1' }))
    expect(box.textContent).toContain('更新时 ⚡ 会消失一会儿，装好自己回来。')
    await mount(at({ available: '0.9.1', notice: 'installing' }))
    expect(box.textContent).toBe('正在更新。⚡ 会消失一会儿，装好自己回来，请别关 DSH。')
  })

  it('names the new version once: it stays while this panel is open and the host forgets it', async () => {
    const sent = await mount(at({ updated: '0.9.1' }))
    expect($('updated-to')!.textContent).toBe('已更新到 0.9.1看更新了什么')
    expect(sent).toEqual([{ kind: 'updateSeen' }])
    const again = await mount(at({}))
    expect($('updated-to')).not.toBeNull()
    expect(again).toEqual([])
    act(() => root!.unmount())
    root = undefined
    await mount(at({}))
    expect(box.textContent).toBe('')
  })

  it('says when the old version came back, and still offers the new one', async () => {
    await mount(at({ available: '0.9.1', notice: 'restored' }))
    expect(box.textContent).toContain('更新失败，已恢复原版')
    expect($('update-now')).not.toBeNull()
  })
})

describe('The gateway card', () => {
  const MODEL = 'deepseek-v4.1-flash-1214', at = T0 + 2 * HOUR
  const status = (lastRefusal: object | null, over: Partial<GatewayStatus> = {}): GatewayStatus => ({
    revision: 1, enabled: true, allowMeteredPools: true, hasMeteredPool: true, phase: 'running', port: 18432, activeClients: 0,
    leases: { held: 0, active: 0, uncertain: 0 }, models: [{ id: MODEL, wires: ['openai-chat'] }],
    clients: [{ clientId: 'opencode', harnessId: 'opencode', model: MODEL, wire: 'openai-chat', maskedPrefix: 'sample…' }],
    telemetry: { totalActive: 0, capturedAt: T0, recentErrors: [], clients: [{ clientId: 'opencode', wire: 'openai-chat', lastSeenAt: T0, okCount: 2, errCount: 1,
      activeCount: 0, lastStatus: 429, lastErrorCode: 'RATE_LIMITED', lastModelCap: null, lastRefusal }] }, ...over } as GatewayStatus)
  const card = async (s: GatewayStatus) => {
    act(() => root?.unmount())
    root = undefined
    await show(<GatewayCard call={async cmd => cmd.kind === 'gatewayTools' ? { windows: true, installed: [], cli: 'x' } : s}/>)
    return $('gateway-telemetry-hint')?.textContent
  }

  it.each(['zh', 'en'] as const)('keeps newer client limits separate from a damaged file in %s', async lang => {
    setLocale(lang)
    await card(status(null, { capStore: { unreadable: true, unsupported: true, rejected: 0 } }))
    expect(box.textContent).toContain('client-caps.v1.json')
    expect(box.textContent).toMatch(lang === 'zh' ? /原文件已保留.*升级/ : /original file is unchanged.*upgrade/i)
    expect(box.textContent).not.toMatch(/clear --all|损坏|corrupt/i)
    await card(status(null, { capStore: { unreadable: true, rejected: 0 } }))
    expect(box.textContent).toMatch(lang === 'zh' ? /重启网关/ : /restart the gateway/i)
    expect(box.textContent).not.toMatch(/原文件已保留|original file is unchanged/i)
  })

  it('repeats the sentence and the time the tool printed', async () => {
    expect(await card(status({ reason: 'limits', at }))).toBe(gatewayRefusal('limits', { lang: 'zh', at, now: T0 }))
    expect(await card(status({ reason: 'limits', at }))).toContain(clock(at)!)
    act(() => { setLocale('en') })
    expect(await card(status({ reason: 'limits', at }))).toBe(gatewayRefusal('limits', { lang: 'en', at, now: T0 }))
  })

  it('drops it once that time has passed, and keeps the general advice for a reason it does not know', async () => {
    expect(await card(status({ reason: 'limits', at: T0 - 1 }))).toBeUndefined()
    for (const other of [null, { reason: 'later' }]) expect(await card(status(other))).toContain('订阅账号正忙，或者额度用完了')
  })

  it('names the switch to turn off on each site', async () => {
    const call = async (cmd: { kind: string }) => cmd.kind === 'gatewayTools' ? { windows: true, installed: [], cli: 'x' } : status(null)
    await show(<SettingsInfo hub={{ currentDock: () => undefined, subscribe: () => () => {}, registerDock: () => () => {}, call: async () => served(makeView()), gateway: call }}/>)
    expect($('gateway-overage-where')!.textContent).toMatch(/OpenCode Go：.*Use balance.*Go Teams.*Ollama Cloud：.*Auto-reload/)
  })
})

it('NanoGPT’s daily quota has a name, before the weekly one', () => {
  expect(windowName('daily')).toBe('今日')
  expect(windowRank('今日')).toBeLessThan(windowRank('本周'))
  setLocale('en')
  expect(windowName('daily')).toBe('Today')
  expect(['4 hours', '5 hours', 'Session', 'Today', 'This week', 'This month', 'Plan period'].map(windowRank)).toEqual(WINDOW_ORDER.map((_, i) => i))
})
