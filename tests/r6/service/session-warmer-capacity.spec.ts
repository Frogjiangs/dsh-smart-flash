import { expect, it } from 'vitest'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { NOW, world } from './seat-decision-rig.ts'

// Same foreground / warm / new conversation sequence through the real scheduler and send gate.
// The rig controls every upstream response, including the explicitly enabled fake paid line.
it.each([1, 2])('Go 有 %i 席，保温占掉的名额不能把另一个会话挤到付费线路', async limit => {
  const w = await world({ lines: { go: limit, pay: 1 }, plugin: {
    apply: (ctx, options) => NOW.apply(ctx, { ...options, sessionWarmer: { minPayloadChars: 0, minTokens: 1000 } }),
  } })
  try {
    await w.settle('warm-owner', 'go')
    await w.pass(DEFAULT_WARM_INTERVAL_MS)
    const warm = w.last('warm-owner')
    expect(warm).toMatchObject({ warm: true, line: 'go', open: true })
    if (limit === 2) {
      await w.say('first')
      expect(w.last('first')).toMatchObject({ line: 'go', open: true })
      expect(warm.open).toBe(true)
    }
    await w.say('new')
    expect(w.last('new')).toMatchObject({ line: 'go', open: true })
    expect(w.paid()).toBe(0)
    expect(warm).toMatchObject({ open: false, dropped: true })
    // Positive control: when ordinary conversations use every seat, paid overflow still works.
    await w.say('real-overflow')
    expect(w.last('real-overflow')).toMatchObject({ line: 'pay', paid: true })
    expect(w.paid()).toBe(1)
    for (const p of w.posts) if (p.open) await p.ok()
    expect(w.inFlight()).toBe(0)
  } finally { await w.close() }
})

it('订阅只剩保温占用的一席时，普通子任务等用户留位，不能因保温而付费', async () => {
  const w = await world({ lines: { go: 2, pay: 1 }, plugin: {
    apply: (ctx, options) => NOW.apply(ctx, { ...options, sessionWarmer: { minPayloadChars: 0, minTokens: 1000 } }),
  } })
  try {
    await w.settle('owner', 'go')
    await w.pass(DEFAULT_WARM_INTERVAL_MS)
    const warm = w.last('owner')
    expect(warm).toMatchObject({ warm: true, open: true })
    await w.say('first')
    expect(w.last('first')).toMatchObject({ line: 'go', open: true })
    w.child('child', 'parent')
    await w.auto('child', 'agent-message')
    expect(w.paid()).toBe(0)
    expect(w.log('child')).toEqual([])
    expect(warm.dropped).toBe(true)
    await w.last('first').ok()
    expect(w.last('child')).toMatchObject({ line: 'go', open: true })
    await w.last('child').ok()
    expect(w.inFlight()).toBe(0)
  } finally { await w.close() }
})
