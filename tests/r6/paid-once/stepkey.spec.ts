/** stepKey(): one name per step across DSH's redos, compaction and reloads; a new name for every new step.
 * Shapes follow DSH 0.3.x sources (read-only): agent-loop step() redo, compaction-basic checkpoint and retention,
 * tool-result pruner, api-session-controller 「继续生成」, compaction summarizer one-shot. */
import { describe, expect, it } from 'vitest'
import {
  createAssistantMessage, createDeveloperMessage, createSystemMessage, createUserMessage, freezeMessage,
  type RequestMessage, type ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { stepKey } from '../../../subscription/request.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import {
  brokenMidway, failure, kindOf, messagesFetches, messagesHost, messagesText, obeying, prompt, textOf,
} from './rig.ts'

const assistant = (value: string) => createAssistantMessage({
  content: [{ type: 'text', text: value }], source: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
})
const context = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'runtime-context' } as never, content: [{ type: 'text', text: value }],
})
const checkpoint = (value: string): RequestMessage => createUserMessage({
  source: { kind: 'compact-checkpoint', compactionId: 'TEST_ONLY-cmp' } as never, content: [{ type: 'text', text: value }],
})
const retry = (): RequestMessage => createUserMessage({ source: { kind: 'retry', rpcId: 'TEST_ONLY-rpc' } as never, content: [] })
const noid = (value: string): RequestMessage => Object.freeze({
  role: 'user', content: Object.freeze([{ type: 'text', text: value }]),
}) as unknown as RequestMessage
const toolResult = (callId: string, value: string): RequestMessage => freezeMessage({
  id: `TEST_ONLY-tool-${callId}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
  content: [{ type: 'text', text: value }],
} as unknown as ToolResultMessage)

describe('paid-once · stepKey', () => {
  const u1 = prompt('TEST_ONLY u1')
  const a1 = assistant('a1')
  const u2 = prompt('TEST_ONLY u2')

  it('K1 a redo adds a runtime context, a system and a developer update: same step', () => {
    const before = [createSystemMessage('sys'), u1, a1, u2, context('rc1')]
    const redo = [...before, createSystemMessage('sys rebuilt'), context('rc2'),
      createDeveloperMessage({ source: { kind: 'tool-registry' } as never, content: [] })]
    expect(stepKey(redo)).toBe(stepKey(before))
  })

  it('K2 a compaction that keeps the step\'s newest message: same step', () => {
    expect(stepKey([checkpoint('u1 a1'), u2])).toBe(stepKey([u1, a1, u2]))
    expect(stepKey([createSystemMessage('s'), checkpoint('u1 a1'), u2, context('rc')])).toBe(stepKey([u1, a1, u2]))
  })

  it('K3 the tool-result pruner rewrites a result in place (same id): same step', () => {
    const t1 = toolResult('c1', 'long output '.repeat(50))
    const pruned = freezeMessage({ ...(t1 as ToolResultMessage), content: [{ type: 'text', text: '[pruned]' }] })
    expect(stepKey([u1, a1, pruned])).toBe(stepKey([u1, a1, t1]))
  })

  it('K4 new steps get new names: the user\'s message, an answer, a tool result, 「继续生成」', () => {
    const keys = [
      stepKey([u1]),
      stepKey([u1, a1]),
      stepKey([u1, a1, toolResult('c2', 'r')]),
      stepKey([u1, a1, u2]),
      stepKey([u1, a1, u2, retry()]),
      stepKey([checkpoint('u1 a1'), u2, assistant('a2'), prompt('TEST_ONLY u3')]),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('K5 one-shot inputs without ids: different inputs differ, the same input is the same, and none is a loop step', () => {
    expect(stepKey([noid('one')])).not.toBe(stepKey([noid('two')]))
    expect(stepKey([noid('a'), noid('b')])).not.toBe(stepKey([noid('x'), noid('y')]))
    expect(stepKey([noid('same')])).toBe(stepKey([noid('same')]))
    // compaction summarizer: the conversation, then an instruction without id
    const main = stepKey([u1, a1, u2])
    const summary = stepKey([u1, a1, u2, noid('summarize')])
    expect(summary).not.toBe(main)
    expect(summary).not.toBe('')
    expect(stepKey([u1, a1, u2, noid('summarize')])).toBe(summary)
  })

  it('K6 nothing real left (context-overflow compaction swallowed the step): no name', () => {
    expect(stepKey([createSystemMessage('s'), checkpoint('u1 a1 u2'), context('rc')])).toBe('')
    expect(stepKey([])).toBe('')
  })
})

describe('paid-once · stepKey on the official gate', () => {
  it('H1 official broke, the redo comes after a context-overflow compaction swallowed the step: official still once', async () => {
    let officialCalls = 0
    const host = await messagesHost({
      plan: obeying,
      reply: () => officialCalls++ === 0 ? brokenMidway() : messagesText('SECOND-OFFICIAL'),
    })
    try {
      const u1 = prompt('TEST_ONLY h1 u1')
      expect(failure(await host.run({ messages: [u1, assistant('a1'), prompt('TEST_ONLY h1 u2'), context('rc1')] }))?.code)
        .toBe('SMART_FLASH_LIVE_BROKEN')
      const redo = await host.run({ messages: [createSystemMessage('s'), checkpoint('h1 swallowed'), context('rc2')] })
      expect(kindOf(redo)).toBe('stop')
      expect(textOf(redo)).toBe('FROM-GO')
      expect(messagesFetches(host.wire)).toBe(1)
    } finally { await host.close() }
  })

  it('H2 not overlocked: a nameless step in a session that never paid, or in another session, may use official', async () => {
    const host = await messagesHost({ plan: obeying, reply: () => messagesText('OFFICIAL-OK') })
    try {
      const fresh = await host.run({ sessionId: SessionId('h2-fresh'), messages: [checkpoint('h2'), context('rc')] })
      expect(textOf(fresh)).toBe('OFFICIAL-OK')
      await host.run({ sessionId: SessionId('h2-paid'), messages: [prompt('TEST_ONLY h2 paid')] })
      const other = await host.run({ sessionId: SessionId('h2-other'), messages: [checkpoint('h2 other'), context('rc')] })
      expect(textOf(other)).toBe('OFFICIAL-OK')
      expect(messagesFetches(host.wire)).toBe(3)
    } finally { await host.close() }
  })

  it('H3 official broke three times over; the user clicks 「继续生成」: a new step, official may be used again', async () => {
    let officialCalls = 0
    const host = await messagesHost({
      plan: obeying,
      reply: () => officialCalls++ === 0 ? brokenMidway() : messagesText('OFFICIAL-OK'),
    })
    try {
      const step = [prompt('TEST_ONLY h3 job')]
      expect(failure(await host.run({ messages: step }))?.code).toBe('SMART_FLASH_LIVE_BROKEN')
      const again = await host.run({ messages: [...step, retry()] })
      expect(kindOf(again)).toBe('stop')
      expect(textOf(again)).toBe('OFFICIAL-OK')
      expect(messagesFetches(host.wire)).toBe(2)
    } finally { await host.close() }
  })
})
