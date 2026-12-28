import assert from 'node:assert/strict'
import { decodeChatRequest } from '../../../../../subscription/harness/openai-chat.mjs'
import { decodeResponsesRequest } from '../../../../../subscription/harness/openai-responses.mjs'
import { decodeMessagesRequest, MessagesCodecError } from '../../../../../subscription/harness/anthropic-messages.mjs'
import { decodeMessagesCountInput } from '../../../../../subscription/harness/messages-input.mjs'
import { decodeText } from '../../../../../subscription/harness/text-codecs.mjs'
import { checkModelControls } from '../../../../../subscription/harness/model-controls.mjs'

const user = { role: 'user', content: 'hi' }
const body = { model: 'm', messages: [user] }
const chat = messages => decodeChatRequest({ model: 'm', messages })
const response = (extra, ctx) => decodeResponsesRequest({ model: 'm', input: 'hi', ...extra }, ctx)
const generation = (extra, ctx) => decodeMessagesRequest({ ...body, max_tokens: 4096, ...extra }, ctx)
const count = extra => decodeMessagesCountInput({ ...body, ...extra })
const call = (id, args = '{}') => ({ type: 'function', id, function: { name: 'read', arguments: args } })
const result = tool_call_id => ({ role: 'tool', tool_call_id, content: [{ type: 'text', text: 'ok' }] })
const use = id => ({ type: 'tool_use', id, name: 'read', input: { x: 2 } })
const toolResult = tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'ok' })
const denied = (run, code) => assert.throws(run, { status: 400, ...(code && { code }) })

export function registerHistory(test) {
  test('Chat preserves developer and system positions, text arrays and a single leading reasoning block', () => {
    for (const fields of [{ reasoning: 'a' }, { reasoning_content: 'a' }, { reasoning: 'a', reasoning_content: 'a' },
      { reasoning: null, reasoning_content: 'a' }]) {
      const assistant = { role: 'assistant', content: 'text', ...fields, tool_calls: [call('a'), call('b')] }
      const messages = [
        { role: 'developer', content: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }] }, user,
        { role: 'system', content: 'later' }, assistant, result('b'), result('a'),
      ]
      const turn = decodeChatRequest({ model: 'm', messages, tool_choice: 'none', parallel_tool_calls: false })
      assert.deepEqual(turn.messages.map(m => m.role), messages.map(m => m.role))
      assert.deepEqual(turn.messages[0].blocks.map(b => b.value), ['x', 'y'])
      assert.deepEqual(turn.messages[3].blocks.map(b => [b.kind, b.value]),
        [['reasoning', 'a'], ['text', 'text'], ['call', '{}'], ['call', '{}']])
      assert.deepEqual(turn.messages[4].blocks, [{ kind: 'result', id: 'b', value: ['ok'] }])
      assert.equal(turn.controls.toolChoice, 'none')
    }
    assert.deepEqual(chat([{ role: 'assistant', reasoning: null, content: 'ok' }]).messages[0].blocks, [{ kind: 'text', value: 'ok' }])
    for (const fields of [{ reasoning: 0 }, { reasoning_content: {} }, { reasoning: 'x', reasoning_content: 'y' }]) {
      denied(() => chat([{ role: 'assistant', content: 'ok', ...fields }]), 'INVALID_REASONING')
    }
    denied(() => decodeChatRequest({ ...body, system: 'extension' }))
  })

  test('Chat rejects orphan, reused and duplicate IDs and incomplete JSON arguments', () => {
    const assistant = (...tool_calls) => ({ role: 'assistant', content: null, tool_calls })
    denied(() => chat([result('x')]), 'UNMATCHED_TOOL_RESULT')
    denied(() => chat([assistant(call('x')), result('x'), result('x')]), 'UNMATCHED_TOOL_RESULT')
    denied(() => chat([assistant(call('x'), call('x'))]), 'DUPLICATE_TOOL_CALL')
    denied(() => chat([assistant(call('x')), result('x'), assistant(call('x'))]), 'DUPLICATE_TOOL_CALL')
    for (const arg of ['null', '[]', '{', '1']) denied(() => chat([assistant(call('x', arg))]), 'INVALID_TOOL_ARGUMENTS')
  })

  test('Responses preserves developer and assistant parts, encrypted history, summary mode and stateless controls', () => {
    const summary = [{ type: 'summary_text', text: 'public' }]
    const reasoning = { effort: 'high', summary: 'concise' }
    const include = ['reasoning.encrypted_content']
    const turn = response({
      instructions: 'first', store: false, reasoning, include,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { role: 'developer', content: 'later' }, { role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] },
        { type: 'reasoning', id: 'rs', summary, encrypted_content: 'opaque' }],
    })
    assert.deepEqual(turn.messages.map(m => m.role), ['system', 'user', 'developer', 'assistant', 'assistant'])
    assert.deepEqual(turn.messages.slice(0, 4).map(m => m.blocks[0].value), ['first', 'hello', 'later', 'reply'])
    assert.deepEqual(turn.messages[4].blocks[0], { kind: 'reasoning', id: 'rs', value: { summary, encrypted_content: 'opaque' } })
    assert.deepEqual(turn.controls, { stream: false, store: false, reasoning, include })
    const authorize = thinkingModes => checkModelControls(turn, { id: 'm', policy: { responses: { thinkingModes } } })
    denied(() => authorize(['high', 'concise']), 'UNSUPPORTED_REASONING')
    denied(() => authorize(['high', ...include]), 'UNSUPPORTED_REASONING')
    denied(() => authorize(['concise', ...include]), 'UNSUPPORTED_REASONING')
    assert.equal(authorize(['high', 'concise', ...include]).turn, turn)
  })

  test('Responses matches call_id across resolved history and consumes each result exactly once', () => {
    const inputCall = { type: 'function_call', id: 'item', call_id: 'call', name: 'read', arguments: '{}' }
    const output = { type: 'function_call_output', call_id: 'call', output: [{ type: 'input_text', text: 'ok' }] }
    const prior = response({ input: [inputCall] })
    const ctx = { resolvePreviousResponse: id => id === 'prev' ? { history: prior.messages, continuation: 'next' } : null }
    const read = (...input) => response({ input, previous_response_id: 'prev' }, ctx)
    const turn = read(output)
    assert.equal(turn.continuation, 'next')
    assert.equal(turn.messages[0].blocks[0].replayRef, 'item')
    assert.equal(turn.messages[1].blocks[0].id, 'call')
    assert.deepEqual(turn.messages[1].blocks[0].value, output.output)
    denied(() => read({ ...output, call_id: 'item' }), 'UNMATCHED_TOOL_RESULT')
    denied(() => read(output, output), 'UNMATCHED_TOOL_RESULT')
    denied(() => read({ ...inputCall, id: 'another' }), 'DUPLICATE_TOOL_CALL')
    denied(() => response({ input: [{ ...inputCall, arguments: '[]' }] }), 'INVALID_TOOL_ARGUMENTS')
    denied(() => response({ input: [output] }), 'UNMATCHED_TOOL_RESULT')
  })

  test('Responses rejects unresolved state, malformed summaries, unsupported tools and invalid modes', () => {
    for (const id of ['', 'prev', {}, 0]) {
      denied(() => response({ previous_response_id: id, prompt_cache_key: 'prev' }), 'UNSUPPORTED_PREVIOUS_RESPONSE_ID')
      denied(() => response({ conversation: id }), 'UNSUPPORTED_CONVERSATION')
    }
    for (const extra of [{ instructions: [] }, { system: 'ignored' }, { tools: [{ type: 'custom' }] },
      { input: [{ type: 'item_reference', id: 'unknown' }] }, { input: [{ type: 'reasoning', summary: ['bad'] }] },
      { input: [{ type: 'reasoning', encrypted_content: 1 }] }, { reasoning: { effort: 'always' } },
      { reasoning: { summary: true } }, { reasoning: [] }, { text: { verbosity: 'max' } }, { text: [] },
      { include: ['private'] }, { include: 'reasoning.encrypted_content' }]) denied(() => response(extra))
  })

  test('Messages count and generation share native blocks, tool declarations, signatures and cache annotations', () => {
    const cache_control = { type: 'ephemeral', ttl: '5m' }
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } }
    const text = { type: 'text', text: 'sample', cache_control }
    const input = { system: [text], tools: [{ name: 'read', input_schema: { type: 'object' }, cache_control }],
      messages: [{ role: 'user', content: [image, text] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' },
          { type: 'redacted_thinking', data: 'opaque' }, use('a'), use('b')] },
        { role: 'user', content: [{ ...toolResult('b'), content: [text, image], is_error: false }, toolResult('a')] }] }
    const { messages, tools } = generation(input)
    assert.deepEqual(count(input), { messages, tools })
    for (const max_tokens of [1, 4096]) assert.deepEqual(count({ ...input, max_tokens }), { messages, tools })
    assert.deepEqual(count({ system: 'sys' }).messages[0].blocks, [{ kind: 'text', value: 'sys' }])
    assert.equal(messages[2].blocks[0].value.signature, 'sig')
    assert.equal(messages[2].blocks[1].value.data, 'opaque')
    assert.deepEqual(messages[0].blocks[0].cache, cache_control)
    assert.deepEqual(messages[3].blocks.map(b => b.id), ['b', 'a'])
    assert.deepEqual(tools[0].parameters, input.tools[0].input_schema)
    denied(() => generation({ max_tokens: undefined }), 'INVALID_MAX_TOKENS')
    for (const extra of [{ stream: true }, { stream: 'false' }, { max_tokens: 0 }, { max_tokens: null }, { max_tokens: 0.5 }]) {
      denied(() => count(extra))
    }
  })

  test('Messages generation and counting reject reused IDs, malformed blocks and unmapped features', () => {
    const assistant = (...content) => ({ role: 'assistant', content })
    const userParts = (...content) => ({ role: 'user', content })
    for (const read of [generation, count]) {
      denied(() => read({ messages: [assistant(use('a'), use('a'))] }), 'DUPLICATE_TOOL_CALL')
      denied(() => read({ messages: [assistant(use('a')), userParts(toolResult('a'), toolResult('a'))] }), 'UNMATCHED_TOOL_RESULT')
      denied(() => read({ messages: [assistant(use('a')), userParts(toolResult('a')), assistant(use('a'))] }), 'DUPLICATE_TOOL_CALL')
      denied(() => read({ messages: [user, assistant({ type: 'text', text: 'ok' }), { role: 'system', content: 'late' }] }), 'UNSUPPORTED_SYSTEM_ROLE')
      for (const field of ['output_config', 'context_management', 'safeguards', 'defer_loading', 'tool_reference']) {
        denied(() => read({ [field]: {} }), 'UNSUPPORTED_PARAMETER')
      }
      for (const extra of [{ tools: [{ type: 'web_search_20250305', name: 'search' }] },
        { tools: [{ name: 'read', input_schema: {}, defer_loading: true }] },
        { messages: [userParts({ type: 'document' })] }, { messages: [userParts({ type: 'image', source: {} })] },
        { messages: [userParts({ type: 'tool_reference', tool_name: 'read' })] },
        { messages: [assistant(use('a')), userParts({ ...toolResult('a'), content: [{ type: 'tool_reference' }] })] },
        { messages: [assistant({ ...use('a'), input: [] })] }, { messages: [userParts({ type: 'thinking', thinking: 'x' })] },
        { messages: [assistant({ type: 'thinking', thinking: 'x', signature: true })] }, { cache_control: 'bad' }]) {
        assert.throws(() => read(extra), e => e instanceof MessagesCodecError && e.status === 400)
      }
    }
  })

  test('Messages applies the generation budget only to generation, and checks target thinking support', () => {
    const enabled = budget_tokens => ({ type: 'enabled', budget_tokens })
    for (const budget of [1023, 4096, 4097, 1024.5, '1024', 2 ** 53, undefined]) {
      denied(() => generation({ thinking: enabled(budget) }), 'INVALID_THINKING_BUDGET')
    }
    for (const type of ['disabled', 'adaptive']) {
      denied(() => generation({ thinking: { type, budget_tokens: 1024 } }), 'INVALID_THINKING_BUDGET')
    }
    assert.deepEqual(count({ thinking: enabled(2048) }), count({}))
    const checked = (thinking, extra, thinkingModes) => checkModelControls(generation({ thinking, ...extra }),
      { id: 'm', policy: { messages: { thinkingModes, toolChoices: ['required'] } } })
    assert.equal(checked({ type: 'disabled' }).turn.controls.thinking.type, 'disabled')
    assert.equal(checked({ type: 'adaptive' }).turn.controls.thinking, undefined)
    assert.equal(checked({ type: 'adaptive' }, {}, ['adaptive']).turn.controls.thinking.type, 'adaptive')
    for (const budget of [1024, 4095]) assert.deepEqual(checked(enabled(budget), {}, ['enabled']).turn.controls.thinking, enabled(budget))
    denied(() => checked(enabled(1024), { temperature: 0.5 }, ['enabled']), 'INVALID_SAMPLING')
    denied(() => checked(enabled(1024), { tools: [{ name: 'read', input_schema: {} }], tool_choice: { type: 'any' } },
      ['enabled']), 'UNSUPPORTED_TOOL_CHOICE')
  })

  test('Messages header and body flags merge in order and require model approval on full and text wires', () => {
    const ctx = { headers: { 'Anthropic-Beta': ['a-1, b-2', 'a-1'], authorization: 'secret' } }
    for (const read of [generation, (extra, ctx) => decodeText('messages', { ...body, max_tokens: 4, ...extra }, ctx)]) {
      const turn = read({ betas: [' b-2 ', 'c-3'] }, ctx)
      assert.equal(turn.controls.anthropicBeta, 'a-1,b-2,c-3')
      assert.doesNotMatch(JSON.stringify(turn), /secret/)
      const seen = []
      const send = allowedBetas => seen.push(checkModelControls(turn, { id: 'm', policy: { messages: { allowedBetas } } }).turn)
      denied(() => send(['a-1', 'b-2']), 'UNSUPPORTED_BETA')
      assert.equal(seen.length, 0)
      send(['a-1', 'b-2', 'c-3'])
      assert.equal(seen[0].controls.anthropicBeta, 'a-1,b-2,c-3')
      for (const betas of ['a-1', ['a,b'], ['bad flag'], [' '], [5], null]) denied(() => read({ betas }), 'INVALID_BETA')
      for (const beta of ['a,,b', 'a\r\nb', 'a,', '*']) denied(() => read({}, { headers: { 'anthropic-beta': beta } }), 'INVALID_BETA')
    }
  })
}
