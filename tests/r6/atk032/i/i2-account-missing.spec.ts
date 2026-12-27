/** ATK032-i · I2 装机与回退：没装/禁用了 llm-deepseek-account；没有 deepseekAccount 服务；未登录
 * 过线标准：「未接入」；打开开关时报新文案；不崩溃。
 * Offline only: hostFixture + FakeExtensionRegistry + MessagesDouble + fake deepseekAccount + counting fetch stub. */
import { afterEach, describe, expect, it } from 'vitest'
import { statusHealth } from '../../../../subscription/client-health.ts'
import {
  NEW_OPEN_TEXT, SIGNED_IN_TEXT, makeAccountHost, officialPlan, officialRowOf, seedPlan, settle, type AccountHost,
} from './account-host.ts'

const open: AccountHost[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

const seedOfficialOn = (home: string) => seedPlan(home, officialPlan({ official: true, subscriptions: false }))

describe('I2 · 账号这一路没装/禁用/没服务/未登录', () => {
  it('没装 llm-deepseek-account（无适配器、无 deepseekAccount 服务）：打开官方开关报新文案，不崩溃、0 发', async () => {
    const h = await makeAccountHost({ accountAdapter: false, accountService: false })
    open.push(h)
    await expect(h.setOfficial(true)).rejects.toThrow(NEW_OPEN_TEXT)
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
    expect(h.counters.keyChat).toBe(0)
    const view = await h.invoke()
    expect(officialRowOf(view).enabled).toBe(false)
  })

  it('没装 llm-deepseek-account（已存官方行开着）：显示未接入，0 发，不崩溃', async () => {
    const h = await makeAccountHost({ accountAdapter: false, accountService: false, beforePlugin: seedOfficialOn })
    open.push(h)
    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.enabled).toBe(true)
    expect(row.checkState).toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
    expect(row.state).toBe('cooldown')
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
  })

  it('适配器在但没有 deepseekAccount 服务：显示未接入，打开开关报新文案，0 发', async () => {
    const h = await makeAccountHost({ accountService: false, beforePlugin: seedOfficialOn })
    open.push(h)
    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.checkState).toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
    /* 0.3.5: 盘上已开的行，开关先关再开才走检查（保存不再能开官方） */ await h.setOfficial(false)
    await expect(h.setOfficial(true)).rejects.toThrow(NEW_OPEN_TEXT)
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
    expect(h.double!.requests).toHaveLength(0)
  })

  it('未登录（signed-out）：显示未接入，打开开关报新文案，不读余额、0 发', async () => {
    const h = await makeAccountHost({ signedIn: false, beforePlugin: seedOfficialOn })
    open.push(h)
    await settle()
    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.checkState).toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
    /* 0.3.5: 盘上已开的行，开关先关再开才走检查（保存不再能开官方） */ await h.setOfficial(false)
    await expect(h.setOfficial(true)).rejects.toThrow(NEW_OPEN_TEXT)
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.account!.balanceCalls).toHaveLength(0)
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
    expect(h.double!.requests).toHaveLength(0)
  })

  it('账号已登录但没装 llm-deepseek-account（无适配器）：显示未接入，打开开关报新文案，0 发', async () => {
    const h = await makeAccountHost({ accountAdapter: false, beforePlugin: seedOfficialOn })
    open.push(h)
    await h.waitAccount()
    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.checkState).toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
    /* 0.3.5: 盘上已开的行，开关先关再开才走检查（保存不再能开官方） */ await h.setOfficial(false)
    await expect(h.setOfficial(true)).rejects.toThrow(SIGNED_IN_TEXT)
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.account!.balanceCalls).toHaveLength(0)
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
  })
})
