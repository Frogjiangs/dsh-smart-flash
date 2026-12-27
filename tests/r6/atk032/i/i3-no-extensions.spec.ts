/** ATK032-i · I3 装机与回退：dsh-sdk-minimal 这种没有扩展服务的配置
 * 过线标准：不武装（账号这一路未接入；绝不出现“没闸门却把请求发给官方”）。
 * Offline only: hostFixture + MessagesDouble + fake deepseekAccount + counting fetch stub. */
import { afterEach, describe, expect, it } from 'vitest'
import { statusHealth } from '../../../../subscription/client-health.ts'
import { Context } from '@deepseek-ai/cordis'
import { MessagesGate } from '../../../../subscription/account-line.ts'
import {
  SIGNED_IN_TEXT, makeAccountHost, officialPlan, officialRowOf, seedPlan, settle, type AccountHost,
} from './account-host.ts'

const open: AccountHost[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

const seedOfficialOn = (home: string) => seedPlan(home, officialPlan({ official: true, subscriptions: false }))

describe('I3 · 没有 deepseekLlmApiExtensions 服务（dsh-sdk-minimal 式配置）', () => {
  it('宿主：扩展服务不在时闸门不武装，官方行未接入，0 发；打开开关报新文案', async () => {
    const h = await makeAccountHost({ extensionService: false, beforePlugin: seedOfficialOn })
    open.push(h)
    await h.waitAccount()
    const view = await h.invoke()
    const row = officialRowOf(view)
    expect(row.enabled).toBe(true)
    expect(row.checkState).toBe('fail')
    expect(row.reason).toBe('DSH 中没有这个供应商')
    expect(statusHealth(row.status as never).word).toBe('未接入')
    /* 0.3.5: 盘上已开的行，开关先关再开才走检查（保存不再能开官方） */ await h.setOfficial(false)
    await expect(h.setOfficial(true)).rejects.toThrow(SIGNED_IN_TEXT)
    const res = await h.send()
    expect(res.last).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(h.counters.messages).toBe(0)
    expect(h.counters.balance).toBe(0)
    expect(h.account!.balanceCalls).toHaveLength(0)
    expect(h.double!.prepareCalls).toBe(0)
    expect(h.double!.requests).toHaveLength(0)
  })

  it('MessagesGate：没装扩展服务时 arm 后 armed() 为 false，不注册任何钩子', async () => {
    const ctx = new Context()
    let touched = 0
    try {
      await ctx.plugin({ name: 'noop', apply() {} })
      const gate = new MessagesGate()
      gate.arm(ctx, {
        prepare: () => { touched++; return undefined },
        header: () => { touched++; return undefined },
        excludeLog: () => { touched++; return false },
      })
      await settle()
      expect(gate.armed()).toBe(false)
      expect(touched).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
