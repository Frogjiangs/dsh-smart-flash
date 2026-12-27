/** 「设置 → 模型」里有 DeepSeek 这一条，就由它的 Key 付，没有才由登录的账号付。这一条没填 Key：说没填，不换人付；
 * 面板和发送说同一件事。来自 0.4.36 复核（面板说官方可用，发送却说缺 Key）和 0.4.37 复核（为它换人付，排队那笔付错了人）。
 * 真实插件入口、真实 pi-ai、假账号、离线上游。 */
import { afterEach, expect, it, vi } from 'vitest'
import {
  DS_BASE_URL, MESSAGES_URL, OFFICIAL_ROUTE, makeAccountHost, officialPlan, seedPlan, settle, waitFor, type AccountHost, type AccountHostOptions,
} from '../atk032/i/account-host.ts'
import { messagesError } from './messages-double.ts'

const REF = 'TEST_ONLY_KEYLESS_DS', KEY = 'TEST_ONLY_placeholder_ds_key_not_a_real_key'
const ROW = { apiKeyEnv: REF, api: 'openai-completions', baseURL: DS_BASE_URL, models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }] }
const open: AccountHost[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const h of open.splice(0)) await h.close() })

/** 只有官方这一条线，开着（`official`），登录了账号；`row` 是模型设置里那一条，没填 Key。 */
async function host(o: AccountHostOptions & { official?: boolean; row?: boolean } = {}) {
  const { official = true, row = true, ...rest } = o
  const h = await makeAccountHost({
    providers: row ? { deepseek: ROW } : {}, mutable: true, allowKeyChat: true,
    balance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '12.5' }], bonusWallets: [] }),
    beforePlugin: home => seedPlan(home, officialPlan({ official, subscriptions: false })), ...rest,
  })
  open.push(h)
  await h.waitAccount()
  await settle()
  return h
}
const row = async (h: AccountHost) => (await h.invoke()).endpoints.find(e => e.route === OFFICIAL_ROUTE)!
const said = (r: Awaited<ReturnType<AccountHost['send']>>) => r.last?.type !== 'finish' ? String(r.error)
  : r.last.reason.kind === 'error' ? r.last.reason.failure.message : r.last.reason.kind
/** 账号付了几笔、Key 付了几笔。 */
const paid = (h: AccountHost) => [h.counters.messages, h.counters.keyChat]
const edit = (h: AccountHost, op: 'set' | 'delete') =>
  (h.host.ctx.get('settings') as unknown as { mutate(ns: string, ops: object[]): Promise<void> })
    .mutate('llm-pi-ai', [{ op, path: ['providers', 'deepseek'], ...op === 'set' ? { value: ROW } : {} }])

it('没填 Key：面板和发送都说 Key 的事，登录的账号也不替它付', async () => {
  const h = await host()
  expect(said(await h.send())).toContain('密钥没填')
  expect(await waitFor(async () => { const { status } = await row(h); return status.kind === 'ok' ? undefined : status.kind }, 'the panel to say so')).toBe('key')
  expect(paid(h)).toEqual([0, 0])
})

it('填上 Key，下一条由 Key 付，面板跟着变回正常；整条删掉后不静默切扣登录账号，显式重开官方开关才由登录账号付（INV-04.4）', async () => {
  const h = await host()
  await h.send()
  h.host.changeCredential(REF, KEY)
  expect(said(await h.send())).toBe('stop')
  expect(paid(h)).toEqual([0, 1])
  expect((await row(h)).status.kind).toBe('ok')
  await edit(h, 'delete')
  await settle()
  // INV-04.4：删掉 DeepSeek API Key 后绝不静默切扣登录钱包。
  expect(said(await h.send())).toContain('官方余额还没登录')
  expect(paid(h)).toEqual([0, 1])
  // 须用户显式关掉再重开官方开关绑定登录账号后，才允许走登录账号。
  await h.setOfficial(false)
  await h.setOfficial(true)
  await settle()
  expect(said(await h.send())).toBe('stop')
  expect(paid(h)).toEqual([1, 1])
})

it('一直有 Key：由 Key 付，登录了账号也不动账号的余额', async () => {
  const h = await host({ credentials: { [REF]: KEY } })
  expect(said(await h.send())).toBe('stop')
  expect(paid(h)).toEqual([0, 1])
})

it('一条消息正排着等登录的账号，用户这时加 DeepSeek 的 Key：排着的那条只付一次，不静默切扣 Key；显式重开官方开关后才由 Key 付（INV-04.4）', async () => {
  const h = await host({ row: false }), original = globalThis.fetch
  let refused = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (refused === 0 && new Request(input, init).url === MESSAGES_URL) { refused++; return messagesError(503, 'busy') }
    return original(input, init)
  })
  const next = h.send()
  await waitFor(() => h.host.ctx.get('smartFlashSubscriptions')!.project!(h.sid).waiting || undefined, 'the queue', 1200)
  // DSH stores the key first and adds the entry then: the queue wakes at the first of the two, while the account still pays.
  h.host.changeCredential(REF, KEY)
  await edit(h, 'set')
  expect(said(await next)).toBe('stop')
  expect({ refused, paid: paid(h) }).toEqual({ refused: 1, paid: [1, 0] })
  // INV-04.4：登录账号已锁定时，新增 DeepSeek API Key 绝不静默切扣该 Key。
  expect(said(await h.send())).toBe('stop')
  expect(paid(h)).toEqual([2, 0])
  // 须用户显式关掉再重开官方开关绑定 Key 后，才允许由 Key 付。
  await h.setOfficial(false)
  await h.setOfficial(true)
  await settle()
  expect(said(await h.send())).toBe('stop')
  expect(paid(h)).toEqual([2, 1])
  expect(await waitFor(async () => { const m = (await h.invoke()).meters[OFFICIAL_ROUTE]; return m?.balanceCny === 100 || undefined }, 'the balance of the key')).toBe(true)
})

it('官方关着：谁也不付，也不去取官方的 Key', async () => {
  const h = await host({ official: false, credentials: { [REF]: KEY } }), taken = () => h.host.resolved.filter(ref => ref === REF).length
  h.host.changeCredential('TEST_ONLY_OTHER', 'offline')
  await settle()
  expect({ taken: taken(), balance: h.counters.balance }).toEqual({ taken: 0, balance: 0 })
  await h.send()
  expect(paid(h)).toEqual([0, 0])
})
