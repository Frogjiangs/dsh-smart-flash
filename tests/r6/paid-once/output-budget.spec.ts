import { expect, it } from 'vitest'
import { messagesFetches, messagesHost, messagesText, obeying, prompt, textOf } from './rig.ts'

it('订阅的百万档不扩大模拟按量请求，短输出保持原值，同一步只有一次发送', async () => {
  const sent: unknown[] = []
  const host = await messagesHost({
    plan: obeying,
    reply(call) {
      sent.push(call.body['max_tokens'])
      return messagesText('ACK')
    },
  })
  try {
    const first = await host.run({ maxTokens: 393_216, messages: [prompt('TEST_ONLY larger subscription budget')] })
    expect(textOf(first)).toBe('ACK')
    expect(sent).toEqual([65_536])
    const next = await host.run({ maxTokens: 1_234, messages: [prompt('TEST_ONLY short answer')] })
    expect(textOf(next)).toBe('ACK')
    expect(sent).toEqual([65_536, 1_234])
    expect(messagesFetches(host.wire)).toBe(2)
  } finally {
    await host.close()
  }
})

it('短提示不因大输出而排除备用线路，长提示仍要求足够的上下文', async () => {
  const minimums: Array<number | undefined> = []
  const host = await messagesHost({
    plan: call => {
      minimums.push(call.options?.minContextTokens)
      return obeying(call)
    },
    reply: () => messagesText('ACK'),
  })
  try {
    const first = await host.run({ maxTokens: 393_216, messages: [prompt('TEST_ONLY short')] })
    const second = await host.run({ maxTokens: 393_216, messages: [prompt('A'.repeat(400_000))] })
    expect([textOf(first), textOf(second)]).toEqual(['ACK', 'ACK'])
    expect(minimums).toHaveLength(2)
    expect(minimums[0]).toBeUndefined()
    expect(minimums[1]).toBeGreaterThan(128_000)
    expect(messagesFetches(host.wire)).toBe(2)
  } finally { await host.close() }
})
