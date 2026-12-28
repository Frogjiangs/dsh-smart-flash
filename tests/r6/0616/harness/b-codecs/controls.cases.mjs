import assert from 'node:assert/strict'
import { decodeChatRequest } from '../../../../../subscription/harness/openai-chat.mjs'
import { decodeResponsesRequest } from '../../../../../subscription/harness/openai-responses.mjs'
import { decodeMessagesRequest } from '../../../../../subscription/harness/anthropic-messages.mjs'
import { decodeText } from '../../../../../subscription/harness/text-codecs.mjs'
import { checkModelControls } from '../../../../../subscription/harness/model-controls.mjs'

const schema = { type: 'object', properties: { city: { type: 'string' } } }
const fn = { name: 'lookup', description: 'a tool', parameters: schema }
const messages = [{ role: 'user', content: 'hello' }]
const rejected = (run, code) => assert.throws(run, { status: 400, ...(code && { code }) })
const wires = [
  {
    wire: 'chat', read: decodeChatRequest, input: { messages }, limit: 'max_tokens',
    declare: f => ({ type: 'function', function: f }),
    named: name => ({ type: 'function', function: { name } }),
    bad: [{ type: 'function', name: fn.name }, { type: 'function', function: { name: fn.name, extra: 1 } }],
  }, {
    wire: 'responses', read: decodeResponsesRequest, input: { input: 'hi' }, limit: 'max_output_tokens',
    declare: f => ({ type: 'function', ...f }),
    named: name => ({ type: 'function', name }),
    bad: [{ type: 'function', function: { name: fn.name } }, { type: 'file_search' }],
  }, {
    wire: 'messages', read: decodeMessagesRequest, input: { messages, max_tokens: 4096 }, limit: 'max_tokens',
    declare: ({ parameters, ...f }) => ({ ...f, input_schema: parameters }),
    named: name => ({ type: 'tool', name }),
    bad: ['auto', { type: 'any', name: fn.name }, { type: 'none', disable_parallel_tool_use: true }],
  },
]

export function registerControls(test) {
  for (const { wire, read, input, limit, declare, named, bad } of wires) {
    const body = { model: 'm', ...input }
    const decode = extra => read({ ...body, ...extra })
    const text = extra => decodeText(wire, { ...body, ...extra }, {})
    const tools = [declare(fn)], tool_choice = named(fn.name)
    const native = type => wire === 'messages' ? { type: type === 'required' ? 'any' : type } : type
    const parallel = flag => wire === 'messages'
      ? { tool_choice: { type: 'auto', disable_parallel_tool_use: typeof flag === 'boolean' ? !flag : flag } }
      : { parallel_tool_calls: flag }
    test(wire + ' validates all limits, boolean stream and finite sampling in full and text paths', () => {
      for (const run of [decode, text]) {
        for (const stream of ['false', 0, 1, null, {}]) rejected(() => run({ stream }), 'INVALID_STREAM')
        for (const value of [0, -1, 0.5, '10', true, 2 ** 53]) rejected(() => run({ [limit]: value }), 'INVALID_MAX_TOKENS')
        for (const extra of [{ temperature: Infinity }, { temperature: -0.1 }, { top_p: NaN }, { top_p: '1' }]) {
          rejected(() => run(extra), 'INVALID_SAMPLING')
        }
        const turn = run({ [limit]: 5, stream: false, temperature: 0, top_p: 1 })
        assert.equal(turn.controls.maxTokens, 5)
        assert.equal(turn.controls.temperature, 0)
        assert.equal(turn.controls.topP, 1)
        rejected(() => checkModelControls(turn, { id: 'm', maxOutputTokens: 4 }), 'INVALID_MAX_TOKENS')
        assert.equal(checkModelControls(turn, { id: 'm', maxOutputTokens: 5 }).turn, turn)
      }
    })

    test(wire + ' normalizes choices and keeps parallel false distinct from omission', () => {
      for (const choice of ['auto', 'none', 'required']) {
        assert.equal(decode({ tools, tool_choice: native(choice) }).controls.toolChoice, choice)
      }
      const turn = decode({ tools, tool_choice })
      assert.equal('parallelToolCalls' in turn.controls, false)
      assert.deepEqual(turn.controls.toolChoice, { type: 'function', name: fn.name })
      for (const flag of [true, false]) {
        const c = decode({ tools, ...parallel(flag) }).controls
        assert.equal(c.parallelToolCalls, flag)
      }
      for (const flag of [null, 1, 'false']) rejected(() => decode({ tools, ...parallel(flag) }), 'INVALID_PARALLEL_TOOL_CALLS')
      for (const choice of [...bad, 'wrong', null, named('unknown'), named('')]) {
        rejected(() => decode({ tools, tool_choice: choice }), 'INVALID_TOOL_CHOICE')
      }
      for (const choice of [native('required'), tool_choice]) rejected(() => decode({ tool_choice: choice }), 'INVALID_TOOL_CHOICE')
    })

    test(wire + ' validates tool names, schema objects, strict flags and tool type', () => {
      rejected(() => decode({ tools: [...tools, ...tools] }), 'INVALID_TOOL_NAME')
      rejected(() => decode({ tools: [{ type: 'web_search', name: 'search' }] }), 'UNSUPPORTED_TOOL_TYPE')
      for (const parameters of [null, false, 'schema', [], { type: 'string' }]) {
        rejected(() => decode({ tools: [declare({ ...fn, parameters })] }), 'INVALID_TOOL_SCHEMA')
      }
      for (const strict of [null, 1, 'false']) rejected(() => decode({ tools: [declare({ ...fn, strict })] }), 'INVALID_TOOL_SCHEMA')
      assert.deepEqual(decode({ tools }).tools[0].parameters, schema)
      assert.equal(decode({ tools: [declare({ ...fn, strict: false })] }).tools[0].strict, false)
    })

    test(wire + ' owner sees only authorized choices, strict tools and parallel settings', () => {
      const seen = []
      function send(extra, policy) {
        const result = checkModelControls(decode(extra), { id: 'm', policy: { [wire]: policy } })
        seen.push(result.turn)
      }
      const strict = { tools: [declare({ ...fn, strict: true })] }
      rejected(() => send(strict), 'UNSUPPORTED_STRICT_SCHEMA')
      rejected(() => send({ tools, tool_choice }), 'UNSUPPORTED_TOOL_CHOICE')
      rejected(() => send({ tools, tool_choice: native('required') }), 'UNSUPPORTED_TOOL_CHOICE')
      for (const flag of [true, false]) rejected(() => send({ tools, ...parallel(flag) }), 'UNSUPPORTED_PARALLEL_TOOL_CALLS')
      assert.equal(seen.length, 0)
      send({ ...strict, tool_choice }, { toolChoices: ['function'], strictSchema: true })
      send({ tools, tool_choice: native('required') }, { toolChoices: ['required'] })
      send({ tools, ...parallel(false) }, { parallelToolCalls: true })
      send({ tools, tool_choice: native('none') })
      assert.equal(seen[0].tools[0].strict, true)
      assert.deepEqual(seen[0].controls.toolChoice, { type: 'function', name: fn.name })
      assert.equal(seen[1].controls.toolChoice, 'required')
      assert.equal(seen[2].controls.parallelToolCalls, false)
      assert.equal(seen[3].controls.toolChoice, 'none')
    })

    test(wire + ' rejects unrecognized behavior changes and omits client tracking data', () => {
      for (const extra of [{ n: 2 }, { store: true }, { background: true }, { logprobs: true }, { audio: {} },
        { functions: [] }, { web_search_options: {} }, { unsupported_field: true }]) rejected(() => decode(extra))
      const extra = wire === 'messages' ? {} : { user: 'private', prompt_cache_key: 'private', safety_identifier: 'private' }
      assert.doesNotMatch(JSON.stringify(decode({ ...extra, metadata: { user_id: 'private' } })), /private/)
    })
  }

  for (const [name, decode] of [['chat', decodeChatRequest], ['text', body => decodeText('chat', body, {})]]) {
    const read = extra => decode({ model: 'm', messages, ...extra })
    test(name + ' gives the completion cap precedence and checks the legacy cap independently', () => {
      const turn = read({ max_completion_tokens: 32, max_tokens: 99 })
      assert.equal(checkModelControls(turn, { id: 'm', maxOutputTokens: 32 }).turn.controls.maxTokens, 32)
      assert.equal(read({ max_completion_tokens: null, max_tokens: 9 }).controls.maxTokens, 9)
      assert.equal(read({ max_tokens: null }).controls.maxTokens, undefined)
      for (const bad of [0, 1.1, 2 ** 53]) {
        rejected(() => read({ max_completion_tokens: 9, max_tokens: bad }), 'INVALID_MAX_TOKENS')
        rejected(() => read({ max_completion_tokens: bad, max_tokens: 9 }), 'INVALID_MAX_TOKENS')
      }
    })
    test(name + ' checks usage options even without streaming', () => {
      for (const stream_options of [true, [], 'x', { include_usage: 'false' }, { include_usage: null },
        { include_usage: 0 }, { include_obfuscation: true }, { unknown: true }]) rejected(() => read({ stream_options }))
      for (const stream_options of [null, {}, { include_usage: false }]) assert.equal(read({ stream_options }).controls.includeUsage, false)
      assert.equal(read({ stream: false, stream_options: { include_usage: true } }).controls.includeUsage, true)
      for (const stop of ['', [], [false], [1], ['ok', '']]) rejected(() => read({ stop }), 'INVALID_STOP')
      assert.deepEqual(read({ stop: ['\n', 'END'] }).controls.stop, ['\n', 'END'])
    })
  }

  test('per-wire policy rejects incompatible capabilities and non-canonical controls before dispatch', () => {
    const turn = decodeChatRequest({ model: 'm', messages, reasoning_effort: 'high' })
    const shared = { thinkingModes: ['high'], reasoningField: 'reasoning', parallelToolCalls: true }
    rejected(() => checkModelControls(turn, { id: 'm', policy: { responses: shared } }), 'UNSUPPORTED_REASONING')
    const row = { id: 'm', policy: { chat: shared } }
    assert.equal(checkModelControls(turn, row).reasoningField, 'reasoning')
    rejected(() => checkModelControls(turn, { ...row, capabilities: { reasoning: false } }), 'UNSUPPORTED_REASONING')
    rejected(() => decodeChatRequest({ model: 'm', messages, reasoning_effort: 'bogus' }), 'INVALID_REASONING_EFFORT')
    const check = (controls, capabilities) => checkModelControls({ ...turn, controls }, { ...row, capabilities })
    rejected(() => check({ stream: true }, { streaming: false }), 'UNSUPPORTED_PARAMETER')
    rejected(() => check({ toolChoice: 'required' }), 'INVALID_TOOL_CHOICE')
    rejected(() => check({ parallelToolCalls: true }, { parallel_tool_calls: false }), 'UNSUPPORTED_PARALLEL_TOOL_CALLS')
    rejected(() => check({ parallelToolCalls: 0 }), 'INVALID_PARALLEL_TOOL_CALLS')
    rejected(() => check({ maxTokens: 1024, thinking: { type: 'enabled', budget_tokens: 2048 } }), 'INVALID_THINKING_BUDGET')
    assert.equal(check({}, { reasoning: false }).reasoningField, undefined)
  })

  for (const wire of ['chat', 'responses']) {
    const chat = wire === 'chat'
    const decode = format => chat ? decodeChatRequest({ model: 'm', messages, response_format: format }) :
      decodeResponsesRequest({ model: 'm', input: 'hi', text: { format, verbosity: 'low' } })
    const wrap = spec => chat ? { type: 'json_schema', json_schema: spec } : { type: 'json_schema', ...spec }
    const spec = { name: 'city', description: 'a city', schema, strict: true }
    test(wire + ' validates native formats and gates schema mode and strict independently', () => {
      const seen = []
      function send(format, policy) {
        const { turn } = checkModelControls(decode(format), { id: 'm', policy: { [wire]: policy } })
        seen.push(turn.controls)
      }
      rejected(() => send(wrap(spec)), 'UNSUPPORTED_RESPONSE_FORMAT')
      rejected(() => send(wrap(spec), { responseFormats: ['json_schema'] }), 'UNSUPPORTED_STRICT_SCHEMA')
      rejected(() => send(wrap(spec), { strictSchema: true }), 'UNSUPPORTED_RESPONSE_FORMAT')
      assert.equal(seen.length, 0)
      send(wrap(spec), { responseFormats: ['json_schema'], strictSchema: true })
      send({ type: 'json_object' }, { responseFormats: ['json_object'] })
      send({ type: 'text' })
      assert.deepEqual(seen.map(c => c.responseFormat), [{ type: 'json_schema', ...spec }, { type: 'json_object' }, { type: 'text' }])
      if (!chat) {
        assert.equal(seen[0].verbosity, 'low')
        assert.deepEqual(seen[0].text, { format: wrap(spec), verbosity: 'low' })
      }
      for (const format of [[], null, 'json_schema', { type: 'text', strict: true }, { type: 'custom' },
        wrap({}), wrap({ ...spec, name: '  ' }), wrap({ ...spec, strict: 1 }), wrap({ ...spec, description: 42 }),
        wrap({ ...spec, schema: [] }), wrap({ ...spec, schema: null }), wrap({ ...spec, extra: 1 })]) rejected(() => decode(format))
    })
  }
}
