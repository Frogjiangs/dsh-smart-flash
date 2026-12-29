import assert from 'node:assert/strict'
import { echo, launch, model } from '../../../0615/t3-harness/gateway-fixtures.mjs'
import { createFullGatewayOptions } from '../../../../../subscription/harness/gateway-codecs.mjs'
import { decodeMessagesRequest } from '../../../../../subscription/harness/anthropic-messages.mjs'
import { decodeResponsesRequest } from '../../../../../subscription/harness/openai-responses.mjs'
import { checkModelControls } from '../../../../../subscription/harness/model-controls.mjs'

const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
const body = { model, messages, max_tokens: 4096, stream: true }
const schema = { type: 'object', properties: { city: { type: 'string' } } }
const tool = { name: 'lookup', description: 'Look up a city', input_schema: schema }
const encrypted = 'reasoning.encrypted_content'
const gateway = (t, policy, run = echo) => launch(t, run, createFullGatewayOptions({
  listModels: () => [{ id: model, policy }],
}))
const denied = (fn, code) => assert.throws(fn, { status: 400, code })

export function registerClients(test) {
  // Codex CLI 0.180.0 sends every MCP server, and its own full-screen tools, as a group. It runs a call only under that group.
  test('Codex tool groups reach the model as plain functions and calls return to their group', async t => {
    const long = 'x'.repeat(60), seen = []
    async function* run(turn) {
      seen.push(turn)
      yield { kind: 'open', index: 0, block: { kind: 'call', name: 'mcp__codex_tui__create_thread', id: 'c1', value: '' } }
      yield { kind: 'delta', index: 0, field: 'args', data: '{"city":"NYC"}' }
      yield { kind: 'close', index: 0 }
      yield { kind: 'open', index: 1, block: { kind: 'call', name: 'lookup', id: 'c2', value: '{}' } }
      yield { kind: 'close', index: 1 }
      yield { kind: 'finish', reason: 'tool' }
    }
    const { send } = await gateway(t, {}, run)
    const fn = name => ({ type: 'function', name, description: 'd', strict: false, parameters: schema })
    const group = (name, ...names) => ({ type: 'namespace', name, description: 'Tools', tools: names.map(fn) })
    const input = [{ role: 'user', content: 'hi' },
      { type: 'function_call', call_id: 'c0', namespace: 'mcp__codex_tui', name: 'create_thread', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c0', output: 'ok' }]
    const request = { model, input, tools: [fn('lookup'), group('mcp__codex_tui', 'create_thread'), group('mcp__mine', long)] }
    const reply = await (await send('/v1/responses', request)).json()
    const calls = reply.output.map(({ namespace, name, call_id }) => ({ namespace, name, call_id }))
    assert.deepEqual(calls, [{ namespace: 'mcp__codex_tui', name: 'create_thread', call_id: 'c1' }, { namespace: undefined, name: 'lookup', call_id: 'c2' }])
    const names = seen[0].tools.map(tool => tool.name)
    assert.deepEqual(names.slice(0, 2), ['lookup', 'mcp__codex_tui__create_thread'])
    assert.ok(names[2].length <= 64 && names[2].startsWith('mcp__mine__xxx'))
    assert.ok(seen[0].tools.every(tool => tool.type === 'function' && !('tools' in tool)))
    assert.equal(seen[0].messages.flatMap(m => m.blocks).find(b => b.kind === 'call').name, 'mcp__codex_tui__create_thread')
    const events = await (await send('/v1/responses', { ...request, stream: true })).text()
    for (const type of ['response.output_item.added', 'response.output_item.done']) {
      const item = events.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6))).find(e => e.type === type).item
      assert.deepEqual([item.namespace, item.name], ['mcp__codex_tui', 'create_thread'])
    }
    denied(() => decodeResponsesRequest({ ...request, tools: [group('a', 'b'), fn('a__b')] }), 'INVALID_TOOL_NAME')
    denied(() => decodeResponsesRequest({ ...request, tools: [{ type: 'namespace', name: 'a', tools: [{ type: 'web_search' }] }] }), 'UNSUPPORTED_TOOL_TYPE')
  })

  // Codex CLI 0.180.0 hands over a goal, an approved plan and messages from other threads as an output that no call asked for.
  test('Codex context without a call becomes a user message after the open tool results', () => {
    const note = (name, output) => ({ type: 'function_call_output', id: 'fco_1', name, namespace: 'agent', output })
    const call = id => ({ type: 'function_call', call_id: id, name: 'lookup', arguments: '{}' })
    const done = id => ({ type: 'function_call_output', call_id: id, output: id + ' done' })
    const read = (...input) => decodeResponsesRequest({ model, input: [{ role: 'user', content: 'hi' }, ...input] }).messages
      .slice(1).flatMap(m => m.blocks.map(b => [m.role, b.kind === 'text' ? b.value : b.id]))
    const goal = ['user', '<external_goal_objective>Ship it</external_goal_objective>']
    assert.deepEqual(read(call('a'), done('a'), note('goal_objective', 'Ship it')), [['assistant', 'a'], ['tool', 'a'], goal])
    assert.deepEqual(read(call('a'), call('b'), done('a'), note('goal_objective', [{ type: 'input_text', text: 'Ship it' }]), done('b'),
      { role: 'user', content: 'next' }), [['assistant', 'a'], ['assistant', 'b'], ['tool', 'a'], ['tool', 'b'], goal, ['user', 'next']])
    assert.deepEqual(read(note('goal_objective', 'Ship it')), [goal])
    denied(() => read({ type: 'function_call_output', output: 'x' }), 'INVALID_FUNCTION_CALL_OUTPUT')
    denied(() => read(note('goal_objective', [{ type: 'encrypted_content', encrypted_content: 'x' }])), 'UNSUPPORTED_CONTENT_PART')
  })

  test('Oh My Pi sends the interleaved header even with thinking off', () => {
    const flag = 'interleaved-thinking-2025-05-14'
    const check = (betas, thinking, allowedBetas) => checkModelControls(decodeMessagesRequest({
      ...body, betas, ...(thinking && { thinking }),
    }), { id: model, policy: { messages: { thinkingModes: ['enabled'], ...(allowedBetas && { allowedBetas }) } } })
    assert.equal(check([flag]).turn.model, model)
    assert.equal(check([flag], { type: 'disabled' }).turn.model, model)
    denied(() => check([flag], { type: 'enabled', budget_tokens: 1024 }), 'UNSUPPORTED_BETA')
    assert.equal(check([flag], { type: 'enabled', budget_tokens: 1024 }, [flag]).turn.model, model)
    denied(() => check([flag, 'other-2025-01-01']), 'UNSUPPORTED_BETA')
  })

  test('Pi Messages streams tool input fragments and accepts the same tool when counting', async t => {
    async function* lookup() {
      yield { kind: 'open', index: 0, block: { kind: 'call', name: 'lookup', id: 'id', value: {} } }
      yield { kind: 'delta', index: 0, field: 'args', data: '{"city":' }
      yield { kind: 'delta', index: 0, field: 'args', data: '"NYC"}' }
      yield { kind: 'finish', reason: 'tool' }
    }
    const { send, calls } = await gateway(t, {}, lookup)
    const tools = [{ ...tool, eager_input_streaming: true, cache_control: { type: 'ephemeral' } }]
    const reply = await send('/v1/messages', { ...body, tools })
    assert.equal(reply.status, 200)
    assert.equal((await reply.text()).match(/input_json_delta/g)?.length, 2)
    assert.deepEqual(calls[0].tools[0].parameters, schema)
    assert.equal(calls[0].tools[0].eager_input_streaming, true)
    assert.equal((await send('/v1/messages/count_tokens', { model, messages, tools })).status, 200)
    assert.equal(calls.length, 1)
    for (const eager_input_streaming of [null, 'true', 1]) {
      denied(() => decodeMessagesRequest({ ...body, tools: [{ ...tool, eager_input_streaming }] }), 'INVALID_TOOL_SCHEMA')
    }
  })

  test('Pi summarized thinking requires support for both the thinking mode and summary display', () => {
    const thinking = { type: 'adaptive', display: 'summarized' }
    const turn = decodeMessagesRequest({ ...body, thinking })
    const check = thinkingModes => checkModelControls(turn, { id: model, policy: { messages: { thinkingModes } } })
    denied(() => check(['adaptive']), 'UNSUPPORTED_THINKING')
    assert.deepEqual(check(['adaptive', 'summarized']).turn.controls.thinking, thinking)
    denied(() => decodeMessagesRequest({ ...body, thinking: { ...thinking, display: 'private' } }), 'INVALID_THINKING')
  })

  test('Codex HTTP accepts optional encrypted output on a plain model without inventing replay data', async t => {
    // openai/codex rust-v0.180.0, codex-rs/core/src/client.rs, build_responses_request
    const policy = { responses: { parallelToolCalls: true } }
    const { send, calls } = await gateway(t, policy)
    const request = {
      model, store: false, stream: true, tool_choice: 'auto', parallel_tool_calls: false, reasoning: {},
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      tools: [{ type: 'function', name: 'lookup', parameters: schema, strict: false }],
      include: [encrypted], client_metadata: { 'x-codex-turn-metadata': 'private', billing: 'private' },
      prompt_cache_key: 'private',
    }
    const res = await send('/v1/responses', request, { 'x-private': 'private' })
    assert.equal(res.status, 200)
    const frames = await res.text()
    assert.match(frames, /response.completed/)
    assert.doesNotMatch(frames + JSON.stringify(calls), /private|client_metadata|encrypted_content/)
    assert.equal(calls[0].controls.parallelToolCalls, false)
    assert.equal(calls[0].session.subscriptionOnly, true)
    const check = extra => checkModelControls(decodeResponsesRequest({ ...request, ...extra }), { id: model, policy })
    assert.equal(check({ parallel_tool_calls: true }).turn.controls.parallelToolCalls, true)
    denied(() => check({ reasoning: { effort: 'high' } }), 'UNSUPPORTED_REASONING')
    denied(() => check({ reasoning: { summary: 'detailed' } }), 'UNSUPPORTED_REASONING')
    denied(() => check({ client_metadata: { nested: {} } }), 'UNSUPPORTED_PARAMETER')
    denied(() => check({ service_tier: 'priority' }), 'UNSUPPORTED_PARAMETER')
    denied(() => check({ include: ['output.encrypted_content'] }), 'UNSUPPORTED_INCLUDE')
  })

  test('Responses requires owner approval for actual encrypted replay even without include', () => {
    const input = [{ type: 'reasoning', summary: [], encrypted_content: 'opaque' }]
    const turn = decodeResponsesRequest({ model, input })
    denied(() => checkModelControls(turn, { id: model }), 'UNSUPPORTED_REASONING')
    const policy = { responses: { thinkingModes: [encrypted] } }
    assert.equal(checkModelControls(turn, { id: model, policy }).turn, turn)
  })

  test('Claude Code preserves approved adaptive effort and all history, and rejects active edits', async t => {
    const allowedBetas = ['effort-2025-11-24', 'context-management-2025-06-27']
    const { send, calls } = await gateway(t, { messages: { allowedBetas, thinkingModes: ['adaptive', 'high'] } })
    const headers = { 'anthropic-version': '2023-06-01', 'anthropic-beta': allowedBetas.join(', '), 'x-private': 'private' }
    const request = {
      ...body, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, metadata: { user_id: 'private' },
      messages: [...messages, { role: 'assistant', content: [{ type: 'thinking', thinking: 'summary', signature: 'sig' }] },
        { role: 'user', content: 'continue' }],
      context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    }
    const res = await send('/v1/messages?beta=true', request, headers)
    assert.equal(res.status, 200)
    assert.match(await res.text(), /message_stop/)
    assert.equal(calls[0].controls.reasoningEffort, 'high')
    assert.equal(calls[0].controls.thinking.type, 'adaptive')
    assert.equal(calls[0].messages[1].blocks[0].value.signature, 'sig')
    assert.deepEqual(decodeMessagesRequest({ ...request, context_management: { edits: [] } }).messages, calls[0].messages)
    assert.doesNotMatch(JSON.stringify(calls), /private/)
    for (const output_config of [{ effort: 'urgent' }, { effort: 'low', task_budget: {} }, { format: {} }]) {
      assert.throws(() => decodeMessagesRequest({ ...request, output_config }), { status: 400 })
    }
    for (const edits of [[{ type: 'clear_thinking_20251015' }], [{ type: 'compact_20260112' }],
      [{ type: 'clear_thinking_20251015', keep: 'all', extra: true }]]) {
      denied(() => decodeMessagesRequest({ ...request, context_management: { edits } }), 'UNSUPPORTED_PARAMETER')
    }
    assert.equal(calls.length, 1)
  })

  test('Messages rejects a tracking string disguised as the protocol version', async t => {
    const { send, calls } = await gateway(t, {})
    const reply = await send('/v1/messages', body, { 'anthropic-version': 'private' })
    assert.equal(reply.status, 400)
    assert.doesNotMatch(await reply.text(), /private/)
    assert.equal(calls.length, 0)
  })

  test('Messages 400 identifies retryable settings with fixed wording and never echoes arbitrary beta values', async t => {
    const { send, calls } = await gateway(t, {})
    for (const [fields, code, message] of [
      [{ context_management: { edits: [{ type: 'private' }] } }, 'UNSUPPORTED_PARAMETER', 'context_management: Extra inputs are not permitted'],
      [{ output_config: { effort: 'high' } }, 'UNSUPPORTED_REASONING', 'output_config.effort: Extra inputs are not permitted'],
      [{ thinking: { type: 'enabled', budget_tokens: 1024 } }, 'UNSUPPORTED_THINKING', 'thinking.type.enabled is not supported for this model'],
      [{ betas: ['effort-2025-11-24'] }, 'UNSUPPORTED_BETA', 'output_config.effort: Extra inputs are not permitted'],
      [{ betas: ['context-management-2025-06-27'] }, 'UNSUPPORTED_BETA', 'context_management: Extra inputs are not permitted'],
      [{ betas: ['private'] }, 'UNSUPPORTED_BETA', 'UNSUPPORTED BETA'],
    ]) {
      const reply = await send('/v1/messages', { ...body, ...fields })
      assert.equal(reply.status, 400)
      const { error } = await reply.json()
      assert.equal(error.code, code)
      assert.equal(error.message, message)
      assert.doesNotMatch(JSON.stringify(error), /private/)
    }
    assert.equal(calls.length, 0)
  })
}
