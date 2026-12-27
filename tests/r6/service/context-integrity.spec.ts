import { expect, it } from 'vitest'
import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { GO_MODEL, chatReply, followup, hostFixture, textReply } from './host-fixture.ts'

const SYSTEM = 'R6-SYSTEM: Keep the configured fixture instruction once.'
const FIRST = 'R6-USER-ONE: record a fixture value.'
const SECOND = 'R6-USER-TWO: refer to the previous result.'
const REASONING = 'R6-REASONING: pass the value to the recording tool.'
const TOOL_RESULT = 'R6-TOOL-RESULT: recorded once.'
const ANSWER = 'R6-ASSISTANT: the tool completed.'
const TRANSLATED = '供界面显示的中文翻译，不进入模型输入。'
const DISPLAY_RECORD = 'plugin:r6-context-fixture/translation-display'
const CALL_ID = 'call_r6_record'
const TOOL = 'r6_record'

type Display = { sourceSeq: SessionSeq; locale: 'zh-CN'; text: string }
declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    [DISPLAY_RECORD]: Display
  }
}

interface ToolRegistry {
  register(tool: ToolSchema & {
    host: 'independent'
    output: { schema: { type: 'string' }; render(args: unknown, value: string): ContentBlock[] }
    execute(args: unknown): Promise<string>
  }): () => void
}

const transcript = (messages: readonly { role: string; content: unknown }[]) => messages.map(({ role, content }) => ({ role, content }))

it('keeps the rc.2 session surface intact from AgentLoop through a prepared Flash call and the pi-ai wire', async () => {
  const host = await hostFixture(({ body }, index) => {
    switch (index) {
      case 0: return chatReply(body.model, [
        { delta: { role: 'assistant', reasoning_content: REASONING } },
        { delta: { tool_calls: [{ index: 0, id: CALL_ID, type: 'function', function: { name: TOOL, arguments: '{"value":"one"}' } }] } },
        { delta: {}, finish: 'tool_calls' },
      ])
      case 1: return textReply(body.model, ANSWER)
      case 2: return textReply(body.model, 'R6-SECOND-ANSWER')
      default: throw Error('Unexpected extra model dispatch')
    }
  })
  try {
    const argsSeen: unknown[] = []
    const displayEvents: unknown[] = []
    host.ctx.systemPrompt.section({ name: 'r6-context-fixture', order: 0, text: SYSTEM, complete: true })
    ;(host.ctx.get('tools') as ToolRegistry).register({
      name: TOOL, description: 'Record a fixture value',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      host: 'independent',
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      async execute(args) { argsSeen.push(args); return TOOL_RESULT },
    })
    await host.ctx.plugin(Flash)
    const agent = await host.create('r6-context')
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    await followup(agent, FIRST)
    const events = await agent.session.readEvents()
    const reasonEvent = events.find(event => event.type === 'assistant/message'
      && event.data.message.content.some(block => block.type === 'reasoning' && block.text === REASONING))
    expect(reasonEvent).toBeDefined()
    expect(argsSeen).toEqual([{ value: 'one' }])
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)

    // Synthetic display producer, real rc.2 public append/read and event publication.
    host.ctx.on('session/event', (session, event) => {
      const record = pluginRecordOf(event)
      if (session.id === agent.session.id && record?.type === DISPLAY_RECORD) displayEvents.push(record.data)
    })
    const canonical = agent.session.deriveMessages()
    const surface = [...agent.session.surface.nodes]
    const display = { sourceSeq: reasonEvent!.seq, locale: 'zh-CN' as const, text: TRANSLATED }
    const displaySeq = appendPluginRecord(agent.session, DISPLAY_RECORD, display)
    expect(displayEvents).toEqual([display])
    expect((await agent.session.readEvents()).map(pluginRecordOf).find(record => record?.seq === displaySeq)?.data).toEqual(display)
    expect(agent.session.surface.nodes).toEqual(surface)
    expect(agent.session.deriveMessages()).toEqual(canonical)

    await followup(agent, SECOND)
    const roles = [
      ['system', 'user'],
      ['system', 'user', 'assistant', 'tool'],
      ['system', 'user', 'assistant', 'tool', 'assistant', 'user'],
    ]
    expect(host.logical.map(options => options.messages.map(message => message.role))).toEqual(roles)
    expect(host.prepared.map(options => transcript(options.messages))).toEqual(host.logical.map(options => transcript(options.messages)))
    expect(host.requests.map(call => call.body.messages.map(message => message.role))).toEqual(roles)
    expect(host.logical.map(options => options.provider)).toEqual([LIVE_PROVIDER, LIVE_PROVIDER, LIVE_PROVIDER])
    expect(host.prepared.map(options => [options.provider, options.model, options.sessionId, options.system])).toEqual(
      Array.from({ length: 3 }, () => ['opencode-go', GO_MODEL, agent.session.id, undefined]),
    )
    expect(host.logical.every(options => options.system === undefined)).toBe(true)
    expect(host.logical[1]?.messages[2]).toMatchObject({ source: { provider: LIVE_PROVIDER } })
    expect(host.prepared[1]?.messages[2]).toMatchObject({ source: { provider: 'opencode-go', model: GO_MODEL } })

    for (const [index, call] of host.requests.entries()) {
      expect(call.body.model).toBe(GO_MODEL)
      expect(call.body.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: TOOL }) }))
      const wire = JSON.stringify(call.body.messages)
      for (const marker of [SYSTEM, FIRST, ...(index > 0 ? [REASONING, TOOL_RESULT] : []), ...(index === 2 ? [ANSWER, SECOND] : [])]) {
        expect(wire.split(marker)).toHaveLength(2)
      }
      expect(wire).not.toContain(TRANSLATED)
      if (index > 0) {
        expect(call.body.messages[2]).toMatchObject({ tool_calls: [{ id: CALL_ID }] })
        expect(call.body.messages[3]).toMatchObject({ tool_call_id: CALL_ID })
      }
    }
    expect(JSON.stringify(host.prepared.map(options => options.messages))).not.toContain(TRANSLATED)
    expect((await agent.session.readEvents()).filter(event => event.type === 'system/message')).toHaveLength(1)
  } finally {
    await host.close()
  }
})
