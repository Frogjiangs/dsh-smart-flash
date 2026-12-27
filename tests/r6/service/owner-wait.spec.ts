import { afterEach, expect, it } from 'vitest'
import { asLiveView, formatWaitingText } from '../../../subscription/client-live.tsx'
import { HOUR, SEC, world, type World } from './seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })
async function says(id: string) {
  const v = asLiveView(await w.panel(id))!
  const { waiting, waitDetail } = v.projection!
  return formatWaitingText(waiting!, waitDetail, v, Date.now())
}
for (const spare of ['one', 'cap', 'two'] as const) {
  it('任务等原账号，备用' + spare + '：有权用的空位才能承诺到点换号', async () => {
    w = await world({ lines: { go: 1, ol: spare === 'one' ? 1 : 2 } })
    if (spare === 'cap') await w.rpc({ kind: 'setTotalLimit', limit: 2 })
    w.child('C', 'M')
    await w.pick('M', 'go')
    await w.auto('C', 'agent-message')
    expect(w.last('C').line).toBe('go')
    await w.last('C').ok()
    await w.pick('M', 'auto')
    const x = await w.hold('X', 'go')
    w.zero()
    await w.auto('C', 'agent-message')
    await w.pass(SEC)
    const before = await says('C')
    await w.pass(119 * SEC)
    if (spare === 'two') {
      expect(w.log()).toEqual(['C→ol@120'])
      expect(before).toMatch(/。到 \d\d:\d\d:\d\d 还没空位，就换有空位的订阅$/)
    } else {
      expect(w.log()).toEqual([])
      const after = await says('C')
      await w.pass(3 * SEC)
      if (spare === 'cap') await w.rpc({ kind: 'setTotalLimit', limit: 3 })
      else await x.quit()
      expect(w.log()).toEqual([spare === 'cap' ? 'C→ol@123' : 'C→go@123'])
      expect(before).not.toMatch(/换有空位的订阅|最多再等/)
      for (const s of [before, after]) expect(s).toContain('留给你的对话')
    }
    expect(await w.afterStop()).toEqual([])
  })
}
for (const source of ['429', 'meter', 'early', 'fault', 'short'] as const) {
  it('官方开着，等原账号时额度用完，' + source + '：走官方 1 笔，官方失败也不再付', async () => {
    w = await world({ lines: { go: 1, pay: 2 } })
    await w.settle('P', 'go')
    const x = await w.hold('X', 'go')
    w.zero()
    await w.say('P')
    await w.pass(SEC)
    if (source === 'meter') {
      w.readings.go.spent = { back: Date.now() + HOUR }
      await w.rpc({ kind: 'refresh' })
    } else await w.failAndLeave(x, 429, { quota: true, after: source === 'short' ? 10 : 3_600 })
    expect(w.log()).toEqual(['P→pay@1 付费'])
    await w.last('P').refuse(500)
    await w.pass(30 * SEC)
    expect(w.paid()).toBe(1)
    expect(await w.afterStop()).toEqual([])
  })
  it('官方关着，等原账号时额度用完，' + source + '：等到恢复；同一步再被拒，接着等', async () => {
    w = await world({ lines: { go: 1 } })
    await w.settle('P', 'go')
    const x = await w.hold('X', 'go')
    w.zero()
    const step = await w.say('P')
    await w.pass(SEC)
    const delay = source === 'short' ? 10 * SEC : HOUR
    if (source === 'meter') {
      w.readings.go.spent = { back: Date.now() + delay }
      await w.rpc({ kind: 'refresh' })
      await x.quit()
    } else await w.failAndLeave(x, 429, { quota: true, after: delay / SEC })
    expect(await says('P')).not.toContain('官方')
    if (source === 'early') {
      await w.pass(10 * SEC)
      await w.rpc({ kind: 'refresh' })
    } else await w.pass(delay)
    expect(w.last('P').line).toBe('go')
    expect(w.last('P').ms).toBe(SEC + (source === 'early' ? 10 * SEC : delay))
    await (source === 'fault' ? w.last('P').refuse(503, { after: 300 }) : w.last('P').refuse(429, { after: 300, quota: true }))
    await w.pass(SEC)
    expect(w.paid('P')).toBe(0)
    {
      expect(step.running).toBe(true)
      const at = w.last('P').ms
      await w.pass(299 * SEC)
      expect(w.last('P').ms).toBe(at + 300 * SEC)
      await w.last('P').ok()
      expect(step.end).toBe('stop')
    }
    expect(await w.afterStop()).toEqual([])
  })
}
