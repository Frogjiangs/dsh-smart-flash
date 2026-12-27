/** Lock ① black-box exams E1–E9, E11–E14: 「同一步官方最多发一次」 seen only from outside
 * (ctx.llm.stream, router calls/finished, wire fetch counts). No internal state is read. */
import { describe, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  FakeRouter, broken, brokenMidway, failure, go500, goBroken, goText, kindOf, messagesFetches, messagesHost,
  messagesText, obeying, official, official500, officialPiFetches, piHost, prompt, sse, text, textOf, waitFor,
  type Plan, type WireCallRecord,
} from './rig.ts'

describe('paid-once · lock ① (as-is expectations: E7, E9, E10 red; the rest green)', () => {
  it('E1 P2: a title answered on GO between the official break and the redo keeps the redo on subscriptions', async () => {
    const host = await messagesHost({ plan: obeying, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY e1 long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const title = await host.run({ messages: [prompt('TEST_ONLY e1 title')], purpose: 'session-title' as never })
      expect(kindOf(title)).toBe('stop')
      expect(textOf(title)).toBe('FROM-GO')
      const redo = await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
      expect(host.router.calls.at(-1)?.options?.subscriptionOnly).toBe(true)
    } finally { await host.close() }
  })

  it('E2 P2: a title started before the break and finished after it keeps the redo on subscriptions', async () => {
    let titleStarted!: () => void
    let releaseTitle!: () => void
    const started = new Promise<void>(resolve => { titleStarted = resolve })
    let goCalls = 0
    const host = await messagesHost({
      plan: obeying,
      reply: brokenMidway,
      goReply: (call: WireCallRecord) => {
        goCalls++
        if (goCalls > 1) return goText(call)
        titleStarted()
        return new Promise<Response>(resolve => {
          releaseTitle = () => resolve(goText(call))
        })
      },
    })
    try {
      const messages = [prompt('TEST_ONLY e2 long job')]
      const titleRun = host.run({ messages: [prompt('TEST_ONLY e2 title')], purpose: 'session-title' as never })
      await started
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      releaseTitle()
      const title = await titleRun
      expect(kindOf(title)).toBe('stop')
      expect(textOf(title)).toBe('FROM-GO')
      const redo = await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it.each(['timeline-report', 'compaction', 'auto-review'])('E3 M1: auxiliary %s answered between the break and the redo keeps the redo on subscriptions', async (purpose) => {
    const host = await messagesHost({ plan: obeying, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY e3 long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const aux = await host.run({ messages: [prompt(`TEST_ONLY e3 ${purpose}`)], purpose: purpose as never })
      expect(kindOf(aux)).toBe('stop')
      expect(textOf(aux)).toBe('FROM-GO')
      const redo = await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it('E4 M1 variants: an auxiliary request that fails (GO 500) or is aborted between break and redo keeps the redo on subscriptions', async () => {
    // (a) title gets GO 500 and is given up
    {
      let goCalls = 0
      const host = await messagesHost({
        plan: obeying,
        reply: brokenMidway,
        goReply: (call) => goCalls++ === 0 ? go500() : goText(call),
      })
      try {
        const messages = [prompt('TEST_ONLY e4a long job')]
        expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        const title = await host.run({ messages: [prompt('TEST_ONLY e4a title')], purpose: 'session-title' as never })
        expect(kindOf(title)).toBe('error')
        const redo = await host.run({ messages })
        expect(messagesFetches(host.wire)).toBe(1)
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe('FROM-GO')
      } finally { await host.close() }
    }
    // (b) compaction GO response hangs, then the caller aborts it
    {
      let goCalls = 0
      const host = await messagesHost({
        plan: obeying,
        reply: brokenMidway,
        goReply: (call) => {
          goCalls++
          return goCalls === 1 ? new Promise<Response>(() => {}) : goText(call)
        },
      })
      try {
        const messages = [prompt('TEST_ONLY e4b long job')]
        expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        const controller = new AbortController()
        const pending = host.run({
          messages: [prompt('TEST_ONLY e4b compaction')],
          purpose: 'compaction' as never,
          signal: controller.signal,
        })
        await waitFor(() => host.wire.others.length >= 1 ? true : undefined, 'compaction GO fetch in flight')
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        controller.abort(new Error('TEST_ONLY stopped'))
        const stopped = await pending
        expect(kindOf(stopped)).toBe('aborted')
        const redo = await host.run({ messages })
        expect(messagesFetches(host.wire)).toBe(1)
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe('FROM-GO')
      } finally { await host.close() }
    }
  })

  it('E5 M1 variant: another session finishing on GO and then being disposed does not unlock this session official line', async () => {
    const plan: Plan = (call, index) => call.sessionId === 'other' ? { route: 'go' } : obeying(call, index)
    const host = await messagesHost({ plan, reply: brokenMidway })
    try {
      const session = SessionId('paid-once-e5-S')
      const messages = [prompt('TEST_ONLY e5 long job')]
      expect(failure(await host.run({ sessionId: session, messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const other = await host.run({ sessionId: SessionId('other'), messages: [prompt('TEST_ONLY e5 other job')] })
      expect(kindOf(other)).toBe('stop')
      expect(textOf(other)).toBe('FROM-GO')
      host.emit('session/disposed', { id: 'other' })
      const redo = await host.run({ sessionId: session, messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it('E6 S2-c: two redos each offered official first send official once; the third ends STREAM_CLOSED after 2 automatic retries', async () => {
    const plan: Plan = (_call, index) => index === 0 ? official('official-1')
      : index % 2 === 1 ? official(`official-${index + 1}`) : { route: 'go' }
    const host = await messagesHost({ plan, reply: brokenMidway, goReply: goBroken })
    try {
      const messages = [prompt('TEST_ONLY e6 long job')]
      const run1 = await host.run({ messages })
      expect(kindOf(run1)).toBe('error')
      expect(failure(run1)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(messagesFetches(host.wire)).toBe(1)

      const run2 = await host.run({ messages })
      expect(kindOf(run2)).toBe('error')
      expect(failure(run2)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      expect(messagesFetches(host.wire)).toBe(1)

      const run3 = await host.run({ messages })
      expect(kindOf(run3)).toBe('error')
      expect(failure(run3)?.code).toBe('STREAM_CLOSED')
      expect(failure(run3)?.message).toContain('自动重来 2 次还是断开')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })

  it('E7 pi-ai official: after it breaks mid-answer, a misbehaving router offering official again on the redo still sends deepseek-api once', async () => {
    const router = new FakeRouter((_c, i) => i <= 1
      ? { route: 'deepseek-api', billing: 'payg', paidApproved: true }
      : { route: 'go' })
    let officialCalls = 0
    const host = await piHost(router, (call) => {
      if (call.route === 'deepseek-api') {
        officialCalls++
        return officialCalls === 1
          ? broken(call.body.model, [{ delta: { role: 'assistant', content: 'half ' } }])
          : sse(call.body.model, [{ delta: { role: 'assistant', content: 'PAID AGAIN' }, finish: 'stop' }])
      }
      return text(call.body.model, 'FROM-GO')
    })
    try {
      const messages = [prompt('TEST_ONLY e7 pi official')]
      const first = (await host.run({ messages })).at(-1)
      expect(first?.type === 'finish' && first.reason.kind === 'error' ? first.reason.failure.code : undefined)
        .toBe('SMART_FLASH_LIVE_BROKEN')
      const second = await host.run({ messages })
      expect(officialPiFetches(host.wire)).toBe(1)
      expect(kindOf(second)).toBe('stop')
      expect(textOf(second)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it('E8 sticky paid merge: official 500 then GO breaks, redo offered official again sends official once and ends stop', async () => {
    let goCalls = 0
    const plan: Plan = (_call, index) => index === 0 ? official()
      : index === 1 ? { route: 'go' }
      : index === 2 ? official('official-3')
      : { route: 'go' }
    const host = await messagesHost({
      plan,
      reply: official500,
      goReply: (call) => {
        goCalls++
        return goCalls === 1 ? goBroken() : goText(call)
      },
    })
    try {
      const messages = [prompt('TEST_ONLY e8 long job')]
      const first = await host.run({ messages })
      expect(kindOf(first)).toBe('error')
      expect(failure(first)?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await host.run({ messages })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
    } finally { await host.close() }
  })

  it('E9 C1 structure: another step of the same session answered on GO does not unlock official for the first step redo', async () => {
    const plan: Plan = (call, index) => index === 0 ? official() : index === 1 ? { route: 'go' } : obeying(call, index)
    const host = await messagesHost({ plan, reply: brokenMidway })
    try {
      const session = SessionId('paid-once-e9')
      const m1 = [prompt('TEST_ONLY e9 step one')]
      expect(failure(await host.run({ sessionId: session, messages: m1 }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const m2 = await host.run({ sessionId: session, messages: [prompt('TEST_ONLY e9 step two')] })
      expect(kindOf(m2)).toBe('stop')
      expect(textOf(m2)).toBe('FROM-GO')
      const redo = await host.run({ sessionId: session, messages: m1 })
      expect(messagesFetches(host.wire)).toBe(1)
      expect(kindOf(redo)).toBe('stop')
    } finally { await host.close() }
  })

  it('E11 not overlocked: after official breaks, a redo with GO free ends stop FROM-GO', async () => {
    const host = await messagesHost({ plan: obeying, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY e11 long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await host.run({ messages })
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
    } finally { await host.close() }
  })

  it('E12 not overlocked: a new step (new key) still uses official when subscriptions are full', async () => {
    // (a) step 1 official completes; a new step also goes official
    {
      const host = await messagesHost({ plan: obeying, reply: () => messagesText('OFFICIAL-OK') })
      try {
        const step1 = await host.run({ messages: [prompt('TEST_ONLY e12a step one')] })
        expect(kindOf(step1)).toBe('stop')
        expect(textOf(step1)).toBe('OFFICIAL-OK')
        const step2 = await host.run({ messages: [prompt('TEST_ONLY e12a step two')] })
        expect(kindOf(step2)).toBe('stop')
        expect(textOf(step2)).toBe('OFFICIAL-OK')
        expect(messagesFetches(host.wire)).toBe(2)
      } finally { await host.close() }
    }
    // (b) step 1 official breaks; redo completes on GO; a new step goes official
    {
      let officialCalls = 0
      const host = await messagesHost({
        plan: obeying,
        reply: () => officialCalls++ === 0 ? brokenMidway() : messagesText('OFFICIAL-OK'),
      })
      try {
        const step1Messages = [prompt('TEST_ONLY e12b step one')]
        expect(failure(await host.run({ messages: step1Messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
        const redo = await host.run({ messages: step1Messages })
        expect(kindOf(redo)).toBe('stop')
        expect(textOf(redo)).toBe('FROM-GO')
        const step2 = await host.run({ messages: [prompt('TEST_ONLY e12b step two')] })
        expect(kindOf(step2)).toBe('stop')
        expect(textOf(step2)).toBe('OFFICIAL-OK')
        expect(messagesFetches(host.wire)).toBe(2)
      } finally { await host.close() }
    }
  })

  it('E13 not overlocked: session B sending the same messages array as session A still uses official', async () => {
    const host = await messagesHost({ plan: obeying, reply: () => messagesText('OFFICIAL-OK') })
    try {
      const msgs = [prompt('TEST_ONLY e13 shared messages')]
      const a = await host.run({ sessionId: SessionId('paid-once-A'), messages: msgs })
      expect(kindOf(a)).toBe('stop')
      expect(textOf(a)).toBe('OFFICIAL-OK')
      const b = await host.run({ sessionId: SessionId('paid-once-B'), messages: msgs })
      expect(kindOf(b)).toBe('stop')
      expect(textOf(b)).toBe('OFFICIAL-OK')
      expect(messagesFetches(host.wire)).toBe(2)
    } finally { await host.close() }
  })

  it('E14 P6: official broke and no subscription can take the redo: under 1s, STREAM_CLOSED with 继续生成, router asked subscriptionOnly + noQuotaWait', async () => {
    const plan: Plan = (call, index) => index === 0
      ? official()
      : new Error(call.options?.subscriptionOnly === true ? '订阅线路都接不了' : 'paid again')
    const host = await messagesHost({ plan, reply: brokenMidway })
    try {
      const messages = [prompt('TEST_ONLY e14 long job')]
      expect(failure(await host.run({ messages }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const took = stopwatch()
      const redo = await host.run({ messages })
      const elapsed = took()
      expect(elapsed).toBeLessThan(1000)
      expect(kindOf(redo)).toBe('error')
      expect(failure(redo)?.code).toBe('STREAM_CLOSED')
      expect(JSON.stringify(redo)).toContain('继续生成')
      expect(host.router.calls[1]?.options).toMatchObject({ subscriptionOnly: true, noQuotaWait: true })
    } finally { await host.close() }
  })
})
