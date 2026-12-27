/** 真入口，默认时限。排长队用模拟时钟。 */
import { afterEach, expect, it, vi } from 'vitest'
import { asLiveView, formatWaitingText, recoverTime } from '../../../subscription/client-live.tsx'
import { quotaLines } from '../../../subscription/client-quota.ts'
import { HOUR, world } from './seat-decision-rig.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined; vi.restoreAllMocks() })

it.each([4, 5.5])('已排一小时，再遇 %s 小时的额度等待，仍按最初的六小时算', async hours => {
  const w = open = await world({ lines: { go: 1 } })
  w.readings.go.spent = { back: Date.now() + HOUR }
  await w.rpc({ kind: 'refresh' })
  w.zero()
  const p = await w.say('P')
  await w.pass(HOUR)
  expect(w.log()).toEqual(['P→go@3600'])
  await w.last('P').refuse(429, { quota: true, after: hours * 3600 })
  if (hours > 5) {
    expect([p.end, p.endMs, p.text]).toEqual(['error', HOUR, expect.stringContaining('额度用完')])
    await w.pass(6 * HOUR)
    expect(w.log()).toEqual(['P→go@3600'])
  } else {
    await w.pass(4 * HOUR)
    expect(w.log()).toEqual(['P→go@3600', 'P→go@18000'])
    await w.last('P').ok()
    expect(p.end).toBe('stop')
  }
  expect(await w.afterStop()).toEqual([])
})

it('Go 说一小时后恢复，账号行和等待提示都按实际恢复时间写，不能拿月度重置日代替', async () => {
  const w = open = await world({ lines: { go: 1 } })
  const x = await w.hold('X', 'go')
  w.zero()
  await w.failAndLeave(x, 429, { quota: true, after: 3600 })
  await w.say('P')
  const when = recoverTime(Date.now() + HOUR)!
  const view = asLiveView(await w.panel('P'))!
  const { waiting, waitDetail } = view.projection!
  const text = formatWaitingText(waiting!, waitDetail, view, Date.now())
  const account = quotaLines(view).find(l => l.route === 'go')!.accounts[0]!
  await w.pass(HOUR - 1)
  expect(w.log()).toEqual([])
  await w.pass(1)
  expect(w.log()).toEqual(['P→go@3600'])
  expect(text).toContain(when)
  expect(account.word?.text).toBe('额度用完 · ' + when)
  expect(await w.afterStop()).toEqual([])
})
