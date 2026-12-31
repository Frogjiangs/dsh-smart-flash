// @vitest-environment jsdom
/** DSH 0.4 drops messages its summary request cannot hold. The user is told before and after. In memory only. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { QuotaWaitLine, leftOutText } from '../../../subscription/client-pending.tsx'
import { createCompactionProjection } from '../../../subscription/compaction.ts'
import type { LiveCompaction, LiveLeftOut, LiveView } from '../../../subscription/contracts.ts'
import { createLeftOut } from '../../../subscription/left-out.ts'
import { createHostProviders } from '../../../subscription/host-providers.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { T0, cleanups, defaultPlan, makeView, mountDock, statusesOf } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const status = (declaredWindow = 128_000): LiveCompaction => ({ preset: 'full', declaredWindow, lineWindow: declaredWindow, triggerTokens: 0 })
const project = (value?: object, version = '0.4.0-rc.2') => createCompactionProjection({ settings: { describe: () => value ? [{ ns: 'compaction-basic', value }] : [] }, on: () => undefined }, version)(status())

describe('the limit DSH works with', () => {
  it('is the window less the room for the summary, and unknown where the owner changed how DSH compacts', () => {
    expect(project()).toMatchObject({ triggerTokens: 95_232, summaryTokens: 105_979 })
    expect(project({ minSummaryTokens: 4_096 }).summaryTokens).toBe(128_000 - 5_462 - 175)
    for (const own of [{ maxSummaryOmissions: 0 }, { auto: false }, { retainTail: true }, { summarizationProvider: 'go', summarizationModel: 'x' }]) expect(project(own)).not.toHaveProperty('summaryTokens')
    expect(project(undefined, '0.3.0-rc.2')).not.toHaveProperty('summaryTokens')
  })
})

describe('what is dropped', () => {
  type Row = { type: string; data: object; tokens?: number }
  const said = (chars: number): Row => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(chars) }] }, tokens: chars / 4 + 8 })
  const answer = (input: number): Row => ({ type: 'assistant/message', data: { usage: { inputTokens: input, outputTokens: 50 }, message: { content: [{ type: 'text', text: 'ok' }] } }, tokens: 20 })
  const result = (chars: number): Row => ({ type: 'tool/result', data: {}, tokens: chars / 4 })
  const chat = (rows: Row[], shown = rows.map((_, i) => i)) => ({ rows, shown, get seq() { return rows.length }, eventAt: (i: number) => rows[i] && { seq: i, ...rows[i] }, requestHeader: () => undefined })
  const note = (c: ReturnType<typeof chat>, windows = new Map([['small', 128_000], ['big', 1_000_000]]), compaction = project(), view?: Pick<LiveView, 'endpoints' | 'autoMayBill'>) => {
    const nodes = c.shown.map(seq => ({ seq, tokens: c.rows[seq]!.tokens ?? 0, heuristicTokens: c.rows[seq]!.tokens ?? 0 })), total = nodes.reduce((n, x) => n + x.tokens, 0)
    return createLeftOut(() => ({ measure: () => ({ totalTokens: total, surfaceTokens: total, nodes }) }))(c, compaction, windows, view)
  }
  it('names the long text and the account to switch off, before the next message', () => {
    expect(note(chat([said(440_000), answer(110_000)]))).toEqual({ when: 'next', messages: 1, chars: 440_000, small: ['small'] })
    expect(note(chat([said(440_000), answer(110_000)]), new Map([['small', 128_000]]))).toEqual({ when: 'next', messages: 1, chars: 440_000 })
  })
  it('advises switching the small account off only while a bigger one can answer, and never into the official balance', () => {
    const long = () => chat([said(440_000), answer(110_000)]), lost = { when: 'next', messages: 1, chars: 440_000 }
    const view = (big: string, autoMayBill?: true) => ({ endpoints: [{ id: 'small', state: 'ready' }, { id: 'big', state: big }], ...autoMayBill ? { autoMayBill } : {} }) as never
    // Used up, refused, told to wait, or not confirmed: the chat would fail, or be charged.
    for (const state of ['cooldown', 'disabled']) for (const pays of [undefined, true] as const) expect(note(long(), undefined, undefined, view(state, pays))).toEqual(lost)
    for (const state of ['ready', 'full']) {
      expect(note(long(), undefined, undefined, view(state))).toEqual({ ...lost, small: ['small'] })
      expect(note(long(), undefined, undefined, view(state, true))).toEqual({ ...lost, small: ['small'], pays: true })
    }
  })
  it('does not name an account below 128k, which never lowers the window', () => {
    expect(note(chat([said(440_000), answer(110_000)]), new Map([['tiny', 64_000], ['small', 128_000], ['big', 1_000_000]]))).toMatchObject({ small: ['small'] })
  })
  it('is silent while a summary can hold it all, for tool results that DSH shortens first, and for a message still unanswered', () => {
    expect(note(chat([said(400_000), answer(100_000)]))).toBeUndefined()
    expect(note(chat([said(200_000), answer(50_000), result(300_000), answer(125_000)]))).toBeUndefined()
    expect(note(chat([said(400), answer(100), said(440_000)]))).toBeUndefined()
  })
  it('counts an earlier short message too, and not one the checkpoint quotes', () => {
    expect(note(chat([said(400), answer(100), said(440_000), answer(110_000)]))).toMatchObject({ messages: 2, chars: 440_400 })
    expect(note(chat([said(440_000), answer(110_000), said(400), answer(110_100)]))).toMatchObject({ messages: 1, chars: 440_000 })
  })
  it('says it is gone after DSH did it, until the text is sent again or three messages later', () => {
    const compaction: Row[] = [{ type: 'compaction/summary', data: { omittedSeqs: [0], shadowedTokenCount: 110_028 } }, { type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 'c' }, content: [{ type: 'text', text: 'summary' }] }, tokens: 10 }]
    const rows = [said(440_000), answer(110_000), ...compaction, said(40), answer(60)]
    expect(note(chat(rows, [3, 4, 5]))).toEqual({ when: 'gone', messages: 1, chars: 440_000, small: ['small'] })
    expect(note(chat([...rows, said(40), said(40)], [3, 4, 5, 6, 7]))).toMatchObject({ when: 'gone' })
    expect(note(chat([...rows, said(40), said(40), said(40)], [3, 4, 5, 6, 7, 8]))).toBeUndefined()
    expect(note(chat([...rows, said(300_000)], [3, 4, 5, 6]))).toBeUndefined()
  })
  it('is silent once DSH has stopped compacting the chat', () => {
    expect(note(chat([said(440_000), answer(110_000), { type: 'compaction/end', data: { error: 'summarization input of about 110030 tokens leaves fewer than 16384 output tokens' } }, said(40), answer(110_100)], [0, 1, 3, 4]))).toBeUndefined()
  })
})

describe('the line above the composer', () => {
  let root: Root | undefined
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(T0); setLocale('zh') })
  afterEach(() => { for (const fn of cleanups.splice(0)) act(() => fn()); act(() => root?.unmount()); root = undefined; vi.restoreAllMocks(); document.body.innerHTML = ''; resetLocaleForTests() })
  const line = async (leftOut: LiveLeftOut, running = false) => {
    const at = document.createElement('div'), dock = document.createElement('div'); document.body.append(at, dock)
    root = createRoot(at); await act(async () => root!.render(<QuotaWaitLine id="sess-a" readOnly={false}/>))
    await mountDock(dock, makeView({ leftOut, ...running ? { projection: { active: { route: 'go' } } as never } : {} }), { id: 'sess-a' })
    return document.querySelector('[data-sfl="quota-wait"]')?.textContent ?? null
  }
  it('tells what will be lost and how to keep it, and stays hidden while running', async () => {
    const text = await line({ when: 'next', messages: 1, chars: 440_000, small: ['ollama-1'] })
    expect(text).toMatch(/^再发一条，DSH 就会先压缩对话，前面的 1 条消息（约 44 万字符）会整条丢掉，模型不再看得到。想留住就先到「管理线路和账号」停用窗口较小的 .+，这个对话聊完再打开。$/)
    for (const fn of cleanups.splice(0)) act(() => fn()); act(() => root?.unmount()); root = undefined; document.body.innerHTML = ''
    expect(await line({ when: 'next', messages: 1, chars: 440_000, small: ['ollama-1'] }, true)).toBeNull()
  })
  it('tells what is lost, and what to do without a bigger account', async () => {
    expect(await line({ when: 'gone', messages: 2, chars: 8_000 })).toBe('DSH 压缩对话时丢掉了前面的 2 条消息（约 8000 字符），模型看不到原文，只剩后面的回答。想接着问原文，请新开对话，把材料拆成几份发。')
  })
  it.each(['zh', 'en'] as const)('says to turn the official balance off first (%s)', async lang => {
    setLocale(lang)
    expect(await line({ when: 'next', messages: 1, chars: 440_000, small: ['ollama-1'], pays: true })).toMatch(lang === 'zh'
      ? /想留住就先关掉面板左下角的「官方余额」以免扣费，再到「管理线路和账号」停用窗口较小的 .+，这个对话聊完再打开。$/
      : /To keep them, first turn off Official Balance at the bottom left of the panel to avoid charges, then disable .+ in Manage routes and accounts until you are done with this chat\.$/)
  })
  it.each([['zh', 'OpenCode Go · 默认账号', 'OpenCode Go · 密钥 2'], ['en', 'OpenCode Go · Default account', 'OpenCode Go · Key 2']] as const)('tells two accounts of one provider apart (%s)', (lang, first, second) => {
    setLocale(lang)
    const plan = defaultPlan(), go = plan.endpoints[0]!, group = plan.groups[0]!
    group.label = '默认额度组'; go.label = 'OpenCode Go'
    plan.groups.push({ ...group, id: 'go-g2', label: 'OpenCode Go 2' }); plan.endpoints.push({ ...go, id: 'go-2', group: 'go-g2', label: '密钥 2', providerRef: 'opencode-go-2' })
    const text = (id: string) => leftOutText(served(makeView({ endpointPlan: plan, endpoints: statusesOf(plan), leftOut: { when: 'next', messages: 1, chars: 440_000, small: [id] } }), T0), true)
    expect(text('go-1')).toContain(first)
    expect(text('go-2')).toContain(second)
  })
  it.each(['zh', 'en'] as const)('identifies all smaller windows even after changing the chat route (%s)', async lang => {
    setLocale(lang)
    const text = await line({ when: 'next', messages: 2, chars: 503_000, small: ['go-1', 'ollama-1'], pays: true, preset: true })
    expect(text).toMatch(lang === 'zh'
      ? /关掉.+官方余额.+把.+Go.+Ollama.+这 2 个小窗口账号都停用.+长文/
      : /turn off Official Balance.+disable both accounts with smaller windows.+Go.+Ollama.+Long/)
  })
  it('reads well in English', async () => {
    setLocale('en')
    expect(await line({ when: 'next', messages: 1, chars: 440_000, preset: true })).toBe('Your next message makes DSH compact this chat. 1 earlier message (about 440k characters) will be dropped and the model will no longer see them. To keep them, first set Auto context compaction to Long.')
  })
  it('excludes paid official lines from subWindows so a lone small subscription is never told to switch off into billing', async () => {
    const eps = [
      { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'ds-1', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', label: 'DeepSeek 官方余额', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepseek' },
    ]
    const providers = {
      'ollama-cloud': { apiKeyEnv: 'K1', api: 'openai-completions', baseURL: 'https://ollama.com/v1', models: [{ id: 'deepseek-v4.1-flash:1214', contextWindow: 128_000 }] },
      deepseek: { apiKeyEnv: 'K2', api: 'openai-completions', baseURL: 'https://api.deepseek.com', models: [{ id: 'deepseek-flash', contextWindow: 1_000_000 }] },
    }
    const hp = createHostProviders({
      ctx: { on: () => {}, llm: { resolveModelInfo: async (p: string) => ({ context: { contextWindow: p === 'deepseek' ? 1_000_000 : 128_000 } }) }, logger: { warn: () => {} } } as never,
      root: '.', store: { read: () => ({ revision: 1, groups: [], endpoints: eps }) } as never, registry: DEFAULT_REGISTRY,
      providers: () => providers as never, stored: () => undefined, account: {} as never, officialLocks: { get: () => undefined, clear: () => {}, seedFromPlan: () => {} } as never,
      endSignal: new AbortController().signal, noteDiff: () => {}, setBindings: () => {},
    })
    hp.attachLines({
      enabledEndpoints: () => eps, billingOf: (r: string) => r === OFFICIAL_BALANCE_ROUTE ? 'payg' : 'subscription',
      pickVersion: () => 1, onPlanChanged: () => () => {}, endpointPlan: () => ({ revision: 1, groups: [], endpoints: eps }),
      isOfficialEnabled: () => true, invalidateQuotaProofs: () => {}, checkLinesChanged: () => {}, syncPlan: () => {},
    } as never)
    await hp.ensureWindows()
    expect([...hp.subWindows()!.entries()]).toEqual([['ollama-1', 128_000]])
    hp.dispose()
  })
})
