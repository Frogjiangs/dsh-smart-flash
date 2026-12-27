/** atk035 · Claude 席 · S4b 同类路径：用户关了官方（或余额读数把它关了）以后，还有没有别的路把它重新打开。
 * ds-ms 已打：setOfficial 关 vs 在途保存（S1–S3）、关时写盘失败（S4）、写盘失败后旧保存（S4b，预期红）。
 * 这里只打他们没打的：402/余额读数关（offBy=balance）＋写盘失败后的旧保存、关被拒后管理页其它字段保存、
 * 关被拒后带改动的旧方案、关被拒且盘仍坏时 setOfficial 开、卸载后迟到的 setOfficial。
 * 全部离线替身（atk032/claude harness），不联网、不开真实官方。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { closeOpenHosts, makeAccountHost, settle, waitFor, type AccountHost } from '../../atk032/claude/harness.ts'

afterEach(async () => { vi.restoreAllMocks(); await closeOpenHosts() })


type Plan = { revision: number; groups: { id: string; route: string; label: string }[]; endpoints: { id: string; route: string; enabled: boolean; paidApproved?: boolean; providerRef?: string; label: string }[] }
const OFFICIAL = 'deepseek-api'
const officialOn = (h: AccountHost) => h.service().officialBalanceEnabled()
const offRows = (plan: Plan) => plan.endpoints.filter(e => e.route === OFFICIAL).every(e => e.enabled === false && e.paidApproved !== true)
const boom = () => { throw Object.assign(new Error('TEST_ONLY disk full'), { code: 'SQLITE_FULL' }) }

async function onHost(): Promise<AccountHost> {
  const h = await makeAccountHost()
  await h.waitAccount()
  const v = await h.invoke()
  await h.invoke({ kind: 'saveEndpoints', plan: v.endpointPlan })
  await h.invoke({ kind: 'setOfficial', on: true })
  await h.waitOfficialReady()
  return h
}

/** 用户点关，但 endpoints.sqlite 当时写不进（#offPending='user'）。 */
async function refusedOff(h: AccountHost): Promise<void> {
  const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
  try { await h.invoke({ kind: 'setOfficial', on: false }) } finally { spy.mockRestore() }
  expect(officialOn(h), '关当场生效').toBe(false)
}

/** 之后所有写进 endpoints.sqlite 的方案（看最后落盘的官方行）。 */
function watchSaves(): Plan[] {
  const saved: Plan[] = []
  const real = LocalEndpointStore.prototype.save
  vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(function (this: LocalEndpointStore, p: never) {
    const out = real.call(this, p) as unknown as Plan
    saved.push(structuredClone(out))
    return out as never
  })
  return saved
}

describe('atk035-claude · S4b 同类 · 关了以后别的路能不能把官方重新打开', () => {
  it('C1 余额读数说没钱（offBy=balance）时盘写不进，用户再点关要真去写盘并说没存上；旧保存到达也不得把官方重新打开（0.3.5 修）', async () => {
    const h = await onHost()
    const stale = (await h.invoke()).endpointPlan as unknown as Plan
    // 余额读数变 0（真实：账户花光），而这时 endpoints.sqlite 写不进。
    h.account.balanceImpl = async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '0.00' }], bonusWallets: [] })
    const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
    let tries = 0
    let offView: { message?: string } = {}
    try {
      await h.invoke({ kind: 'refresh' })
      await waitFor(() => officialOn(h) ? undefined : true, 'balance reading turned the official off')
      // 用户看到官方关了，又在面板点一次关：内存已关、盘上仍开，这次关必须真去写盘；写不进就说「没存上、已在内存停用」。
      tries = spy.mock.calls.length
      offView = await h.invoke({ kind: 'setOfficial', on: false }) as never
      tries = spy.mock.calls.length - tries
    } finally { spy.mockRestore() }
    expect(tries, '再点关真的去写了 endpoints.sqlite').toBeGreaterThan(0)
    expect(offView.message ?? '', '写不进要说没存上、已停用').toMatch(/已关闭/)
    expect(officialOn(h)).toBe(false)
    // 用户充了钱，余额读数恢复；关之前发出的旧保存（只差官方开关、同一 revision）此时到达。
    h.account.balanceImpl = async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '100.00' }], bonusWallets: [] })
    let saveError = ''
    try { await h.invoke({ kind: 'saveEndpoints', plan: stale as never }) } catch (e) { saveError = (e as Error).message }
    const after = (await h.invoke()).endpointPlan as unknown as Plan
    console.log('[atk035-claude][C1]', JSON.stringify({ saveError, on: officialOn(h), rows: after.endpoints.filter(e => e.route === OFFICIAL) }))
    expect(officialOn(h), '用户点过关、余额也说没钱：旧保存不得把官方重新打开').toBe(false)
    expect(offRows(after)).toBe(true)
  })

  it('C2 关被拒（#offPending=user）后在管理页改「每月重置日」：盘恢复后这次写入带上关，官方仍关、落盘官方行是关', async () => {
    const h = await onHost()
    await refusedOff(h)
    const plan = (await h.invoke()).endpointPlan as unknown as Plan
    const go = plan.groups.find(g => g.route === 'go')!
    const saved = watchSaves()
    await h.invoke({ kind: 'setMonthlyResetDay', groupId: go.id, monthlyResetDay: 7 })
    expect(officialOn(h)).toBe(false)
    expect(saved.length).toBeGreaterThan(0)
    expect(offRows(saved.at(-1)!), '落盘的官方行必须是关').toBe(true)
    expect(offRows((await h.invoke()).endpointPlan as unknown as Plan)).toBe(true)
  })

  it('C3 关被拒后，关前读的旧方案带着别的改动（改名）保存：官方仍关，落盘官方行是关', async () => {
    const h = await onHost()
    const stale = (await h.invoke()).endpointPlan as unknown as Plan
    await refusedOff(h)
    const edited: Plan = { ...stale, groups: stale.groups.map(g => g.route === 'go' ? { ...g, label: 'TEST_ONLY 改名' } : g) }
    const saved = watchSaves()
    let saveError = ''
    try { await h.invoke({ kind: 'saveEndpoints', plan: edited as never }) } catch (e) { saveError = (e as Error).message }
    console.log('[atk035-claude][C3]', JSON.stringify({ saveError, on: officialOn(h), saves: saved.length }))
    expect(officialOn(h)).toBe(false)
    for (const p of saved) expect(offRows(p), '任何一次落盘都不得带着官方开').toBe(true)
    expect(offRows((await h.invoke()).endpointPlan as unknown as Plan)).toBe(true)
  })

  it('C4 关被拒且盘仍坏时点开：开需要落盘，必须报错且仍关', async () => {
    const h = await onHost()
    await refusedOff(h)
    const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
    let error = ''
    try { await h.invoke({ kind: 'setOfficial', on: true }) } catch (e) { error = (e as Error).message } finally { spy.mockRestore() }
    expect(error).not.toBe('')
    expect(officialOn(h)).toBe(false)
  })

  it('C5 关被拒后反复推「已登录」（F7 每推一次就给各线一次机会）：官方仍关，0 官方请求', async () => {
    const h = await onHost()
    await refusedOff(h)
    const base = h.counters.messages
    for (let i = 0; i < 4; i++) {
      h.account.feed.push({ type: 'credentials-changed', state: { status: 'credential-stored' } })
      await settle()
      await h.invoke()
    }
    expect(officialOn(h)).toBe(false)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(base)
  })
})

describe('atk035-claude · 卸载 · 迟到的 setOfficial', () => {
  it('C6 卸载 Smart Flash 后面板迟到的 setOfficial 开：不被受理，不发官方', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.invoke()
    expect(officialOn(h)).toBe(false)
    const balBase = h.account.balanceCalls.length
    await h.unloadFlash()
    await settle()
    let error = ''
    try { await h.invoke({ kind: 'setOfficial', on: true }) } catch (e) { error = (e as Error).message }
    console.log('[atk035-claude][C6]', JSON.stringify({ error }))
    expect(error, '卸载后命令必须被拒').not.toBe('')
    expect(h.counters.messages).toBe(0)
    expect(h.account.balanceCalls.length).toBe(balBase)
  })
})

describe('atk035-claude · 账号登出时的官方开关', () => {
  const KEY_PROVIDER = { deepseek: { apiKeyEnv: 'TEST_ONLY_SC_DS_KEY', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }] } }
  async function accountRowOnThenSignedOut(): Promise<AccountHost> {
    const h = await makeAccountHost({ providers: KEY_PROVIDER, credentials: { TEST_ONLY_SC_DS_KEY: 'TEST_ONLY_placeholder_ds_key_not_a_real_key' } })
    await h.waitAccount()
    const v = await h.invoke()
    const row = v.endpointPlan.endpoints.find(e => e.route === OFFICIAL)!
    await h.invoke({ kind: 'saveEndpoints', plan: { ...v.endpointPlan, endpoints: v.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, providerRef: 'deepseek-account' } : e) } as never })
    // 0.3.5: 保存不动官方开关，只有 setOfficial 能开。
    await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
    await h.waitOfficialReady()
    h.account.feed.push({ type: 'credentials-changed', state: { status: 'signed-out' } })
    await settle()
    await h.invoke()
    return h
  }

  it('C7 账号那行官方开着、账号登出：setOfficial 关照样当场关、0 官方', async () => {
    const h = await accountRowOnThenSignedOut()
    const base = h.counters.messages + h.counters.keyChat
    await h.invoke({ kind: 'setOfficial', on: false })
    expect(officialOn(h)).toBe(false)
    expect(offRows((await h.invoke()).endpointPlan as unknown as Plan)).toBe(true)
    await h.send()
    expect(h.counters.messages + h.counters.keyChat).toBe(base)
  })

  it('O1 账号那行官方开着、账号登出时，管理页改别的（Go 改名）保存成功，官方开关和绑定不变', async () => {
    const h = await accountRowOnThenSignedOut()
    const plan = (await h.invoke()).endpointPlan as unknown as Plan
    const edited = { ...plan, groups: plan.groups.map(g => g.route === 'go' ? { ...g, label: 'TEST_ONLY 改名' } : g) }
    let error = ''
    try { await h.invoke({ kind: 'saveEndpoints', plan: edited as never }) } catch (e) { error = (e as Error).message }
    const after = (await h.invoke()).endpointPlan as unknown as Plan
    console.log('[atk035-claude][O1]', JSON.stringify({ error, on: officialOn(h) }))
    // 原样例记录旧故障（PROVIDER_REMOVED 挡住无关保存）；现在未改绑的已开官方行跳过复查，无关改动正常落盘。
    expect(error).toBe('')
    expect(after.groups.find(g => g.route === 'go')?.label).toBe('TEST_ONLY 改名')
    expect(after.endpoints.filter(e => e.route === OFFICIAL)).toMatchObject([{ providerRef: 'deepseek-account', enabled: true, paidApproved: true }])
    expect(officialOn(h)).toBe(true)
  })
})
