/** atk035 · DS 席 · 停止轴：setOfficial 关 vs 在途保存、关时写盘失败、卸载后迟到「已登录」。
 * 只用离线替身（atk032/claude harness）与 LocalEndpointStore 方法间谍；不联网、不开真实官方。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { WAIT } from '../../../../subscription/lines.ts'
import {
  closeOpenHosts, makeAccountHost, settle, waitFor, type AccountHost, type CountingDouble,
} from '../../atk032/claude/harness.ts'

afterEach(async () => { vi.restoreAllMocks(); await closeOpenHosts() })

const savedWait = { ...WAIT }
afterEach(() => { Object.assign(WAIT, savedWait) })

async function onHost(): Promise<AccountHost> {
  const h = await makeAccountHost()
  await h.waitAccount()
  const v = await h.invoke()
  await h.invoke({ kind: 'saveEndpoints', plan: v.endpointPlan })
  await h.invoke({ kind: 'setOfficial', on: true })
  await h.waitOfficialReady()
  return h
}

const officialOn = (h: AccountHost) => h.service().officialBalanceEnabled()
const offRows = (plan: { endpoints: { route: string; enabled: boolean }[] }) =>
  plan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false)

describe('atk035-ds-ms · 停止 · setOfficial 关 vs 在途保存', () => {
  it('S1 保存已在宿主落地、回复还挂着时点关：最终一定是关，之后 0 官方', async () => {
    const h = await onHost()
    const plan = (await h.invoke()).endpointPlan
    const double = h.double as CountingDouble
    let free!: () => void
    double.hang = new Promise<void>(resolve => { free = resolve })
    // 让下一次视图查询去等账号模型列表（最多 2 秒），把「保存的回复」挂在在途状态。
    h.host.ctx.emit('credentials/reference-updated', 'TEST_ONLY' as never)
    let saves = 0
    const realSave = LocalEndpointStore.prototype.save
    const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(function (this: LocalEndpointStore, p: never) {
      saves++
      return realSave.call(this, p)
    })
    try {
      const saving = h.invoke({ kind: 'saveEndpoints', plan })
      await waitFor(() => saves >= 1 ? true : undefined, 'in-flight save written')
      const off = h.invoke({ kind: 'setOfficial', on: false })
      await new Promise(r => setTimeout(r, 30))
      free()
      await Promise.allSettled([saving, off])
    } finally {
      spy.mockRestore()
      free()
    }
    expect(officialOn(h)).toBe(false)
    const end = await h.invoke()
    expect(offRows(end.endpointPlan)).toBe(true)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(0)
  })

  it('S2 关已经落地后旧方案（旧版本号）保存到达：被版本号检查拒掉，官方仍关 0 发', async () => {
    const h = await onHost()
    const stale = (await h.invoke()).endpointPlan
    await h.invoke({ kind: 'setOfficial', on: false })
    expect(officialOn(h)).toBe(false)
    await expect(h.invoke({ kind: 'saveEndpoints', plan: stale })).rejects.toThrow()
    expect(officialOn(h)).toBe(false)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(0)
  })

  it('S3 关与打开着的方案保存并发发出：无论谁先到，最终官方都是关，0 发', async () => {
    const h = await onHost()
    const plan = (await h.invoke()).endpointPlan
    const results = await Promise.allSettled([
      h.invoke({ kind: 'saveEndpoints', plan }),
      h.invoke({ kind: 'setOfficial', on: false }),
    ])
    // 两条请求至多一条因旧版本号被拒；不管哪条被拒，状态都必须是关。
    expect(results.some(r => r.status === 'fulfilled')).toBe(true)
    expect(officialOn(h)).toBe(false)
    expect(offRows((await h.invoke()).endpointPlan)).toBe(true)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(0)
  })
})

describe('atk035-ds-ms · 停止 · 关时写盘失败也当场停用', () => {
  it('S4 endpoints.sqlite 写抛错：setOfficial 关不抛错、当场停用，之后 0 发 0 余额查询', async () => {
    const h = await onHost()
    const boom = () => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }) }
    let offView: Awaited<ReturnType<AccountHost['invoke']>> | undefined
    const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
    try {
      offView = await h.invoke({ kind: 'setOfficial', on: false })
    } finally {
      spy.mockRestore()
    }
    expect(offView, '关即使写盘失败也要返回视图，不抛错').toBeDefined()
    expect(offView!.message ?? '', '应告知已关闭且在后台重试').toMatch(/关闭/)
    expect(officialOn(h), '写盘失败也当场停用').toBe(false)
    const before = { messages: h.counters.messages, balance: h.account.balanceCalls.length + h.counters.balance }
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(before.messages)
    expect(h.account.balanceCalls.length + h.counters.balance).toBe(before.balance)
    await new Promise(r => setTimeout(r, 1200)) // 后台补写重试（1 s）
    expect(officialOn(h), '重试之后仍是关').toBe(false)
  })

  it('S4b 写盘失败后恢复，旧方案保存后到达仍不得把官方重新打开（0.3.5 修：只有 setOfficial 能动官方开关）', async () => {
    // 攻击想验的失败顺序：关的时候盘写不进（#offPending 接住），随后旧的在途保存（只差官方开关、旧版本号）到达。
    // 版本号没被关推进，因为它没写进盘。修后规则：保存一律沿用当前官方开关，旧方案里写着「开」也不算数。
    const h = await onHost()
    const stale = (await h.invoke()).endpointPlan
    expect(stale.endpoints.some(e => e.route === 'deepseek-api' && e.enabled), '旧方案里官方是开').toBe(true)
    const boom = () => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }) }
    const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
    try {
      await h.invoke({ kind: 'setOfficial', on: false })
    } finally {
      spy.mockRestore()
    }
    expect(officialOn(h), '第一步关当场生效').toBe(false)
    const written: { endpoints: { route: string; enabled: boolean; paidApproved?: boolean }[] }[] = []
    const realSave = LocalEndpointStore.prototype.save
    const tap = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(function (this: LocalEndpointStore, p: never) {
      const out = realSave.call(this, p)
      written.push(structuredClone(out) as never)
      return out
    })
    let saveError = ''
    try {
      // 这份 stale 的 revision 还是关前的；它只在官方开关上和当前路由相同（routingRows 忽略官方 enabled）。
      await h.invoke({ kind: 'saveEndpoints', plan: stale })
    } catch (e) { saveError = (e as Error).message } finally { tap.mockRestore() }
    console.log('[atk035-ds-ms][S4b]', JSON.stringify({ saveError, on: officialOn(h), written: written.length }))
    // 旧保存被版本号拒，或被接受但官方照旧是关：两种都安全。被接受时写进盘的那份官方也必须是关（关借这次写落盘）。
    expect(officialOn(h), '旧方案保存后官方必须仍是关').toBe(false)
    expect(offRows((await h.invoke()).endpointPlan), '旧方案保存后方案里官方必须仍是关').toBe(true)
    for (const plan of written) {
      expect(plan.endpoints.filter(e => e.route === 'deepseek-api').every(e => !e.enabled && e.paidApproved !== true), '写进盘的官方行必须是关').toBe(true)
    }
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(0)
  })
})

describe('atk035-ds-ms · 停止 · 卸载后迟到「已登录」不算数', () => {
  it('S5 卸载 Smart Flash 后推送 credential-stored：官方不被打开，0 发 0 查余额', async () => {
    const h = await makeAccountHost({ signedIn: false })
    await settle()
    await h.invoke()
    expect(officialOn(h)).toBe(false)
    await h.unloadFlash()
    await settle()
    h.account.feed.push({ type: 'credentials-changed', state: { status: 'credential-stored' } })
    await settle()
    await new Promise(r => setTimeout(r, 20))
    expect(h.counters.messages).toBe(0)
    expect(h.counters.keyChat).toBe(0)
    expect(h.account.balanceCalls).toHaveLength(0)
    expect(h.double.prepareCalls).toBe(0)
  })
})
