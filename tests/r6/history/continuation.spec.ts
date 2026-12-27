/** F02 · the production AgentLoop over the Flash live adapter: follow-ups and tool-chain continuation
 * with context injected between steps. pi-ai is real; every wire request is answered from memory. */
import { describe, expect, it } from 'vitest'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { readLiveReplay } from '../../../subscription/history.ts'
import { FakeRouter, GO, OLLAMA, agentHost, prompt, text, toolCall, transcript, type WireCall } from './fixture.ts'

const TOOL = 'f02_record'
const CALL = 'call_f02_loop'
const REASONING = 'F02-LOOP-REASONING: record the value.'
const RESULT = 'F02-LOOP-RESULT: recorded.'
const INJECTED = '<system-reminder>F02 context plugin: the workspace changed.</system-reminder>'

/** First wire request: reasoning plus one tool call; every later one: a plain answer. */
const toolThenAnswer = (call: WireCall, index: number) => index === 0
  ? toolCall(call.body.model, CALL, TOOL, { value: 'one' }, REASONING)
  : text(call.body.model, `F02-ANSWER-${index}`)

/** A router that honors `required` and would otherwise move every later request to Ollama. */
const movingRouter = () => new FakeRouter((call, index) => ({
  route: call.required === GO.provider ? 'go' : call.required === OLLAMA.provider ? 'ollama' : index === 0 ? 'go' : 'ollama',
}))

const sourceKinds = (messages: readonly { role: string; source?: unknown }[]) =>
  messages.map(message => [message.role, (message.source as { kind?: string } | undefined)?.kind])

describe('an open tool chain keeps its route when context arrives between steps', () => {
  it('context injected by a plugin (agent.inject) after the tool result: the continuation stays on Go', async () => {
    const host = await agentHost(toolThenAnswer, movingRouter())
    try {
      const agent = await host.create('f02-inject')
      host.tool(TOOL, async () => {
        agent.inject(createUserMessage({ source: { kind: 'f02-context-plugin' } as never, content: [{ type: 'text', text: INJECTED }] }))
        return RESULT
      })
      await prompt(agent, 'F02-PROMPT: record one value.')
      expect(sourceKinds(host.observed.logical[1]!.messages)).toEqual([
        ['user', 'user'], ['assistant', 'model'], ['tool', 'tool'], ['user', 'f02-context-plugin'],
      ])
      expect(host.router.calls.map(call => call.required)).toEqual([undefined, GO.provider])
      expect(host.wire.calls.map(call => call.route)).toEqual(['go', 'go'])
      const second = host.wire.calls[1]!.body.messages
      expect(second.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'user'])
      expect(second[1]).toMatchObject({ reasoning_content: REASONING, tool_calls: [{ id: CALL }] })
      expect(second[2]).toMatchObject({ tool_call_id: CALL })
      // The injected context reaches the model once, verbatim, where the plugin put it.
      expect(JSON.stringify(second).split('F02 context plugin')).toHaveLength(2)
      expect(transcript(host.observed.physical[1]!.messages)).toEqual(transcript(host.observed.logical[1]!.messages))
      expect(host.router.finished.map(entry => entry.result.state)).toEqual(['ok', 'ok'])
    } finally {
      await host.close()
    }
  })

  it('a runtime-context snapshot that changed during the tool call: the continuation stays on Go', async () => {
    const host = await agentHost(toolThenAnswer, movingRouter(), { runtimeContext: true })
    try {
      let revision = 1
      host.ctx.systemPrompt.context({ name: 'f02-runtime', order: 50, text: () => `F02-RUNTIME revision ${revision}` })
      const agent = await host.create('f02-runtime')
      host.tool(TOOL, async () => {
        revision++
        return RESULT
      })
      await prompt(agent, 'F02-PROMPT: record one value.')
      const second = host.observed.logical[1]!.messages
      expect(sourceKinds(second).slice(-3)).toEqual([['assistant', 'model'], ['tool', 'tool'], ['user', 'runtime-context']])
      expect(JSON.stringify(second.at(-1))).toContain('F02-RUNTIME revision 2')
      expect(host.router.calls.map(call => call.required)).toEqual([undefined, GO.provider])
      expect(host.wire.calls.map(call => call.route)).toEqual(['go', 'go'])
      expect(host.wire.calls[1]!.body.messages.find(message => message.role === 'assistant')).toMatchObject({ reasoning_content: REASONING })
    } finally {
      await host.close()
    }
  })

  it('switching from native Go to Flash while a tool runs: the notice does not move the chain off its producer', async () => {
    const host = await agentHost(toolThenAnswer, movingRouter())
    try {
      const agent = await host.create('f02-switch', { provider: GO.provider, model: GO.model })
      // What the Host's session controller installs on every agent it composes.
      installModelSelection(agent.ctx)
      host.tool(TOOL, async () => {
        agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
        return RESULT
      })
      await prompt(agent, 'F02-PROMPT: record one value.')
      // The first step was native (no logical request); the second is the logical continuation.
      expect(host.observed.logical).toHaveLength(1)
      const logical = host.observed.logical[0]!.messages
      expect(sourceKinds(logical)).toEqual([['user', 'user'], ['assistant', 'model'], ['tool', 'tool'], ['user', 'model-selection']])
      expect(host.router.calls).toEqual([{ sessionId: 'f02-switch', argc: 5, required: GO.provider, options: { unattended: true } }])
      expect(host.wire.calls.map(call => call.route)).toEqual(['go', 'go'])
      // The native step's own replay state goes back to its own provider and model: reasoning is echoed.
      expect(host.wire.calls[1]!.body.messages.find(message => message.role === 'assistant'))
        .toMatchObject({ reasoning_content: REASONING, tool_calls: [{ id: CALL }] })
    } finally {
      await host.close()
    }
  })
})

describe('a prompt ends the chain (unchanged)', () => {
  it('steering after the tool result is a prompt: the continuation is not pinned', async () => {
    const host = await agentHost(toolThenAnswer, movingRouter())
    try {
      const agent = await host.create('f02-steer')
      host.tool(TOOL, async () => {
        agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'F02-STEER: also note the time.' }] }))
        return RESULT
      })
      await prompt(agent, 'F02-PROMPT: record one value.')
      expect(sourceKinds(host.observed.logical[1]!.messages).at(-1)).toEqual(['user', 'user'])
      expect(host.router.calls.map(call => call.required)).toEqual([undefined, undefined])
      expect(host.wire.calls.map(call => call.route)).toEqual(['go', 'ollama'])
      // Another route gets the content, never Go's private replay state.
      expect(JSON.stringify(host.observed.physical[1]!.messages)).not.toContain('"replayState"')
    } finally {
      await host.close()
    }
  })

  it('a follow-up after a completed Go turn may move, and Go state never reaches Ollama', async () => {
    const host = await agentHost((call, index) => text(call.body.model, `F02-ANSWER-${index}`), movingRouter())
    try {
      const agent = await host.create('f02-followup')
      await prompt(agent, 'F02-FIRST')
      await prompt(agent, 'F02-SECOND')
      expect(host.wire.calls.map(call => call.route)).toEqual(['go', 'ollama'])
      const stored = host.observed.logical[1]!.messages.find(message => message.role === 'assistant')
      const record = readLiveReplay(stored?.role === 'assistant' ? stored.source.replayState : undefined)
      expect(record?.response).toMatchObject({ provider: GO.provider, model: GO.model, route: 'go', inner: { response: { kind: 'pi-ai' } } })
      const physical = host.observed.physical[1]!.messages.find(message => message.role === 'assistant')
      expect(physical?.role === 'assistant' && physical.source).toEqual({ kind: 'model', provider: GO.provider, model: GO.model })
      expect(host.wire.calls[1]!.body.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    } finally {
      await host.close()
    }
  })
})
