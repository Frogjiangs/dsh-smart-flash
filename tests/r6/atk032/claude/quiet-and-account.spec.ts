/** atk032 · Claude 席 · 开关关着时绝对安静；账号切换、登出、令牌过期时的余额读取和恢复。
 * DS 席数过官方 Messages 和 getBalance；这里另数 DSH 账号适配器的 resolveModel（真实 DSH 里它会拿用户令牌去要模型列表）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { stopwatch } from '../../clock.ts'
import { WAIT } from '../../../../subscription/lines.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../../subscription/contracts.ts'
import { messagesError } from '../../official-balance/messages-double.ts'
import { closeOpenHosts, makeAccountHost, messagesText, settle, waitFor, type AccountHost, type CountingDouble } from './harness.ts'

const saved = { ...WAIT }
afterEach(async () => { Object.assign(WAIT, saved); await closeOpenHosts() })

const tally = (h: AccountHost) => ({
  messages: h.counters.messages, balance: h.account.balanceCalls.length + h.counters.balance,
  prepare: h.double.prepareCalls, resolve: (h.double as CountingDouble).resolveCalls,
})
const official = (v: Awaited<ReturnType<AccountHost['invoke']>>) => v.endpoints.find(e => e.route === 'deepseek-api')!
const setOfficial = async (h: AccountHost, on: boolean) => {
  /* 0.3.5: 只有 setOfficial 能动官方开关 */ await h.invoke({ kind: 'setOfficial', on })
}
const push = async (h: AccountHost, status: 'signed-out' | 'credential-stored') => {
  h.account.feed.push({ type: 'credentials-changed', state: { status } })
  await settle()
}

describe('官方开关关着（从没开过）：什么操作都不碰账号线', () => {
  it('面板全部命令、账号反复登录登出、起标题/压缩/带档位请求、模型信息：Messages、余额、prepareCall、模型列表全 0', async () => {
    Object.assign(WAIT, { readEveryMs: 5, workReadMs: 5 })
    const h = await makeAccountHost()
    await h.waitAccount()
    const commands: LiveCommand[] = [
      { kind: 'read' }, { kind: 'refresh' }, { kind: 'setLimitMode', groupId: 'deepseek-api-main', mode: 'fixed', limit: 2 },
      { kind: 'setTotalLimit', limit: 3 }, { kind: 'setMonthlyResetDay', groupId: 'go-main', monthlyResetDay: 5 },
      { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main'] } as never },
      { kind: 'pick', value: 'deepseek-api' }, { kind: 'pick', value: 'auto' }, { kind: 'rebuildEndpoints' },
    ]
    const refused: string[] = []
    for (const c of commands) { try { await h.invoke(c) } catch (e) { refused.push(c.kind + ': ' + (e as Error).message) } }
    for (let i = 0; i < 3; i++) { await push(h, 'signed-out'); await h.invoke(); await push(h, 'credential-stored'); await h.invoke() }
    for (const purpose of [undefined, 'session-title', 'compaction', 'timeline-report']) await h.send({ ...purpose ? { purpose } : {}, reasoningEffort: 'low' })
    await h.host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    for (let i = 0; i < 10; i++) { await h.invoke(); await new Promise(r => setTimeout(r, 8)) }
    console.log('[claude][quiet-off]', JSON.stringify({ ...tally(h), refused }))
    expect(tally(h)).toEqual({ messages: 0, balance: 0, prepare: 0, resolve: 0 })
  })

  it('开过再关：关的那一刻还有一次余额在读（随后回 0）；之后反复刷新、发消息，计数不再动，也不会把开关弄开', async () => {
    Object.assign(WAIT, { readEveryMs: 5, workReadMs: 5 })
    let answer!: (v: unknown) => void
    let slow = false
    const h = await makeAccountHost({
      balance: () => slow ? new Promise(r => { answer = r }) : Promise.resolve({ status: 'ready', value: [{ currency: 'CNY', balance: '9' }], bonusWallets: [] }),
    })
    await h.waitAccount()
    await setOfficial(h, true)
    await h.waitOfficialReady()
    slow = true
    await waitFor(async () => { await h.invoke(); return answer === undefined ? undefined : true }, 'a balance read in flight')
    await setOfficial(h, false)
    await settle()
    const at = tally(h)
    answer({ status: 'ready', value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [] })
    await settle()
    for (let i = 0; i < 10; i++) { await h.invoke(i % 3 === 0 ? { kind: 'refresh' } : { kind: 'read' }); await new Promise(r => setTimeout(r, 8)) }
    await push(h, 'signed-out'); await push(h, 'credential-stored')
    await h.send()
    console.log('[claude][quiet-after]', JSON.stringify({ at, now: tally(h), row: official(await h.invoke()) }))
    expect(tally(h)).toEqual(at)
    expect(h.service().officialBalanceEnabled()).toBe(false)
  })
})

describe('账号切换、登出、令牌过期', () => {
  it('官方回 401（令牌过期）：这一步换订阅；登出期间 0 发 0 查；重新登录后这条线自己恢复，不用再点', async () => {
    Object.assign(WAIT, { readEveryMs: 5, workReadMs: 5 })
    let bad = true
    const h = await makeAccountHost({ messagesReply: () => bad ? messagesError(401, 'TEST_ONLY token expired', 'authentication_error') : messagesText('NEW-TOKEN') })
    await h.waitAccount()
    await setOfficial(h, true)
    await h.waitOfficialReady()
    await h.invoke({ kind: 'pick', value: 'deepseek-api' })
    const first = await h.send()
    expect(first.last).toMatchObject({ reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(1)
    expect(h.host.requests).toHaveLength(1)
    const said = official(await h.invoke()).reason
    await push(h, 'signed-out')
    await h.invoke()
    const at = tally(h)
    for (let i = 0; i < 4; i++) { await h.invoke(); await h.send(); await new Promise(r => setTimeout(r, 8)) }
    expect(tally(h), '登出期间').toEqual(at)
    bad = false
    await push(h, 'credential-stored')
    const back = await h.waitOfficialReady()
    await h.send()
    console.log('[claude][401]', JSON.stringify({ said, pick: back.pick, at, now: tally(h) }))
    expect(h.counters.messages).toBe(2)
  })

  it('登出又马上登录，两次变化合并成一条「已登录」推送（DSH observeUpdates 会合并）：401 停住的账号线应当恢复', async () => {
    const h = await makeAccountHost({ messagesReply: (_c, i) => i === 0 ? messagesError(401, 'TEST_ONLY token expired', 'authentication_error') : messagesText('OK') })
    await h.waitAccount()
    await setOfficial(h, true)
    await h.waitOfficialReady()
    await h.invoke({ kind: 'pick', value: 'deepseek-api' })
    await h.send()
    await push(h, 'credential-stored')
    const row = official(await h.invoke())
    console.log('[claude][401-coalesced]', JSON.stringify({ state: row.state, checkState: row.checkState, reason: row.reason }))
    expect(row.checkState).toBe('ok')
  })

  it('读余额一直不回（8 秒内）：订阅请求照常，开关照样能关', async () => {
    const h = await makeAccountHost({ balance: () => new Promise(() => {}) })
    await h.waitAccount()
    await setOfficial(h, true)
    await h.invoke()
    const took = stopwatch()
    const sent = await h.send()
    await setOfficial(h, false)
    expect(sent.last).toMatchObject({ reason: { kind: 'stop' } })
    expect(took()).toBeLessThan(2000)
    expect(h.service().officialBalanceEnabled()).toBe(false)
  })

  it('换了一个账号登录：开关保持开，直接用新账号（记录行为，交主控定）', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await setOfficial(h, true)
    await h.waitOfficialReady()
    await push(h, 'signed-out')
    expect(official(await h.invoke())).toMatchObject({ enabled: true, checkState: 'fail' })
    await push(h, 'credential-stored')
    await h.waitOfficialReady()
    await h.invoke({ kind: 'pick', value: 'deepseek-api' })
    await h.send()
    console.log('[claude][other-account]', JSON.stringify({ messages: h.counters.messages, on: h.service().officialBalanceEnabled() }))
    expect(h.counters.messages).toBe(1)
  })
})
